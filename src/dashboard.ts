import type { Env, Manifest, ManifestEntry, VideoRecord } from "./types";
import {
  changedDuration,
  ensureStateSchema,
  getPlaylistQueueOrder,
  getRuntimeMeta,
  hasRecordingLength,
  loadManifest,
  MAX_QUEUE_ORDER_ITEMS,
  queueCooldowns,
  reviewReason,
  setPlaylistQueueOrder,
  SOURCE_CHANGED,
} from "./state";
import { runPlaylist, runSingleVideo } from "./pipeline";
import { parsePositiveInt } from "./util";
import { dashboardPlaylist } from "./playlist";
import { listVideoEvents, type VideoEventKind } from "./video-events";

const SESSION_COOKIE = "meeting_dashboard_session";
const SESSION_SECONDS = 7 * 24 * 60 * 60;

export type DashboardGroup = "library" | "processing" | "waiting" | "failed" | "ready" | "private" | "untracked";

export interface DashboardRow {
  video: VideoRecord;
  entry?: ManifestEntry;
  group: DashboardGroup;
  statusLabel: string;
  actionHint: string;
  statusKey?: DashboardCopyKey;
  actionKey?: DashboardCopyKey;
  needsManualAction?: boolean;
}

function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function htmlResponse(html: string, status = 200, extraHeaders: HeadersInit = {}): Response {
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store, max-age=0",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      ...extraHeaders,
    },
  });
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store, max-age=0",
    },
  });
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeBase64Url(value: string): ArrayBuffer {
  const padded = `${value.replace(/-/g, "+").replace(/_/g, "/")}${"=".repeat((4 - (value.length % 4)) % 4)}`;
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes.buffer as ArrayBuffer;
}

async function sessionKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

async function issueSession(secret: string): Promise<string> {
  const expiresAt = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
  const payload = String(expiresAt);
  const signature = new Uint8Array(
    await crypto.subtle.sign("HMAC", await sessionKey(secret), new TextEncoder().encode(payload)),
  );
  return `${payload}.${base64Url(signature)}`;
}

async function verifySession(secret: string, token: string | undefined): Promise<boolean> {
  if (!secret || !token) return false;
  const [expiresRaw, signatureRaw, ...extra] = token.split(".");
  if (!expiresRaw || !signatureRaw || extra.length) return false;
  const expiresAt = Number.parseInt(expiresRaw, 10);
  if (!Number.isFinite(expiresAt) || expiresAt <= Math.floor(Date.now() / 1000)) return false;
  try {
    return await crypto.subtle.verify(
      "HMAC",
      await sessionKey(secret),
      decodeBase64Url(signatureRaw),
      new TextEncoder().encode(expiresRaw),
    );
  } catch {
    return false;
  }
}

function cookieValue(request: Request, name: string): string | undefined {
  const cookie = request.headers.get("cookie") || "";
  for (const part of cookie.split(";")) {
    const [rawName, ...rawValue] = part.trim().split("=");
    if (rawName === name) return decodeURIComponent(rawValue.join("="));
  }
  return undefined;
}

async function dashboardAuthorized(request: Request, env: Env): Promise<boolean> {
  const authorization = request.headers.get("authorization");
  if (env.ADMIN_TOKEN && authorization === `Bearer ${env.ADMIN_TOKEN}`) return true;
  return verifySession(env.ADMIN_TOKEN, cookieValue(request, SESSION_COOKIE));
}

function durationLabel(seconds?: number): string {
  if (!seconds || seconds < 1) return "—";
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`
    : `${minutes}:${String(secs).padStart(2, "0")}`;
}

function taipeiTime(value?: string): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat("zh-TW", {
    timeZone: "Asia/Taipei",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

function rowUpdatedAt(entry?: ManifestEntry): string | undefined {
  return entry?.updatedAt || entry?.completedAt || entry?.failedAt || entry?.startedAt;
}

function retryTime(env: Env, row: DashboardRow): string | undefined {
  const { entry } = row;
  if (row.needsManualAction || row.statusKey === "status.durationPending") return;
  if (row.statusKey === "status.paused" || (!entry?.mac && row.video.privacyStatus.toLowerCase() !== "unlisted")) return;
  if (entry?.status === "waiting") return entry.retryAfterAt;
  if (entry?.status !== "failed") return;
  if (entry.lastError?.startsWith("[lease_expired]")) return entry.failedAt;
  const failedAt = Date.parse(entry.failedAt || "");
  if (failedAt > 0) {
    return new Date(failedAt + parsePositiveInt(env.RETRY_FAILED_AFTER_MINUTES, 30) * 60_000).toISOString();
  }
}

function isYouTubeBotBlocked(entry?: ManifestEntry): boolean {
  const error = entry?.lastError?.toLowerCase() || "";
  return (
    error.includes("youtube_bot_blocked") ||
    error.includes("confirm you’re not a bot") ||
    error.includes("confirm you're not a bot") ||
    error.includes("login_required")
  );
}

export function buildDashboardRow(video: VideoRecord, manifest: Manifest): DashboardRow {
  const entry = manifest.videos[video.id];
  const privacy = video.privacyStatus.toLowerCase();

  if (entry?.status === "completed") {
    return {
      video,
      entry,
      group: "library",
      statusLabel: "已完成",
      actionHint: "已歸入片庫，可保留在播放清單。",
      statusKey: "status.completed",
      actionKey: "action.library",
    };
  }
  if (entry?.status === "processing") {
    return { video, entry, group: "processing", statusLabel: "轉錄中", actionHint: "不用操作", statusKey: "status.processing", actionKey: "action.none" };
  }
  if (entry?.status === "finalizing") {
    return { video, entry, group: "processing", statusLabel: "整理摘要中", actionHint: "Cloudflare Workflow 正在摘要並發布", statusKey: "status.finalizing", actionKey: "action.finalizing" };
  }
  if (entry && (entry.lastError?.includes(SOURCE_CHANGED) || (entry.completedChunks?.length && changedDuration(video, entry)))) {
    return {
      video, entry, group: "failed", statusLabel: "需核對來源", statusKey: "status.sourceChanged",
      actionHint: "已保留進度，請確認錄影長度與已存段落。", actionKey: "action.sourceChanged", needsManualAction: true,
    };
  }
  if (privacy === "unlisted" && entry?.mac && (entry.status === "waiting" || entry.lastError?.startsWith("[lease_expired]"))) {
    return {
      video, entry, group: "waiting", statusLabel: "已暫停", statusKey: "status.paused",
      actionHint: copyText("action.macResume", "zh"), actionKey: "action.macResume",
    };
  }
  if ((entry?.status === "failed" || entry?.status === "waiting") && privacy !== "unlisted") {
    return {
      video,
      entry,
      group: entry.status,
      statusLabel: entry.status === "failed" ? "失敗" : "已暫停",
      actionHint: "已暫停重試。如需續跑，請在 Studio 將影片改為 Unlisted（不公開）。",
      statusKey: entry.status === "failed" ? "status.failed" : "status.paused",
      actionKey: "action.visibility",
      needsManualAction: true,
    };
  }
  if (privacy === "unlisted" && !hasRecordingLength(video) && !reviewReason(entry?.lastError)) {
    return {
      video, entry, group: "waiting", statusLabel: "等待片長", statusKey: "status.durationPending",
      actionHint: "等待 YouTube 提供片長，下次掃描會再確認。", actionKey: "action.durationPending",
    };
  }
  if (entry?.status === "waiting") {
    if (isYouTubeBotBlocked(entry)) {
      return {
        video,
        entry,
        group: "waiting",
        statusLabel: "YouTube 冷卻中",
        actionHint: "下載出口被 YouTube 暫時阻擋；到時間後自動重試",
        statusKey: "status.youtubeCooldown",
        actionKey: "action.youtubeCooldown",
      };
    }
    return {
      video,
      entry,
      group: "waiting",
      statusLabel: "等待 Groq 額度",
      actionHint: "額度恢復後自動續跑",
      statusKey: "status.groqCooldown",
      actionKey: "action.groqCooldown",
    };
  }
  if (entry?.status === "failed") {
    const review = reviewReason(entry.lastError);
    if (review) {
      const actionKey = ({
        publicationConflict: "action.checkFile", splitMismatch: "action.checkSplit", durationMismatch: "action.checkDuration",
      } as const)[review];
      return {
        video, entry, group: "failed", statusLabel: "需核對", statusKey: "status.review",
        actionHint: copyText(actionKey, "zh"), actionKey, needsManualAction: true,
      };
    }
    if (isYouTubeBotBlocked(entry)) {
      return {
        video,
        entry,
        group: "failed",
        statusLabel: "YouTube 阻擋",
        actionHint: "下載出口受阻；系統會依失敗冷卻時間自動再試，也可立即重試",
        statusKey: "status.youtubeBlocked",
        actionKey: "action.youtubeBlocked",
        needsManualAction: false,
      };
    }
    return {
      video,
      entry,
      group: "failed",
      statusLabel: "失敗",
      actionHint: "達失敗冷卻時間後會自動再試；可展開錯誤資訊確認原因，或立即重試",
      statusKey: "status.failed",
      actionKey: "action.failed",
      needsManualAction: false,
    };
  }
  if (privacy === "private") {
    return { video, entry, group: "private", statusLabel: "Private", actionHint: "尚未排入處理", statusKey: "status.private", actionKey: "action.private" };
  }
  if (privacy === "unlisted") {
    return { video, entry, group: "ready", statusLabel: "待處理", actionHint: "Cron 會自動處理", statusKey: "status.ready", actionKey: "action.ready" };
  }
  return { video, entry, group: "untracked", statusLabel: "未追蹤", actionHint: "目前只自動處理 Unlisted", statusKey: "status.untracked", actionKey: "action.untracked" };
}

function progressLabel(entry?: ManifestEntry): string {
  if (!entry) return "—";
  if (entry.status === "completed") return "完成";
  if (entry.status === "finalizing") return "摘要 / 發佈";
  const total = entry.totalChunks || 1;
  const done = entry.completedChunks?.length || 0;
  if (total > 1 || done > 0) return `${done} / ${total} chunks`;
  return entry.status === "processing" ? "啟動中" : "—";
}

function progressPercent(entry?: ManifestEntry): number | undefined {
  if (!entry || entry.status !== "processing") return undefined;
  const total = entry.totalChunks || 0;
  if (total < 1) return undefined;
  const done = Math.min(total, entry.completedChunks?.length || 0);
  return Math.max(0, Math.min(100, Math.round((done / total) * 100)));
}

function stateRank(group: DashboardGroup): number {
  return { failed: 0, processing: 1, waiting: 2, ready: 3, library: 4, private: 5, untracked: 6 }[group];
}

const EVENT_COPY = {
  "event.claimed": { en: "Job claimed", zh: "已領取工作" },
  "event.resolver": { en: "GitHub Actions started", zh: "GitHub Actions 已啟動" },
  "event.chunk": { en: "Transcript chunk {part}/{total} saved", zh: "已存轉錄第 {part}/{total} 段" },
  "event.groqWait": { en: "Waiting for Groq quota", zh: "等待 Groq 額度" },
  "event.youtubeWait": { en: "YouTube temporarily blocked the download", zh: "YouTube 暫時阻擋下載" },
  "event.expired": { en: "Job timed out; saved chunks kept", zh: "工作逾時，已保留進度" },
  "event.dispatchFailed": { en: "Could not start GitHub Actions", zh: "GitHub Actions 派工失敗" },
  "event.downloadFailed": { en: "Audio download failed", zh: "音訊下載失敗" },
  "event.transcriptionFailed": { en: "Groq transcription failed", zh: "Groq 轉錄失敗" },
  "event.resolverFailed": { en: "Audio processing failed", zh: "音訊處理失敗" },
  "event.sourceChanged": { en: "Recording length changed or unavailable", zh: "片長已改變或無法讀取" },
  "event.splitMismatch": { en: "Unexpected chunk count; upload stopped", zh: "切段數量不符，已停止上傳" },
  "event.durationMismatch": { en: "Audio timing mismatch; upload stopped", zh: "切段時間或片長不符，已停止上傳" },
  "event.finalizing": { en: "All transcript chunks saved; finalizing", zh: "轉錄已存齊，開始整理" },
  "event.summary": { en: "Summary part {part}/{total} saved", zh: "已存摘要第 {part}/{total} 段" },
  "event.finalizationFailed": { en: "Summary or publication failed", zh: "摘要或發布失敗" },
  "event.publicationConflict": { en: "Existing file differs; publication paused", zh: "既有檔案內容不同，已暫停發布" },
  "event.completed": { en: "Transcript published", zh: "逐字稿已發布" },
  "event.reset": { en: "Saved progress reset by administrator", zh: "管理員已重置工作進度" },
} as const satisfies Record<`event.${VideoEventKind}`, { en: string; zh: string }>;

const DASHBOARD_COPY = {
  ...EVENT_COPY,
  "history.title": { en: "Processing history", zh: "處理紀錄" },
  "history.empty": { en: "No recorded events. Earlier jobs have no history.", zh: "暫無紀錄。開始記錄前的工作沒有歷史資料。" },
  "history.loading": { en: "Loading history…", zh: "正在載入紀錄…" },
  "history.error": { en: "Could not load history.", zh: "無法載入紀錄。" },
  "history.retry": { en: "Try loading again", zh: "重新載入" },
  "history.more": { en: "Show earlier events", zh: "查看更早紀錄" },
  "history.attempt": { en: "Attempt {number}", zh: "第 {number} 次" },
  "history.next": { en: "Earliest retry: {time}", zh: "最早重試：{time}" },
  "header.subtitle": { en: "Transcription and summaries · Videos in playlist: {count}", zh: "轉錄與摘要 · 播放清單共 {count} 支影片" },
  "header.auto": { en: "Auto-refreshing", zh: "自動更新中" },
  "header.refreshing": { en: "Refreshing…", zh: "更新中…" },
  "header.syncing": { en: "Syncing…", zh: "同步中…" },
  "header.synced": { en: "Synced", zh: "已同步" },
  "header.syncUnavailable": { en: "Sync unavailable", zh: "暫時無法同步" },
  "header.offline": { en: "Offline", zh: "網路已離線" },
  "header.scan": { en: "Scan playlist", zh: "掃描 Playlist" },
  "header.signOut": { en: "Sign out", zh: "登出" },
  "header.refreshTitle": { en: "Refresh now", zh: "立即重新整理" },
  "header.switchLanguage": { en: "Switch to Traditional Chinese", zh: "切換至英文" },
  "manifest.refresh": { en: "Manifest {time} · 60 sec refresh", zh: "Manifest {time} · 60 秒更新" },
  "attention.none": { en: "No action needed", zh: "目前沒有需要你介入的項目" },
  "attention.paused": { en: "Retries paused: {count}", zh: "{count} 支影片已暫停重試" },
  "attention.detailIssues": { en: "Check the action shown on each paused video before retrying.", zh: "請先依各影片的處理提示確認暫停原因，再重試。" },
  "attention.detailActive": { en: "Processing or waiting for an automatic retry: {count}", zh: "{count} 支影片正在處理或等待自動重試。" },
  "attention.detailClean": { en: "Completed videos stay in the playlist. Find them in Library or search by title or ID.", zh: "完成的影片會保留在播放清單，可到片庫查看或用標題、影片 ID 搜尋。" },
  "overview.eyebrow": { en: "Overview", zh: "總覽" },
  "overview.title": { en: "Current status", zh: "目前狀態" },
  "overview.hint": { en: "Click a count to filter", zh: "點數字即可篩選" },
  "stat.library": { en: "Completed", zh: "已完成" },
  "stat.active": { en: "Processing / waiting", zh: "處理中 / 等待" },
  "stat.failed": { en: "Failed", zh: "失敗" },
  "stat.ready": { en: "Queued", zh: "待處理" },
  "stat.private": { en: "Private", zh: "Private" },
  "stat.all": { en: "All videos", zh: "全部影片" },
  "search.placeholder": { en: "Search title or video ID", zh: "搜尋標題或 video ID" },
  "filter.work": { en: "Work", zh: "工作" },
  "filter.all": { en: "All", zh: "全部" },
  "filter.library": { en: "Library", zh: "片庫" },
  "filter.active": { en: "Active", zh: "處理中" },
  "filter.ready": { en: "Queued", zh: "待處理" },
  "filter.private": { en: "Private", zh: "Private" },
  "filter.unlisted": { en: "Unlisted", zh: "Unlisted" },
  "filter.failed": { en: "Failed", zh: "失敗" },
  "section.attention.eyebrow": { en: "Review", zh: "檢查" },
  "section.attention.title": { en: "Failed", zh: "失敗" },
  "section.attention.description": { en: "Check the error and whether a retry is available.", zh: "查看錯誤原因與是否能重試。" },
  "section.active.eyebrow": { en: "In progress", zh: "正在處理" },
  "section.active.title": { en: "In progress", zh: "正在處理" },
  "section.active.description": { en: "Transcription, summarization, and cooldown waits.", zh: "轉錄、摘要與冷卻等待中的工作。" },
  "section.queue.eyebrow": { en: "Queue", zh: "待處理" },
  "section.queue.title": { en: "Queue", zh: "待處理" },
  "section.queue.description": { en: "Drag to reorder on desktop, or use Process next. The first queued video is claimed first.", zh: "桌面版可拖曳排序，也可使用「優先處理」；排在第一支的影片會最先被 claim。" },
  "queue.drag": { en: "Drag to reorder", zh: "拖曳排序" },
  "queue.position": { en: "Queue position {position}", zh: "Queue 第 {position} 位" },
  "queue.processNext": { en: "Process next", zh: "優先處理" },
  "queue.nextUp": { en: "Next up", zh: "下一支" },
  "section.library.eyebrow": { en: "Completed", zh: "已完成" },
  "section.library.title": { en: "Library", zh: "片庫" },
  "section.library.description": { en: "Completed videos stay in the playlist without being queued again.", zh: "已完成的影片會保留在播放清單，不會重新排入待辦。" },
  "section.archive.eyebrow": { en: "Not queued", zh: "未排入處理" },
  "section.archive.title": { en: "Other videos", zh: "其他影片" },
  "section.archive.description": { en: "Private and untracked videos without a job.", zh: "尚未有工作紀錄的私人或未追蹤影片。" },
  "section.expand": { en: "Expand", zh: "展開" },
  "section.collapse": { en: "Collapse", zh: "收起" },
  "empty.attention": { en: "No failed videos.", zh: "目前沒有失敗的影片。" },
  "empty.generic": { en: "No items.", zh: "目前沒有項目。" },
  "empty.playlist": { en: "No playlist videos to display.", zh: "目前沒有可顯示的 playlist 影片。" },
  "card.action": { en: "Action", zh: "建議" },
  "card.progress": { en: "Progress", zh: "進度" },
  "card.updated": { en: "Updated", zh: "更新" },
  "card.error": { en: "Error details", zh: "錯誤資訊" },
  "card.retryNow": { en: "Retry now", zh: "立即重試" },
  "card.recheck": { en: "Check again", zh: "再確認能否重試" },
  "card.retrying": { en: "Retrying…", zh: "重試中…" },
  "card.editStudio": { en: "Edit in Studio", zh: "Studio 編輯" },
  "card.viewRun": { en: "View run", zh: "查看執行" },
  "card.viewFailedRun": { en: "Failed run", zh: "失敗執行" },
  "status.completed": { en: "Completed", zh: "已完成" },
  "status.processing": { en: "Transcribing", zh: "轉錄中" },
  "status.finalizing": { en: "Finalizing", zh: "整理摘要中" },
  "status.youtubeCooldown": { en: "YouTube cooldown", zh: "YouTube 冷卻中" },
  "status.groqCooldown": { en: "Waiting for Groq quota", zh: "等待 Groq 額度" },
  "status.youtubeBlocked": { en: "YouTube blocked", zh: "YouTube 阻擋" },
  "status.failed": { en: "Failed", zh: "失敗" },
  "status.review": { en: "Review needed", zh: "需核對" },
  "action.checkFile": { en: "The saved file differs. Check it before retrying. It will not be overwritten.", zh: "既有成品內容不同，請核對後再重試。系統不會覆寫原檔。" },
  "action.checkSplit": { en: "Chunk count mismatch. Check the recording and split before retrying.", zh: "實切段數不符。請先核對錄影及切段結果，再重試。" },
  "action.checkDuration": { en: "Audio timing mismatch. Check the recording, cuts and ending before retrying.", zh: "音訊時間不符。請先核對錄影、切點和片尾，再重試。" },
  "status.durationPending": { en: "Waiting for duration", zh: "等待片長" },
  "action.durationPending": { en: "YouTube has not provided a duration. The next scan will check again.", zh: "等待 YouTube 提供片長，下次掃描會再確認。" },
  "status.paused": { en: "Paused", zh: "已暫停" },
  "status.private": { en: "Private", zh: "Private" },
  "status.sourceChanged": { en: "Check recording", zh: "需核對來源" },
  "action.sourceChanged": { en: "Recording length changed or is unavailable. Check saved chunks before resuming.", zh: "片長有變或無法讀取，已保留進度。請先核對錄影與已存段落。" },
  "status.ready": { en: "Queued", zh: "待處理" },
  "status.untracked": { en: "Untracked", zh: "未追蹤" },
  "action.library": { en: "Saved in Library. You can keep this video in the playlist.", zh: "已歸入片庫，可保留在播放清單。" },
  "action.visibility": { en: "Retries paused. To resume, set visibility to Unlisted in Studio.", zh: "已暫停重試。如需續跑，請在 Studio 將影片改為 Unlisted（不公開）。" },
  "action.macResume": { en: "Resume on Mac with the same recording. Saved chunks are kept.", zh: "在 Mac 上使用同一份錄影續跑，已存的區段會保留。" },
  "action.none": { en: "No action needed", zh: "不用操作" },
  "action.finalizing": { en: "Workflow is summarizing and publishing", zh: "Cloudflare Workflow 正在摘要並發布" },
  "action.youtubeCooldown": { en: "YouTube temporarily blocked the download route; retry is automatic", zh: "下載出口被 YouTube 暫時阻擋；到時間後自動重試" },
  "action.groqCooldown": { en: "Waiting for Groq quota. Processing resumes automatically.", zh: "等待 Groq 額度恢復後自動處理。" },
  "action.youtubeBlocked": { en: "Download route blocked; automatic retry is scheduled, or retry now", zh: "下載出口受阻；系統會依失敗冷卻時間自動再試，也可立即重試" },
  "action.failed": { en: "Automatic retry follows the failure cooldown; inspect the error or retry now", zh: "達失敗冷卻時間後會自動再試；可展開錯誤資訊確認原因，或立即重試" },
  "action.private": { en: "Not queued", zh: "尚未排入處理" },
  "action.ready": { en: "Cron will process automatically", zh: "Cron 會自動處理" },
  "action.untracked": { en: "The pipeline only processes Unlisted videos automatically", zh: "目前 pipeline 只自動處理 Unlisted" },
  "progress.complete": { en: "Complete", zh: "完成" },
  "progress.finalizing": { en: "Summary / publish", zh: "摘要 / 發佈" },
  "progress.summaryParts": { en: "Summary: {done} / {total} saved", zh: "摘要已存 {done} / {total} 段" },
  "progress.starting": { en: "Starting", zh: "啟動中" },
  "progress.chunks": { en: "{done} / {total} chunks", zh: "{done} / {total} 段" },
  "retry.retry": { en: "Retry", zh: "重試" },
  "retry.resume": { en: "Resume", zh: "續跑" },
  "retry.earliest": { en: "{verb} from {time}", zh: "最早可於 {time} {verb}" },
  "retry.inMinutes": { en: "{verb} from {time} · {minutes} min to go", zh: "最早可於 {time} {verb} · 還有 {minutes} 分鐘" },
  "retry.inOneMinute": { en: "{verb} from {time} · about 1 min to go", zh: "最早可於 {time} {verb} · 還有約 1 分鐘" },
  "retry.soon": { en: "{verb} window open · {time}", zh: "已可{verb}，等待排程 · {time}" },
  "retry.now": { en: "{verb} window open · {time}", zh: "已可{verb}，等待排程 · {time}" },
  "ops.lastScan": { en: "Last scan", zh: "上次掃描" },
  "ops.lastCompleted": { en: "Last completed", zh: "上次完成" },
  "ops.lastSync": { en: "Dashboard refreshed", zh: "儀表板更新" },
  "ops.justNow": { en: "Just now", zh: "剛剛" },
  "ops.syncFailed": { en: "Sync failed", zh: "同步失敗" },
  "activity.eyebrow": { en: "Status", zh: "狀態" },
  "activity.title": { en: "Recent video statuses", zh: "影片最近狀態" },
  "activity.latest": { en: "Latest 8 · one status per video", zh: "最近 8 筆 · 每支影片僅顯示最新狀態" },
  "activity.empty": { en: "No recent statuses.", zh: "還沒有近期狀態。" },
  "activity.completed": { en: "Completed", zh: "處理完成" },
  "activity.failed": { en: "Failed", zh: "處理失敗" },
  "activity.autoRetry": { en: "Waiting for auto-retry", zh: "等待自動重試" },
  "activity.youtubeCooldown": { en: "YouTube cooldown", zh: "YouTube 冷卻" },
  "activity.groqCooldown": { en: "Groq cooldown", zh: "Groq 冷卻" },
  "activity.finalizing": { en: "Finalizing", zh: "整理摘要中" },
  "activity.started": { en: "Processing", zh: "處理中" },
  "feedback.retryDispatched": { en: "Retry dispatched.", zh: "已派出重試工作。" },
  "feedback.retrySkipped": { en: "Retry skipped: {reason}", zh: "已略過重試：{reason}" },
  "feedback.notDispatched": { en: "No job was dispatched.", zh: "沒有派出工作。" },
  "feedback.retryFailed": { en: "Retry failed: {error}", zh: "重試失敗：{error}" },
  "feedback.scanning": { en: "Scanning playlist…", zh: "正在掃描 Playlist…" },
  "feedback.scanTotals": { en: "{scanned} scanned this pass · {eligible} candidates across pages · {dispatched} dispatched · {skipped} skipped · {failed} failed", zh: "本輪掃描 {scanned} 支 · 跨頁候選 {eligible} 支 · 已派工 {dispatched} 支 · 略過 {skipped} 支 · 失敗 {failed} 支" },
  "feedback.scanCoverage": { en: "{scanned} scanned this pass · {eligible} candidates across pages", zh: "本輪掃描 {scanned} 支 · 跨頁候選 {eligible} 支" },
  "feedback.noEligible": { en: "No eligible videos.", zh: "沒有符合條件的影片。" },
  "feedback.cooldown": { en: "Groq quota cooldown until {time} (Taipei).", zh: "Groq 額度冷卻至臺北時間 {time}。" },
  "feedback.youtubeCooldown": { en: "YouTube downloads paused until {time} (Taipei).", zh: "YouTube 下載暫停至臺北時間 {time}。" },
  "feedback.partial": { en: "Partial playlist: more pages to sync. Next scan continues here.", zh: "僅掃描部分播放清單，下次掃描會從下一頁繼續。" },
  "feedback.skipped": { en: "Skipped: {reason}", zh: "略過：{reason}" },
  "feedback.dispatchFailed": { en: "Dispatch failed: {error}", zh: "派工失敗：{error}" },
  "feedback.scanErrors": { en: "Scan encountered errors.", zh: "掃描時發生錯誤。" },
  "feedback.scanFailed": { en: "Scan failed: {error}", zh: "掃描失敗：{error}" },
  "feedback.queueSaving": { en: "Saving queue order…", zh: "正在儲存 Queue 順序…" },
  "feedback.queueSaved": { en: "Queue order saved", zh: "Queue 順序已儲存" },
  "feedback.queueLimited": { en: "First {count} priorities saved. Remaining videos follow playlist addition time.", zh: "已儲存前 {count} 支的優先序，其餘依加入清單的時間排序。" },
  "feedback.queueFailed": { en: "Could not save queue order: {error}", zh: "無法儲存 Queue 順序：{error}" },
} as const;

type DashboardCopyKey = keyof typeof DASHBOARD_COPY;
type DashboardLocale = keyof (typeof DASHBOARD_COPY)[DashboardCopyKey];

function copyText(
  key: DashboardCopyKey,
  locale: DashboardLocale = "en",
  values: Record<string, string | number> = {},
): string {
  let output: string = DASHBOARD_COPY[key][locale];
  for (const [name, value] of Object.entries(values)) output = output.replaceAll(`{${name}}`, String(value));
  return output;
}

function i18nText(key: DashboardCopyKey, values: Record<string, string | number> = {}): string {
  const dataValues = Object.entries(values)
    .map(([name, value]) => ` data-i18n-${escapeHtml(name)}="${escapeHtml(value)}"`)
    .join("");
  return `<span data-i18n="${key}"${dataValues}>${escapeHtml(copyText(key, "en", values))}</span>`;
}

function loginPage(message = ""): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Meeting Memory Dashboard</title><style>
  :root{color-scheme:dark;background:#0b0d10;color:#f5f7fa;font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px}.card{width:min(420px,100%);background:#13171c;border:1px solid #29313a;border-radius:18px;padding:28px;box-shadow:0 18px 50px rgba(0,0,0,.32)}h1{font-size:22px;margin:0 0 8px}p{color:#9ca8b5;line-height:1.5}.error{color:#ff9e9e}label{display:block;font-size:13px;color:#b9c3cd;margin:20px 0 8px}input{width:100%;padding:12px 14px;border-radius:10px;border:1px solid #35404b;background:#0d1116;color:#fff;font:inherit}button{width:100%;margin-top:14px;padding:12px;border:0;border-radius:10px;background:#f5f7fa;color:#0b0d10;font-weight:700;cursor:pointer}</style></head><body><main class="card"><h1>Meeting Memory</h1><p>Enter your existing ADMIN_TOKEN to sign in. The token is never stored in the URL or localStorage.</p>${message ? `<p class="error">${escapeHtml(message)}</p>` : ""}<form method="post" action="/dashboard/login"><label for="token">ADMIN_TOKEN</label><input id="token" name="token" type="password" autocomplete="current-password" required autofocus><button type="submit">Open Dashboard</button></form></main></body></html>`;
}

interface DashboardActivity {
  at: string;
  labelKey: DashboardCopyKey;
  detail: string;
  tone: "ok" | "info" | "warn" | "danger";
}

interface DashboardView {
  counts: {
    all: number;
    action: number;
    library: number;
    active: number;
    failed: number;
    ready: number;
    private: number;
  };
  manualFailures: number;
  attentionCount: number;
  attentionText: string;
  attentionDetail: string;
  sectionsHtml: string;
  revision: string;
  activity: DashboardActivity[];
  lastCompletedAt?: string;
}

function attentionDescription(counts: DashboardView["counts"]): string {
  if (counts.action) return copyText("attention.detailIssues");
  const automatic = counts.active + counts.failed;
  if (automatic) return copyText("attention.detailActive", "en", { count: automatic });
  return copyText("attention.detailClean");
}

function progressMarkup(entry?: ManifestEntry): string {
  if (!entry) return "—";
  if (entry.status === "completed") return i18nText("progress.complete");
  if (entry.status === "finalizing" && entry.summaryParts) {
    return i18nText("progress.summaryParts", { done: entry.savedSummaries ?? 0, total: entry.summaryParts });
  }
  if (entry.status === "finalizing") return i18nText("progress.finalizing");
  const total = entry.totalChunks || 1;
  const done = entry.completedChunks?.length || 0;
  if (total > 1 || done > 0) return i18nText("progress.chunks", { done, total });
  return entry.status === "processing" ? i18nText("progress.starting") : "—";
}

function renderDashboardView(env: Env, rows: DashboardRow[], manifest: Manifest): DashboardView {
  const { groqCooldownUntil, youtubeCooldownUntil } = queueCooldowns(manifest);
  const cooldownUntil = [groqCooldownUntil, youtubeCooldownUntil].filter(Boolean).sort().at(-1);
  const counts = {
    all: rows.length,
    action: rows.filter((row) => row.needsManualAction).length,
    library: rows.filter((row) => row.group === "library").length,
    active: rows.filter((row) => row.group === "processing" || row.group === "waiting").length,
    failed: rows.filter((row) => row.group === "failed").length,
    ready: rows.filter((row) => row.group === "ready").length,
    private: rows.filter((row) => row.video.privacyStatus.toLowerCase() === "private").length,
  };
  const manualFailures = rows.filter((row) => row.group === "failed" && row.needsManualAction).length;
  const attentionCount = counts.action;
  const activity: DashboardActivity[] = rows
    .flatMap((row): DashboardActivity[] => {
      const entry = row.entry;
      const at = rowUpdatedAt(entry);
      if (!entry || !at) return [];
      if (entry.status === "completed") return [{ at, labelKey: "activity.completed", detail: row.video.title, tone: "ok" }];
      if (row.actionKey === "action.macResume") return [{ at, labelKey: "status.paused", detail: row.video.title, tone: "warn" }];
      if (entry.status === "failed") {
        return [{
          at,
          labelKey: row.needsManualAction ? "activity.failed" : "activity.autoRetry",
          detail: row.video.title,
          tone: row.needsManualAction ? "danger" : "warn",
        }];
      }
      if (entry.status === "waiting") {
        return [{
          at,
          labelKey: row.needsManualAction ? "status.paused" : isYouTubeBotBlocked(entry) ? "activity.youtubeCooldown" : "activity.groqCooldown",
          detail: row.video.title,
          tone: "warn",
        }];
      }
      if (entry.status === "finalizing") {
        return [{ at, labelKey: "activity.finalizing", detail: row.video.title, tone: "info" }];
      }
      return [{ at, labelKey: "activity.started", detail: row.video.title, tone: "info" }];
    })
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .slice(0, 8);
  const lastCompletedAt = rows
    .map((row) => row.entry?.completedAt)
    .filter((value): value is string => Boolean(value))
    .sort((a, b) => Date.parse(b) - Date.parse(a))[0];

  const renderCard = (row: DashboardRow, queuePosition?: number): string => {
    const { video, entry } = row;
    const ownRetry = retryTime(env, row);
    const needsAudio = !entry?.totalChunks || (entry.completedChunks?.length || 0) < entry.totalChunks;
    const blocked = !entry?.mac && cooldownUntil && needsAudio && !row.needsManualAction && row.statusKey !== "status.durationPending" &&
      ["ready", "waiting", "failed"].includes(row.group) && (!ownRetry || Date.parse(cooldownUntil) >= Date.parse(ownRetry));
    const retryAt = blocked ? cooldownUntil : ownRetry;
    const retryLabel = blocked ? "card.recheck" : "card.retryNow";
    const studio = `https://studio.youtube.com/video/${encodeURIComponent(video.id)}/edit`;
    const playlist = `https://www.youtube.com/watch?v=${encodeURIComponent(video.id)}&list=${encodeURIComponent(env.YOUTUBE_PLAYLIST_ID)}`;
    const watch = `https://youtu.be/${encodeURIComponent(video.id)}`;
    const transcript = entry?.status === "completed" && entry.path
      ? `https://github.com/${encodeURIComponent(env.AI_MEMORY_OWNER)}/${encodeURIComponent(env.AI_MEMORY_REPO)}/blob/${encodeURIComponent(env.AI_MEMORY_BRANCH)}/${entry.path.split("/").map(encodeURIComponent).join("/")}`
      : "";
    const completedChunkCount = entry?.completedChunks?.length || 0;
    const totalChunkCount = entry?.totalChunks || 1;
    const resolverStageFailed = entry?.status === "failed" && completedChunkCount < totalChunkCount;
    const showResolverRun = Boolean(
      entry?.resolverRunUrl &&
      (entry.status === "processing" || entry.status === "waiting" || resolverStageFailed),
    );
    const runLinkKey: DashboardCopyKey = resolverStageFailed ? "card.viewFailedRun" : "card.viewRun";
    const resolverRunLink = showResolverRun
      ? `<a class="run-link${resolverStageFailed ? " failed" : ""}" href="${escapeHtml(entry?.resolverRunUrl)}" target="_blank" rel="noreferrer" title="GitHub Actions"><svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M7 13 13.5 6.5M9 6.5h4.5V11" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M12 10.5v4H5.5v-6.5h4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg><span data-i18n="${runLinkKey}">${escapeHtml(copyText(runLinkKey))}</span></a>`
      : "";
    const privacy = video.privacyStatus.toLowerCase();
    const privacyClass = privacy === "private" ? "muted" : privacy === "unlisted" ? "warn" : "ok";
    const privacyLabel = privacy ? privacy[0].toUpperCase() + privacy.slice(1) : video.privacyStatus;
    const error = entry?.lastError
      ? `<details class="error-details"><summary data-i18n="card.error">${escapeHtml(copyText("card.error"))}</summary><pre>${escapeHtml(entry.lastError)}</pre></details>`
      : "";
    const history = `<details class="history"><summary data-i18n="history.title">${escapeHtml(copyText("history.title"))}</summary>
         <ol></ol><div role="status"></div><button type="button" data-history-more hidden></button></details>`;
    const retry = !entry?.mac && row.group === "failed" && privacy === "unlisted" && (!row.needsManualAction || row.statusKey === "status.review")
      ? `<button class="retry-control motion-button" type="button" data-retry-video="${escapeHtml(video.id)}"><span class="motion-icon icon-default" aria-hidden="true"><svg viewBox="0 0 20 20" fill="none"><path d="M15.8 6.6V3.8m0 0H13m2.8 0-2.1 2.1a6 6 0 1 0 1.35 6.45" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg></span><span class="motion-icon icon-busy" aria-hidden="true"><svg viewBox="0 0 20 20" fill="none"><circle cx="10" cy="10" r="6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-dasharray="25 12"/></svg></span><span class="motion-icon icon-success" aria-hidden="true"><svg viewBox="0 0 20 20" fill="none"><path d="m5.5 10.2 2.8 2.8 6.2-6.3" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg></span><span class="motion-label" data-i18n="${retryLabel}">${escapeHtml(copyText(retryLabel))}</span></button>`
      : "";
    const retryKind = row.group === "failed" || isYouTubeBotBlocked(entry) ? "retry" : "resume";
    const waiting = retryAt
      ? `<span class="subtle retry-time" data-retry-at="${escapeHtml(retryAt)}" data-retry-kind="${retryKind}">${escapeHtml(copyText("retry.earliest", "en", { verb: copyText(`retry.${retryKind}`), time: taipeiTime(retryAt) }))}</span>`
      : "";
    const percent = progressPercent(entry);
    const progress = percent !== undefined
      ? `<div class="progress-row"><div class="progress-track" role="progressbar" aria-valuenow="${percent}" data-progress-percent="${percent}" aria-label="Transcription progress ${percent}%"><span class="progress-fill" style="width:${percent}%"></span></div><span class="progress-value" data-progress-value="${percent}">${percent}%</span></div>`
      : "";
    const queueable = row.group === "ready" && privacy === "unlisted" && queuePosition !== undefined;
    const queueActionKey: DashboardCopyKey = queuePosition === 0 ? "queue.nextUp" : "queue.processNext";
    const queuePriority = queueable
      ? `<div class="queue-priority" data-queue-priority>
          <span class="queue-drag" draggable="true" data-queue-drag title="${escapeHtml(copyText("queue.drag"))}" aria-label="${escapeHtml(copyText("queue.drag"))}" role="button" tabindex="0"><svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><circle cx="7" cy="5" r="1.15" fill="currentColor"/><circle cx="13" cy="5" r="1.15" fill="currentColor"/><circle cx="7" cy="10" r="1.15" fill="currentColor"/><circle cx="13" cy="10" r="1.15" fill="currentColor"/><circle cx="7" cy="15" r="1.15" fill="currentColor"/><circle cx="13" cy="15" r="1.15" fill="currentColor"/></svg></span>
          <span class="queue-position${queuePosition === 0 ? " is-next" : ""}" data-queue-position aria-label="${escapeHtml(copyText("queue.position", "en", { position: (queuePosition || 0) + 1 }))}">${queuePosition === 0 ? i18nText("queue.nextUp") : `#${(queuePosition || 0) + 1}`}</span>
          <button class="queue-next${queuePosition === 0 ? " is-next" : ""}" type="button" data-process-next="${escapeHtml(video.id)}" data-tooltip="${escapeHtml(copyText(queueActionKey))}" aria-label="${escapeHtml(copyText(queueActionKey))}" title="${escapeHtml(copyText(queueActionKey))}" ${queuePosition === 0 ? "disabled" : ""}><svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M11.8 2.8 5.9 10h4l-1.1 7.2 5.7-8h-3.8l1.1-6.4Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg><span class="sr-only motion-label" data-i18n="${queueActionKey}">${escapeHtml(copyText(queueActionKey))}</span></button>
        </div>`
      : "";
    const status = row.statusKey ? i18nText(row.statusKey) : escapeHtml(row.statusLabel);
    const action = blocked
      ? i18nText(cooldownUntil === youtubeCooldownUntil ? "action.youtubeCooldown" : "action.groqCooldown")
      : row.actionKey ? i18nText(row.actionKey) : escapeHtml(row.actionHint);
    const statusTone = row.group === "library" ? "action" : row.group === "untracked" ? "private" : row.group;
    return `<article class="video-card${queueable ? ` queue-card${queuePosition === 0 ? " queue-next-up" : ""}` : ""}" data-video-id="${escapeHtml(video.id)}" data-group="${row.group}" data-privacy="${escapeHtml(privacy)}" data-status-key="${escapeHtml(row.statusKey || row.group)}" data-search="${escapeHtml(`${video.title} ${video.id}`.toLowerCase())}"${queueable ? ' data-queueable="true"' : ""}>
      <div class="topline"><div class="title-wrap"><h3>${escapeHtml(video.title)}</h3><div class="meta"><span>${escapeHtml(durationLabel(video.durationSeconds))}</span><span class="badge ${privacyClass}">${escapeHtml(privacyLabel)}</span></div></div><div class="state-cluster">${queuePriority}<span class="status status-${statusTone}" data-status-pill>${status}</span></div></div>
      <div class="status-grid"><div><span class="label" data-i18n="card.action">${escapeHtml(copyText("card.action"))}</span><strong>${action}</strong></div><div><span class="label" data-i18n="card.progress">${escapeHtml(copyText("card.progress"))}</span><strong>${progressMarkup(entry)}</strong>${progress}${waiting}</div><div><span class="label" data-i18n="card.updated">${escapeHtml(copyText("card.updated"))}</span><strong>${escapeHtml(taipeiTime(rowUpdatedAt(entry)))}</strong></div></div>
      ${error}
      ${history}
      <div class="card-footer"><div class="links"><a class="primary" href="${studio}" target="_blank" rel="noreferrer" data-i18n="card.editStudio">${escapeHtml(copyText("card.editStudio"))}</a><a href="${playlist}" target="_blank" rel="noreferrer">Playlist</a><a href="${watch}" target="_blank" rel="noreferrer">YouTube</a>${resolverRunLink}${transcript ? `<a href="${transcript}" target="_blank" rel="noreferrer">Transcript</a>` : ""}${retry}</div><span class="video-id" title="Video ID">${escapeHtml(video.id)}</span></div>
    </article>`;
  };

  const section = (
    id: "attention" | "active" | "queue" | "library" | "archive",
    groups: DashboardGroup[],
    collapsible = false,
  ): string => {
    const sectionRows = rows.filter((row) => groups.includes(row.group));
    const count = sectionRows.length;
    const eyebrowKey = `section.${id}.eyebrow` as DashboardCopyKey;
    const titleKey = `section.${id}.title` as DashboardCopyKey;
    const descriptionKey = `section.${id}.description` as DashboardCopyKey;
    const emptyKey: DashboardCopyKey = id === "attention" ? "empty.attention" : "empty.generic";
    const queuePositions = new Map(
      id === "queue"
        ? sectionRows
            .filter((row) => row.video.privacyStatus.toLowerCase() === "unlisted")
            .map((row, index) => [row.video.id, index] as const)
        : [],
    );
    return `<section class="flow-section${collapsible ? " collapsible collapsed" : ""}" data-section="${id}" data-groups="${groups.join(",")}"${id === "library" || id === "archive" ? " hidden" : ""}>
      <div class="section-head"><div><div class="eyebrow" data-i18n="${eyebrowKey}">${escapeHtml(copyText(eyebrowKey))}</div><h2><span data-i18n="${titleKey}">${escapeHtml(copyText(titleKey))}</span><span class="section-count">${count}</span></h2><p data-i18n="${descriptionKey}">${escapeHtml(copyText(descriptionKey))}</p></div>${collapsible ? `<button class="section-toggle" type="button" aria-expanded="false" data-i18n="section.expand">${escapeHtml(copyText("section.expand"))}</button>` : ""}</div>
      <div class="section-body">${sectionRows.map((row) => renderCard(row, queuePositions.get(row.video.id))).join("") || `<div class="section-empty" data-i18n="${emptyKey}">${escapeHtml(copyText(emptyKey))}</div>`}</div>
    </section>`;
  };

  const attentionText = attentionCount ? copyText("attention.paused", "en", { count: attentionCount }) : copyText("attention.none");
  const attentionDetail = attentionDescription(counts);
  const sectionsHtml = [
    section("attention", ["failed"]),
    section("active", ["processing", "waiting"]),
    section("queue", ["ready"]),
    section("library", ["library"]),
    section("archive", ["private", "untracked"], true),
  ].join("");

  const revision = [
    manifest.updatedAt,
    cooldownUntil || "",
    ...rows.map((row) => [
      row.video.id,
      row.video.title,
      row.video.durationSeconds || 0,
      row.video.privacyStatus,
      row.group,
      row.entry?.status || "",
      rowUpdatedAt(row.entry) || "",
      row.entry?.retryAfterAt || "",
      row.entry?.completedChunks?.length || 0,
      row.entry?.totalChunks || 0,
      row.entry?.summaryParts || 0,
      row.entry?.savedSummaries || 0,
      row.entry?.path || "",
    ].map(encodeURIComponent).join(":")),
  ].join("|");

  return {
    counts,
    manualFailures,
    attentionCount,
    attentionText,
    attentionDetail,
    sectionsHtml,
    revision,
    activity,
    lastCompletedAt,
  };
}

async function loadDashboardState(env: Env): Promise<{ rows: DashboardRow[]; manifest: Manifest; lastScan?: { value: string; updatedAt: string } }> {
  const [videos, manifestResult, lastScan, queueOrder] = await Promise.all([
    dashboardPlaylist(env),
    loadManifest(env),
    getRuntimeMeta(env, "playlist_last_scan"),
    getPlaylistQueueOrder(env),
  ]);
  const queueRank = new Map(queueOrder.map((videoId, index) => [videoId, index]));
  const rows = videos
    .map((video) => buildDashboardRow(video, manifestResult.manifest))
    .sort((a, b) => {
      const rank = stateRank(a.group) - stateRank(b.group);
      if (rank !== 0) return rank;
      if (a.group === "ready" && b.group === "ready") {
        const aQueueRank = queueRank.get(a.video.id);
        const bQueueRank = queueRank.get(b.video.id);
        if (aQueueRank !== undefined && bQueueRank !== undefined && aQueueRank !== bQueueRank) return aQueueRank - bQueueRank;
        if (aQueueRank !== undefined) return -1;
        if (bQueueRank !== undefined) return 1;
      }
      const aTime = Date.parse(a.video.playlistAddedAt || a.video.publishedAt || "1970-01-01");
      const bTime = Date.parse(b.video.playlistAddedAt || b.video.publishedAt || "1970-01-01");
      return a.group === "ready" ? aTime - bTime : bTime - aTime;
    });
  return { rows, manifest: manifestResult.manifest, lastScan };
}

function parseLastScan(lastScan?: { value: string; updatedAt: string }): Record<string, unknown> & { at?: string } {
  if (!lastScan) return {};
  try {
    const parsed = JSON.parse(lastScan.value) as Record<string, unknown>;
    const scan: Record<string, unknown> & { at: string } = {
      at: typeof parsed.at === "string" && parsed.at ? parsed.at : lastScan.updatedAt,
    };
    for (const key of ["trigger", "outcome", "groqCooldownUntil", "youtubeCooldownUntil", "reason", "error"]) {
      if (typeof parsed[key] === "string") scan[key] = parsed[key];
    }
    for (const key of ["scanned", "eligible", "claimed", "dispatched", "skipped", "failed"]) {
      const value = parsed[key];
      if (typeof value === "number") scan[key] = value;
      else if (Array.isArray(value)) scan[key] = value.length;
    }
    if (Array.isArray(parsed.skipped) && typeof parsed.skipped[0]?.reason === "string") scan.reason ??= parsed.skipped[0].reason;
    if (Array.isArray(parsed.failed) && typeof parsed.failed[0]?.error === "string") scan.dispatchError = parsed.failed[0].error;
    if (parsed.playlistPartial === true) scan.playlistPartial = true;
    return scan;
  } catch {
    return { at: lastScan.updatedAt };
  }
}

function dashboardData(env: Env, rows: DashboardRow[], manifest: Manifest, lastScan?: { value: string; updatedAt: string }): Record<string, unknown> {
  const view = renderDashboardView(env, rows, manifest);
  return {
    revision: view.revision,
    counts: view.counts,
    manualFailures: view.manualFailures,
    attentionCount: view.attentionCount,
    attentionText: view.attentionText,
    attentionDetail: view.attentionDetail,
    manifestUpdatedAt: taipeiTime(manifest.updatedAt),
    sectionsHtml: view.sectionsHtml,
    activity: view.activity,
    lastCompletedAt: view.lastCompletedAt,
    lastScan: parseLastScan(lastScan),
  };
}

export function renderDashboard(env: Env, rows: DashboardRow[], manifest: Manifest, lastScan?: { value: string; updatedAt: string }): string {
  const view = renderDashboardView(env, rows, manifest);
  const { counts, attentionCount, sectionsHtml, activity, lastCompletedAt } = view;
  const scan = parseLastScan(lastScan);
  const initialAttentionTitle = view.attentionText;
  const initialAttentionDetail = view.attentionDetail;
  const filterIds = ["work", "library", "active", "ready", "failed", "private", "unlisted", "all"] as const;
  const filterHtml = filterIds.map((id) =>
    `<button class="filter${id === "work" ? " active" : ""}" data-filter="${id}" aria-pressed="${id === "work"}" data-i18n="filter.${id}">${escapeHtml(copyText(`filter.${id}`))}</button>`,
  ).join("");
  const activityHtml = activity.map((item) =>
    `<div class="activity-item" data-activity-key="${escapeHtml(`${item.at}|${item.labelKey}|${item.detail}`)}"><span class="activity-dot ${item.tone}"></span><div><strong data-i18n="${item.labelKey}">${escapeHtml(copyText(item.labelKey))}</strong><span>${escapeHtml(item.detail)}</span></div><time>${escapeHtml(taipeiTime(item.at))}</time></div>`,
  ).join("") || `<div class="activity-empty" data-i18n="activity.empty">${escapeHtml(copyText("activity.empty"))}</div>`;
  const clientCopy = JSON.stringify(DASHBOARD_COPY).replace(/</g, "\\u003c");

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Meeting Memory Dashboard</title><style>
  .ops-item,.run-status{overflow-wrap:anywhere}
  .history{font-size:12px;line-height:1.5;margin:8px 0;color:#b4c0cc}
  .history summary,.history button{cursor:pointer;color:var(--blue);padding:5px 0;width:fit-content}
  .history summary:focus-visible,.history button:focus-visible{outline:2px solid var(--blue);outline-offset:2px}
  .history button{background:none;border:none}
  .history ol{margin:0;padding:0;list-style:none}
  .history li{display:flex;flex-wrap:wrap;gap:2px 12px;padding:7px 0;border-top:1px solid var(--line-soft)}
  .history time,.history small{font-size:11px;color:#a7b5c4;font-variant-numeric:tabular-nums}
  .history strong{color:var(--text);font-weight:550}
  .history li span{color:var(--warn)}
  .shell .ops-item span,.shell .label,.shell .activity-item span,.shell .activity-item time,
  .shell .meta,.shell .sync-copy span,.shell .subtle,.shell .overview-total,.shell .eyebrow{color:#95a5b3}
  .shell .video-id{color:#95a5b3;opacity:1;font-size:10px}
  .shell .ops-item strong{line-height:1.5}
  .shell .search-wrap input::placeholder{color:#8e9dad}
  :root{color-scheme:dark;--bg:#090b0e;--panel:#101419;--panel-raised:#13181e;--panel-soft:#0c1014;--line:#232c35;--line-soft:#1b232b;--text:#f4f7f9;--muted:#8b98a5;--muted-2:#687683;--success:#83dfa5;--blue:#83c7ff;--warn:#edc96c;--danger:#ff9898;--violet:#c5b7ff;font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}*{box-sizing:border-box}html{background:var(--bg)}body{margin:0;min-height:100vh;background:radial-gradient(circle at 50% -20%,#17202a 0,transparent 36rem),var(--bg);color:var(--text)}button,input{font:inherit}.shell{width:min(1180px,calc(100% - 36px));margin:0 auto;padding:30px 0 64px}.page-header{display:grid;grid-template-columns:minmax(0,1fr) auto;grid-template-areas:"brand actions" "feedback feedback";gap:18px 28px;align-items:center;margin-bottom:22px}.brand{grid-area:brand;min-width:0}.eyebrow{font-size:10px;font-weight:750;letter-spacing:.14em;text-transform:uppercase;color:#718090;margin-bottom:7px}h1{font-size:30px;line-height:1.05;letter-spacing:-.035em;margin:0}.subtitle{color:var(--muted);margin:8px 0 0;font-size:14px;line-height:1.5}.header-actions{grid-area:actions;display:flex;gap:9px;align-items:center;justify-content:flex-end;flex-wrap:wrap}.sync-panel{display:flex;align-items:center;gap:10px;min-height:42px;padding:6px 7px 6px 11px;border:1px solid var(--line);border-radius:12px;background:rgba(16,20,25,.82);box-shadow:0 8px 24px rgba(0,0,0,.14)}.sync-dot{width:7px;height:7px;border-radius:999px;background:var(--success);box-shadow:0 0 0 4px rgba(131,223,165,.08);flex:0 0 auto}.sync-copy{display:grid;gap:1px;min-width:128px}.sync-copy strong{font-size:12px;font-weight:650;color:#dbe4eb}.sync-copy span{font-size:10px;color:#73818e}.icon-control{width:30px;height:30px;display:grid;place-items:center;border:0;border-radius:8px;background:transparent;color:#98a5b1;cursor:pointer;transition:background .16s ease,color .16s ease,transform .16s ease}.icon-control:hover{background:#1b2229;color:#f3f6f8}.icon-control:active{transform:scale(.96)}.icon-control svg{width:15px;height:15px}.icon-control.spinning svg{animation:spin .8s linear infinite}@keyframes spin{to{transform:rotate(360deg)}}.control,.logout{border-radius:11px;cursor:pointer;font-size:13px;transition:transform .16s ease,background .16s ease,border-color .16s ease,color .16s ease}.control{min-height:42px;padding:0 15px;border:1px solid #e9eef2;background:#edf2f5;color:#0a0d10;font-weight:750;box-shadow:0 6px 20px rgba(0,0,0,.14)}.control:hover{background:#fff}.control:active{transform:translateY(1px)}.control:disabled{opacity:.55;cursor:wait}.logout{min-height:42px;padding:0 11px;border:1px solid transparent;background:transparent;color:#84919d}.language-toggle{min-height:34px;padding:0 10px;border:1px solid var(--line);border-radius:9px;background:#0f1419;color:#9eabb6;font-size:11px;font-weight:700;cursor:pointer}.language-toggle:hover{color:#eef3f6;background:#171e24}.logout:hover{background:#13191f;color:#d5dde4;border-color:#202932}.run-status{grid-area:feedback;font-size:12px;color:#8f9daa;min-height:0;text-align:right;margin-top:-8px}.run-status:not(:empty){min-height:18px}.run-status.error{color:var(--danger)}.attention-strip{display:flex;gap:13px;align-items:center;border:1px solid #21302a;border-radius:15px;background:linear-gradient(180deg,rgba(18,38,28,.66),rgba(13,25,19,.66));padding:14px 16px;margin-bottom:18px}.attention-strip.warn{border-color:#473026;background:linear-gradient(180deg,rgba(56,31,24,.72),rgba(35,22,19,.7))}.attention-icon{width:30px;height:30px;border-radius:10px;display:grid;place-items:center;flex:0 0 auto;background:#152c20;color:var(--success);font-weight:800}.attention-strip.warn .attention-icon{background:#3a211a;color:#ffb49a}.attention-copy{display:grid;gap:3px}.attention-copy strong{font-size:13px}.attention-copy span{font-size:11px;color:#8f9c97;line-height:1.45}.overview{margin-bottom:12px}.overview-head{display:flex;align-items:end;justify-content:space-between;gap:16px;margin:0 2px 10px}.overview-head h2{font-size:14px;margin:0;letter-spacing:-.01em}.overview-total{font-size:11px;color:#71808d}.stats{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:9px}.stat{appearance:none;text-align:left;color:inherit;position:relative;overflow:hidden;background:linear-gradient(180deg,#11161b,#0f1318);border:1px solid var(--line-soft);border-radius:14px;padding:14px 14px 13px;min-height:78px;cursor:pointer;transition:border-color .16s ease,transform .16s ease,background .16s ease}.stat:hover{border-color:#33404b;background:#13191f}.stat:active{transform:translateY(1px)}.stat::before{content:"";position:absolute;inset:0 auto 0 0;width:2px;background:#44515d}.stat-action::before{background:var(--success)}.stat-active::before{background:var(--blue)}.stat-failed::before{background:var(--danger)}.stat-ready::before{background:var(--violet)}.stat-private::before{background:#788592}.stat.active{border-color:#45525d;background:#171e24}.stat b{font-size:23px;line-height:1;letter-spacing:-.025em;display:block;margin-bottom:8px}.stat span{font-size:11px;color:#7f8d99;line-height:1.3}.toolbar{position:sticky;top:0;z-index:5;padding:12px 0 14px;background:linear-gradient(180deg,rgba(9,11,14,.98) 0,rgba(9,11,14,.93) 76%,rgba(9,11,14,0) 100%);backdrop-filter:blur(14px)}.toolbar-surface{display:flex;gap:10px;align-items:center;padding:8px;border:1px solid var(--line-soft);border-radius:14px;background:rgba(15,19,24,.94);box-shadow:0 10px 30px rgba(0,0,0,.16)}.search-wrap{position:relative;flex:1;min-width:180px}.search-wrap svg{position:absolute;left:11px;top:50%;transform:translateY(-50%);width:15px;height:15px;color:#687783;pointer-events:none}.toolbar input{width:100%;height:38px;background:#0c1014;border:1px solid #202a33;color:#f4f7f9;border-radius:9px;padding:0 12px 0 34px;outline:none}.toolbar input:focus{border-color:#465563;box-shadow:0 0 0 3px rgba(123,147,169,.08)}.toolbar input::placeholder{color:#596672}.filters{display:flex;gap:5px;align-items:center;overflow-x:auto;scrollbar-width:none}.filters::-webkit-scrollbar{display:none}.filter{height:34px;background:transparent;border:1px solid transparent;color:#84929f;border-radius:8px;padding:0 10px;cursor:pointer;font-size:12px;white-space:nowrap}.filter:hover{background:#171d23;color:#c2ccd4}.filter.active{background:#202830;color:#f3f6f8;border-color:#29343e}.flow{display:grid;gap:26px}.flow-section{display:grid;gap:10px}.flow-section[hidden]{display:none}.section-head{display:flex;justify-content:space-between;align-items:end;gap:20px;padding:0 2px}.section-head h2{display:flex;align-items:center;gap:8px;font-size:17px;line-height:1.2;margin:0;letter-spacing:-.015em}.section-count{font-size:10px;color:#8795a1;border:1px solid #27313a;background:#11171c;border-radius:999px;padding:3px 7px;font-weight:650}.section-head p{margin:6px 0 0;color:#6e7b87;font-size:11px;line-height:1.45}.section-toggle{border:1px solid #28333d;background:#11171c;color:#9eabb6;border-radius:9px;padding:7px 10px;font-size:11px;cursor:pointer}.section-body{display:grid;gap:10px}.flow-section.collapsed .section-body{display:none}.section-empty{padding:22px 18px;border:1px dashed #21302a;border-radius:14px;background:#0d1210;color:#6f8378;font-size:12px}.video-card{position:relative;background:linear-gradient(180deg,#101419,#0f1317);border:1px solid #202932;border-radius:16px;padding:18px;box-shadow:0 8px 28px rgba(0,0,0,.09);transition:border-color .16s ease,background .16s ease}.video-card:hover{border-color:#2d3944;background:#11161b}.video-card[hidden]{display:none}.topline{display:flex;justify-content:space-between;gap:18px;align-items:flex-start}.title-wrap{min-width:0}h3{font-size:16px;margin:0 0 8px;line-height:1.45;letter-spacing:-.01em}.meta{display:flex;gap:7px;align-items:center;flex-wrap:wrap;font-size:11px;color:#71808d}.badge,.status{font-size:10px;border-radius:999px;padding:4px 8px;white-space:nowrap}.badge{background:#1a222a}.badge.warn{color:#e8c86d;background:#292416}.badge.ok{color:#82dba2;background:#14251b}.badge.muted{color:#9ba7b2;background:#1a2025}.status{height:max-content;font-weight:700;border:1px solid transparent}.status-action{background:#132b1d;color:#88e0a7;border-color:#1a4028}.status-processing{background:#11283a;color:#8bc8f5;border-color:#173b55}.status-waiting{background:#2a2413;color:#e8c86e;border-color:#443a1d}.status-failed{background:#301819;color:#ff9d9d;border-color:#4a2223}.status-ready{background:#242138;color:#c7baff;border-color:#373153}.status-private{background:#1c2227;color:#9ba8b2;border-color:#2b333a}.status-grid{display:grid;grid-template-columns:2fr 1fr 1fr;gap:8px;margin:15px 0}.status-grid>div{background:#0c1014;border:1px solid #1a2229;border-radius:10px;padding:10px 11px}.label{display:block;color:#61707d;font-size:10px;font-weight:650;letter-spacing:.04em;margin-bottom:5px}.status-grid strong{font-size:12px;line-height:1.45;color:#cdd6dd;font-weight:620}.subtle{display:block;color:#788692;font-size:10px;margin-top:5px}.progress-row{display:flex;align-items:center;gap:7px;margin-top:7px;color:#74828e;font-size:9px}.progress-track{height:4px;flex:1;overflow:hidden;border-radius:999px;background:#1b242c}.progress-fill{display:block;height:100%;border-radius:inherit;background:#72bdf1}.card-footer{display:flex;align-items:center;justify-content:space-between;gap:12px}.links{display:flex;gap:7px;flex-wrap:wrap}.links a{color:#9eabb6;text-decoration:none;border:1px solid #26313a;border-radius:9px;padding:7px 10px;font-size:11px;transition:background .15s ease,border-color .15s ease,color .15s ease}.links a:hover{background:#161d23;border-color:#35424d;color:#e4eaee}.links a.primary{background:#17202a;color:#d9e3ea;border-color:#2b3945;font-weight:650}.links a.run-link{display:inline-flex;align-items:center;gap:5px;color:#9fcaf0;border-color:#274158;background:#111d27}.links a.run-link:hover{color:#d9edff;border-color:#355a78;background:#142635}.links a.run-link.failed{color:#f3aaaa;border-color:#4a2a2b;background:#211617}.links a.run-link.failed:hover{color:#ffd0d0;border-color:#663738;background:#2b191a}.links a.run-link svg{width:13px;height:13px;flex:0 0 auto}.retry-control{color:#ffc0b6;border:1px solid #4b2b29;border-radius:9px;padding:7px 10px;font-size:11px;background:#251716;cursor:pointer}.retry-control:hover{background:#321d1b}.ops-strip{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:9px;margin:0 0 18px}.ops-item{border:1px solid var(--line-soft);background:#0e1317;border-radius:12px;padding:10px 12px}.ops-item span{display:block;color:#667581;font-size:9px;text-transform:uppercase;letter-spacing:.08em;margin-bottom:4px}.ops-item strong{font-size:11px;color:#b9c5ce}.activity-panel{border:1px solid var(--line-soft);background:#0e1216;border-radius:15px;padding:15px;margin-top:2px}.activity-head{display:flex;justify-content:space-between;align-items:end;margin-bottom:10px}.activity-head h2{font-size:14px;margin:0}.activity-list{display:grid}.activity-item{display:grid;grid-template-columns:8px minmax(0,1fr) auto;gap:10px;align-items:center;padding:9px 2px;border-top:1px solid #182027}.activity-item:first-child{border-top:0}.activity-dot{width:6px;height:6px;border-radius:999px;background:#7d8b96}.activity-dot.ok{background:var(--success)}.activity-dot.info{background:var(--blue)}.activity-dot.warn{background:var(--warn)}.activity-dot.danger{background:var(--danger)}.activity-item div{display:grid;gap:2px}.activity-item strong{font-size:11px}.activity-item span,.activity-item time{font-size:10px;color:#6f7d89}.activity-item time{white-space:nowrap}.activity-empty{font-size:11px;color:#6f7d89;padding:8px 2px}.sync-panel.stale .sync-dot{background:var(--warn);box-shadow:0 0 0 4px rgba(237,201,108,.08)}.sync-panel.offline .sync-dot{background:var(--danger);box-shadow:0 0 0 4px rgba(255,152,152,.08)}.video-id{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:#46535e;font-size:9px;opacity:.72}.error-details{margin:10px 0 12px;color:#d9a3a3;font-size:11px}.error-details summary{cursor:pointer}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#0a0d10;border:1px solid #241a1b;padding:10px;border-radius:9px;color:#c7a3a3}.empty{padding:44px 28px;text-align:center;color:#73808c;border:1px dashed #26313a;border-radius:15px;background:#0d1115}@media(max-width:900px){.page-header{grid-template-columns:1fr;grid-template-areas:"brand" "actions" "feedback";gap:14px}.header-actions{justify-content:flex-start}.run-status{text-align:left;margin-top:-4px}.stats{grid-template-columns:repeat(3,1fr)}.toolbar-surface{align-items:stretch;flex-direction:column}.search-wrap{width:100%}.filters{width:100%}}@media(max-width:620px){.ops-strip{grid-template-columns:1fr}.activity-item{grid-template-columns:8px minmax(0,1fr)}.activity-item time{grid-column:2}.shell{width:min(100% - 20px,1180px);padding-top:20px}.header-actions{display:grid;grid-template-columns:1fr auto auto;width:100%}.sync-panel{grid-column:1/-1}.control{width:100%}.stats{grid-template-columns:repeat(2,1fr)}.toolbar{margin:0 -2px}.status-grid{grid-template-columns:1fr 1fr}.status-grid>div:first-child{grid-column:1/-1}.topline{gap:10px}h1{font-size:27px}.video-card{padding:15px}.card-footer{align-items:flex-end}.video-id{display:none}.section-head p{max-width:290px}}@media(prefers-reduced-motion:reduce){*{scroll-behavior:auto!important;transition:none!important}.icon-control.spinning svg{animation:none}}
  
  .header-actions{gap:8px}.language-toggle{position:relative;width:38px;height:38px;min-height:38px;padding:0;display:grid;place-items:center;border:1px solid #27323b;border-radius:11px;background:#10161b;color:#98a7b3;cursor:pointer;transition:background .18s ease,border-color .18s ease,color .18s ease,transform .18s cubic-bezier(.2,.8,.2,1);box-shadow:none}.language-toggle:hover{background:#171e24;border-color:#3a4854;color:#eef3f6}.language-toggle:active{transform:scale(.94)}.language-toggle svg{width:17px;height:17px;transition:transform .32s cubic-bezier(.2,.8,.2,1),opacity .18s ease}.language-toggle.switching svg{transform:rotate(100deg) scale(.86);opacity:.72}.language-toggle::after{content:attr(data-tooltip);position:absolute;right:0;top:calc(100% + 9px);z-index:20;pointer-events:none;white-space:nowrap;padding:6px 8px;border:1px solid #27323b;border-radius:8px;background:#11171c;color:#c4ced6;font-size:10px;font-weight:600;opacity:0;transform:translateY(-3px) scale(.98);transition:opacity .14s ease,transform .14s ease;box-shadow:0 8px 24px rgba(0,0,0,.28)}.language-toggle:hover::after,.language-toggle:focus-visible::after{opacity:1;transform:translateY(0) scale(1)}.language-toggle:focus-visible,.icon-control:focus-visible,.control:focus-visible,.logout:focus-visible,.filter:focus-visible,.stat:focus-visible,.section-toggle:focus-visible,.retry-control:focus-visible{outline:2px solid #6db6ea;outline-offset:2px}.video-card{transition:border-color .18s ease,background .18s ease,transform .18s cubic-bezier(.2,.8,.2,1),box-shadow .18s ease}.video-card:hover{transform:translateY(-1px);box-shadow:0 12px 34px rgba(0,0,0,.14)}.attention-strip{transition:border-color .22s ease,background .22s ease,transform .22s ease}.sync-dot{transition:background .2s ease,box-shadow .2s ease}.sync-panel.sync-success .sync-dot{animation:syncPulse .52s ease}.stat b.count-pop{animation:countPop .24s cubic-bezier(.2,.8,.2,1)}.flow.content-updated{animation:contentRefresh .28s cubic-bezier(.2,.8,.2,1)}.section-body.archive-enter{animation:archiveEnter .2s cubic-bezier(.2,.8,.2,1)}@keyframes syncPulse{0%{transform:scale(1)}45%{transform:scale(1.55)}100%{transform:scale(1)}}@keyframes countPop{0%{transform:translateY(0);opacity:1}45%{transform:translateY(-2px);opacity:.7}100%{transform:translateY(0);opacity:1}}@keyframes contentRefresh{0%{opacity:.78;transform:translateY(3px)}100%{opacity:1;transform:none}}@keyframes archiveEnter{0%{opacity:0;transform:translateY(-5px)}100%{opacity:1;transform:none}}@media(max-width:620px){.language-toggle{width:36px;height:36px;min-height:36px}.language-toggle::after{display:none}}@media(prefers-reduced-motion:reduce){.language-toggle svg,.video-card,.attention-strip,.sync-dot{transition:none!important}.language-toggle.switching svg,.sync-panel.sync-success .sync-dot,.stat b.count-pop,.flow.content-updated,.section-body.archive-enter{animation:none!important}}
  .motion-button{display:inline-flex;align-items:center;justify-content:center;gap:7px;position:relative}.motion-icon{width:16px;height:16px;display:inline-grid;place-items:center;flex:0 0 auto;transition:opacity .16s ease,transform .2s cubic-bezier(.2,.8,.2,1)}.motion-icon svg{width:100%;height:100%}.motion-button .icon-busy,.motion-button .icon-success{position:absolute;left:14px;opacity:0;transform:scale(.72)}.retry-control.motion-button .icon-busy,.retry-control.motion-button .icon-success{left:9px}.motion-button.busy .icon-default,.motion-button.success .icon-default{opacity:0;transform:scale(.72)}.motion-button.busy .icon-busy,.motion-button.success .icon-success{opacity:1;transform:scale(1)}.motion-button.busy .icon-busy svg{animation:buttonSpin .72s linear infinite}.motion-label{transition:opacity .16s ease,transform .18s ease}.motion-button.busy .motion-label{opacity:.72}.scan-control.success{border-color:#bde9cb;background:#e8f7ed}.progress-fill{transition:width .35s cubic-bezier(.2,.8,.2,1)}.progress-value{font-variant-numeric:tabular-nums;min-width:29px;text-align:right}.status{transition:background .2s ease,border-color .2s ease,color .2s ease,transform .2s cubic-bezier(.2,.8,.2,1),opacity .16s ease}.status.status-morph{animation:statusMorph .22s cubic-bezier(.2,.8,.2,1)}.video-card.state-changed{animation:stateEdge .42s ease}.video-card.completed-now{animation:completionEdge .58s ease}.video-card.card-enter{animation:cardEnter .24s cubic-bezier(.2,.8,.2,1)}.attention-strip.attention-changed{animation:attentionShift .28s cubic-bezier(.2,.8,.2,1)}.attention-icon.icon-changed{animation:attentionIcon .24s cubic-bezier(.2,.8,.2,1)}.activity-item.activity-new{animation:activityEnter .26s cubic-bezier(.2,.8,.2,1)}.sync-panel.syncing .sync-dot{animation:syncBreath 1.25s ease-in-out infinite}.filter,.stat{transition:background .16s ease,border-color .16s ease,color .16s ease,transform .16s ease,opacity .16s ease}@keyframes buttonSpin{to{transform:rotate(360deg)}}@keyframes statusMorph{0%{opacity:.45;transform:scale(.9)}65%{transform:scale(1.04)}100%{opacity:1;transform:scale(1)}}@keyframes stateEdge{0%{box-shadow:0 8px 28px rgba(0,0,0,.09)}35%{box-shadow:0 0 0 1px rgba(131,199,255,.22),0 13px 34px rgba(0,0,0,.16)}100%{box-shadow:0 8px 28px rgba(0,0,0,.09)}}@keyframes completionEdge{0%{box-shadow:0 8px 28px rgba(0,0,0,.09)}38%{box-shadow:0 0 0 2px rgba(131,223,165,.18),0 14px 36px rgba(0,0,0,.16);border-color:#31543d}100%{box-shadow:0 8px 28px rgba(0,0,0,.09)}}@keyframes cardEnter{0%{opacity:0;transform:translateY(6px) scale(.995)}100%{opacity:1;transform:none}}@keyframes attentionShift{0%{transform:scale(.996);opacity:.8}100%{transform:none;opacity:1}}@keyframes attentionIcon{0%{transform:scale(.72);opacity:.35}70%{transform:scale(1.1)}100%{transform:scale(1);opacity:1}}@keyframes activityEnter{0%{opacity:0;transform:translateY(-6px)}100%{opacity:1;transform:none}}@keyframes syncBreath{0%,100%{transform:scale(1);opacity:.72}50%{transform:scale(1.25);opacity:1}}::view-transition-group(*){animation-duration:.24s;animation-timing-function:cubic-bezier(.2,.8,.2,1)}::view-transition-old(*),::view-transition-new(*){animation-duration:.18s;animation-timing-function:ease-out}@media(prefers-reduced-motion:reduce){.motion-icon,.motion-label,.progress-fill,.status,.filter,.stat{transition:none!important}.motion-button.busy .icon-busy svg,.status.status-morph,.video-card.state-changed,.video-card.completed-now,.video-card.card-enter,.attention-strip.attention-changed,.attention-icon.icon-changed,.activity-item.activity-new,.sync-panel.syncing .sync-dot{animation:none!important}}

  .sr-only{position:absolute!important;width:1px!important;height:1px!important;padding:0!important;margin:-1px!important;overflow:hidden!important;clip:rect(0,0,0,0)!important;white-space:nowrap!important;border:0!important}.state-cluster{display:flex;align-items:center;justify-content:flex-end;gap:7px;flex:0 0 auto}.queue-priority{display:flex;align-items:center;gap:4px}.queue-drag,.queue-next{width:25px;height:25px;display:grid;place-items:center;border-radius:8px;user-select:none;transition:background .16s ease,border-color .16s ease,color .16s ease,transform .16s ease}.queue-drag{color:#65717d;cursor:grab}.queue-drag:hover{background:#1a2028;color:#aaa0cf}.queue-drag:active{cursor:grabbing;transform:scale(.94)}.queue-drag svg{width:15px;height:15px}.queue-position{height:24px;min-width:28px;display:inline-flex;align-items:center;justify-content:center;padding:0 7px;border:1px solid #2d2941;border-radius:999px;background:#181625;color:#9f94c8;font-size:9px;font-weight:760;line-height:1;white-space:nowrap;font-variant-numeric:tabular-nums;transition:background .16s ease,border-color .16s ease,color .16s ease}.queue-position.is-next{border-color:#294234;background:#16231c;color:#8bdca9}.queue-next{position:relative;border:1px solid transparent;background:transparent;color:#857ba9;padding:0;cursor:pointer}.queue-next svg{width:15px;height:15px}.queue-next:hover:not(:disabled),.queue-next:focus-visible:not(:disabled){background:#211d32;border-color:#37314f;color:#d4c9ff}.queue-next:active:not(:disabled){transform:scale(.94)}.queue-next.is-next,.queue-next:disabled{display:none}.queue-next::after{content:attr(data-tooltip);position:absolute;right:0;top:calc(100% + 7px);z-index:30;pointer-events:none;white-space:nowrap;padding:6px 8px;border:1px solid #2b3440;border-radius:8px;background:#11171c;color:#c8d0d7;font-size:10px;font-weight:600;opacity:0;transform:translateY(-3px) scale(.98);transition:opacity .14s ease,transform .14s ease;box-shadow:0 8px 24px rgba(0,0,0,.28)}.queue-next:hover::after,.queue-next:focus-visible::after{opacity:1;transform:translateY(0) scale(1)}.queue-card.dragging{opacity:.58;border-color:#5b507f;box-shadow:0 0 0 1px rgba(197,183,255,.14),0 18px 38px rgba(0,0,0,.22);transform:scale(.995)}.queue-card[data-queueable="true"]{will-change:transform}.queue-card.queue-next-up{border-color:#26382f}@media(max-width:620px){.state-cluster{gap:6px}.queue-drag{display:none}.queue-position{height:23px;padding:0 6px}.queue-next{width:27px;height:27px}.queue-next::after{display:none}}@media(prefers-reduced-motion:reduce){.queue-drag,.queue-position,.queue-next{transition:none!important}}
  </style></head><body><main class="shell"><header class="page-header"><div class="brand"><div class="eyebrow">AI Memory · Ingest</div><h1>Meeting Memory</h1><p class="subtitle" id="dashboard-subtitle" data-i18n="header.subtitle" data-i18n-count="${counts.all}">${escapeHtml(copyText("header.subtitle","en",{count:counts.all}))}</p></div><div class="header-actions"><div class="sync-panel"><span class="sync-dot" aria-hidden="true"></span><div class="sync-copy"><strong id="refresh-copy" data-i18n="header.auto">${escapeHtml(copyText("header.auto"))}</strong><span id="manifest-status" data-i18n="manifest.refresh" data-i18n-time="${escapeHtml(taipeiTime(manifest.updatedAt))}">${escapeHtml(copyText("manifest.refresh","en",{time:taipeiTime(manifest.updatedAt)}))}</span></div><button class="icon-control" id="refresh-now" type="button" aria-label="${escapeHtml(copyText("header.refreshTitle"))}" title="${escapeHtml(copyText("header.refreshTitle"))}"><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M20 6v5h-5M4 18v-5h5M6.1 8.3A7 7 0 0 1 18.7 7L20 11M4 13l1.3 4A7 7 0 0 0 17.9 15.7" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg></button></div><button class="control motion-button scan-control" id="run-now" type="button"><span class="motion-icon icon-default" aria-hidden="true"><svg viewBox="0 0 20 20" fill="none"><path d="M4 5.5h8.5M4 10h12M4 14.5h8.5M14.2 4.2 16 6l-1.8 1.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg></span><span class="motion-icon icon-busy" aria-hidden="true"><svg viewBox="0 0 20 20" fill="none"><circle cx="10" cy="10" r="6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-dasharray="25 12"/></svg></span><span class="motion-icon icon-success" aria-hidden="true"><svg viewBox="0 0 20 20" fill="none"><path d="m5.5 10.2 2.8 2.8 6.2-6.3" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg></span><span class="motion-label" data-i18n="header.scan">${escapeHtml(copyText("header.scan"))}</span></button><button class="language-toggle" id="language-toggle" type="button" aria-label="${escapeHtml(copyText("header.switchLanguage"))}" title="${escapeHtml(copyText("header.switchLanguage"))}" data-tooltip="${escapeHtml(copyText("header.switchLanguage"))}"><svg class="language-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="8.5" stroke="currentColor" stroke-width="1.7"/><path d="M3.8 9h16.4M3.8 15h16.4M12 3.5c2.1 2.25 3.15 5.08 3.15 8.5S14.1 18.25 12 20.5C9.9 18.25 8.85 15.42 8.85 12S9.9 5.75 12 3.5Z" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round"/></svg></button><form method="post" action="/dashboard/logout"><button class="logout" type="submit"><span data-i18n="header.signOut">${escapeHtml(copyText("header.signOut"))}</span></button></form></div><div class="run-status" id="run-status" aria-live="polite"></div></header>
  <section class="attention-strip${attentionCount > 0 ? " warn" : ""}" id="attention-strip"><div class="attention-icon" id="attention-icon">${attentionCount > 0 ? "!" : "✓"}</div><div class="attention-copy"><strong id="attention-title">${escapeHtml(initialAttentionTitle)}</strong><span id="attention-detail">${escapeHtml(initialAttentionDetail)}</span></div></section>
  <section class="ops-strip"><div class="ops-item"><span data-i18n="ops.lastScan">${escapeHtml(copyText("ops.lastScan"))}</span><strong id="last-scan" data-scan="${escapeHtml(JSON.stringify(scan))}">${escapeHtml(taipeiTime(scan.at))}</strong></div><div class="ops-item"><span data-i18n="ops.lastCompleted">${escapeHtml(copyText("ops.lastCompleted"))}</span><strong id="last-completed">${escapeHtml(taipeiTime(lastCompletedAt))}</strong></div><div class="ops-item"><span data-i18n="ops.lastSync">${escapeHtml(copyText("ops.lastSync"))}</span><strong id="last-sync" data-i18n="ops.justNow">${escapeHtml(copyText("ops.justNow"))}</strong></div></section>
  <section class="overview"><div class="overview-head"><div><div class="eyebrow" data-i18n="overview.eyebrow">${escapeHtml(copyText("overview.eyebrow"))}</div><h2 data-i18n="overview.title">${escapeHtml(copyText("overview.title"))}</h2></div><span class="overview-total" data-i18n="overview.hint">${escapeHtml(copyText("overview.hint"))}</span></div><div class="stats"><button class="stat stat-action" data-filter-target="library"><b>${counts.library}</b><span data-i18n="stat.library">${escapeHtml(copyText("stat.library"))}</span></button><button class="stat stat-active" data-filter-target="active"><b>${counts.active}</b><span data-i18n="stat.active">${escapeHtml(copyText("stat.active"))}</span></button><button class="stat stat-failed" data-filter-target="failed"><b>${counts.failed}</b><span data-i18n="stat.failed">${escapeHtml(copyText("stat.failed"))}</span></button><button class="stat stat-ready" data-filter-target="ready"><b>${counts.ready}</b><span data-i18n="stat.ready">${escapeHtml(copyText("stat.ready"))}</span></button><button class="stat stat-private" data-filter-target="private"><b>${counts.private}</b><span data-i18n="stat.private">${escapeHtml(copyText("stat.private"))}</span></button><button class="stat" data-filter-target="all"><b>${counts.all}</b><span data-i18n="stat.all">${escapeHtml(copyText("stat.all"))}</span></button></div></section>
  <section class="toolbar"><div class="toolbar-surface"><div class="search-wrap"><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="11" cy="11" r="6.5" stroke="currentColor" stroke-width="1.8"/><path d="m16 16 4 4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg><input id="search" type="search" placeholder="${escapeHtml(copyText("search.placeholder"))}" aria-label="${escapeHtml(copyText("search.placeholder"))}" data-i18n-placeholder="search.placeholder" autocomplete="off"></div><div class="filters">${filterHtml}</div></div></section>
  <div class="flow" id="list" data-revision="${escapeHtml(view.revision)}">${sectionsHtml || `<div class="empty" data-i18n="empty.playlist">${escapeHtml(copyText("empty.playlist"))}</div>`}</div><section class="activity-panel"><div class="activity-head"><div><div class="eyebrow" data-i18n="activity.eyebrow">${escapeHtml(copyText("activity.eyebrow"))}</div><h2 data-i18n="activity.title">${escapeHtml(copyText("activity.title"))}</h2></div><span class="overview-total" data-i18n="activity.latest">${escapeHtml(copyText("activity.latest"))}</span></div><div class="activity-list" id="activity-list">${activityHtml}</div></section></main><script>
  const COPY=${clientCopy};
  const filters=[...document.querySelectorAll('.filter')],statButtons=[...document.querySelectorAll('[data-filter-target]')],search=document.getElementById('search'),runButton=document.getElementById('run-now'),refreshButton=document.getElementById('refresh-now'),refreshCopy=document.getElementById('refresh-copy'),manifestStatus=document.getElementById('manifest-status'),runStatus=document.getElementById('run-status'),flow=document.getElementById('list'),subtitle=document.getElementById('dashboard-subtitle'),attentionStrip=document.getElementById('attention-strip'),attentionIcon=document.getElementById('attention-icon'),attentionTitle=document.getElementById('attention-title'),attentionDetail=document.getElementById('attention-detail'),syncPanel=document.querySelector('.sync-panel'),lastScan=document.getElementById('last-scan'),lastCompleted=document.getElementById('last-completed'),lastSync=document.getElementById('last-sync'),activityList=document.getElementById('activity-list'),languageToggle=document.getElementById('language-toggle'),shell=document.querySelector('.shell');
  const languageKey='meeting-memory-dashboard-language-v2';let language=localStorage.getItem(languageKey)==='zh'?'zh':'en';const stateKey='meeting-memory-dashboard-view-v4';let active='work',archiveOpen=false,saved={},cards=[],sections=[],archive=null,refreshing=null,lastCounts=${JSON.stringify(counts)},latestScan=JSON.parse(lastScan.dataset.scan||'{}'),feedbackText;try{saved=JSON.parse(sessionStorage.getItem(stateKey)||'{}')||{};}catch{}
  if(typeof saved.query==='string')search.value=saved.query;if(typeof saved.active==='string'&&filters.some(x=>x.dataset.filter===saved.active))active=saved.active;if(typeof saved.archiveOpen==='boolean')archiveOpen=saved.archiveOpen;
  function t(key,values={}){let output=COPY[key]?.[language]??COPY[key]?.en??key;for(const [name,value] of Object.entries(values))output=output.split('{'+name+'}').join(String(value));return output;}
  function i18nValues(node){const values={};for(const [name,value] of Object.entries(node.dataset)){if(name.startsWith('i18n')&&name!=='i18n'&&name!=='i18nPlaceholder')values[name.slice(4,5).toLowerCase()+name.slice(5)]=value;}return values;}
  function applyElement(node){const key=node.dataset.i18n;if(key)node.textContent=t(key,i18nValues(node));const placeholderKey=node.dataset.i18nPlaceholder;if(placeholderKey){node.setAttribute('placeholder',t(placeholderKey));node.setAttribute('aria-label',t(placeholderKey));}}
  function applyLocale(root=document){root.querySelectorAll?.('[data-i18n],[data-i18n-placeholder]').forEach(applyElement);document.documentElement.lang=language==='zh'?'zh-Hant':'en';const switchLabel=t('header.switchLanguage');languageToggle.setAttribute('aria-label',switchLabel);languageToggle.setAttribute('title',switchLabel);languageToggle.dataset.tooltip=switchLabel;refreshButton.setAttribute('aria-label',t('header.refreshTitle'));refreshButton.setAttribute('title',t('header.refreshTitle'));renderAttention(false);renderLastScan();if(feedbackText&&runStatus.textContent)runStatus.textContent=feedbackText();syncArchive();updateRelativeTimes();refreshQueueControls();}
  function setLanguage(next){language=next==='zh'?'zh':'en';localStorage.setItem(languageKey,language);languageToggle.classList.add('switching');applyLocale();if(!window.matchMedia('(prefers-reduced-motion: reduce)').matches)shell.animate([{opacity:.94,transform:'translateY(1px)'},{opacity:1,transform:'none'}],{duration:190,easing:'cubic-bezier(.2,.8,.2,1)'});setTimeout(()=>languageToggle.classList.remove('switching'),320);}
  const reducedMotion=()=>window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  function assignViewTransitionNames(){cards.forEach(card=>{const id=(card.dataset.videoId||'').replace(/[^A-Za-z0-9_-]/g,'');if(id)card.style.viewTransitionName='video-'+id;});sections.forEach(section=>{const id=(section.dataset.section||'').replace(/[^A-Za-z0-9_-]/g,'');if(id)section.style.viewTransitionName='section-'+id;});}
  function withViewTransition(update){if(typeof document.startViewTransition==='function'&&!reducedMotion()){try{return document.startViewTransition(update).finished.catch(()=>{});}catch{}}update();return Promise.resolve();}
  function captureCardMotionState(){const state=new Map();cards.forEach(card=>{if(card.hidden)return;const id=card.dataset.videoId;if(!id)return;const track=card.querySelector('[data-progress-percent]');state.set(id,{rect:card.getBoundingClientRect(),status:card.dataset.statusKey||'',group:card.dataset.group||'',percent:track?Number(track.dataset.progressPercent):undefined});});return state;}
  function animateProgressNumber(node,from,to){if(!node||!Number.isFinite(from)||!Number.isFinite(to)||from===to||reducedMotion()){if(node)node.textContent=Math.round(to)+'%';return;}const started=performance.now(),duration=350;const tick=now=>{const p=Math.min(1,(now-started)/duration),eased=1-Math.pow(1-p,3);node.textContent=Math.round(from+(to-from)*eased)+'%';if(p<1)requestAnimationFrame(tick);};requestAnimationFrame(tick);}
  function animateCardChanges(previous){cards.forEach(card=>{if(card.hidden)return;const id=card.dataset.videoId;if(!id)return;const before=previous.get(id),after=card.getBoundingClientRect();if(!reducedMotion()){if(before){const dx=before.rect.left-after.left,dy=before.rect.top-after.top;if(Math.abs(dx)>1||Math.abs(dy)>1)card.animate([{transform:'translate('+dx+'px,'+dy+'px)'},{transform:'translate(0,0)'}],{duration:260,easing:'cubic-bezier(.2,.8,.2,1)'});}else{card.classList.add('card-enter');setTimeout(()=>card.classList.remove('card-enter'),280);}}if(before&&before.status!==(card.dataset.statusKey||'')){const pill=card.querySelector('[data-status-pill]');if(pill&&!reducedMotion()){pill.classList.remove('status-morph');void pill.offsetWidth;pill.classList.add('status-morph');}const completedNow=before.group!=='library'&&card.dataset.group==='library';card.classList.add(completedNow?'completed-now':'state-changed');setTimeout(()=>card.classList.remove('state-changed','completed-now'),620);}const track=card.querySelector('[data-progress-percent]');if(track){const target=Number(track.dataset.progressPercent),fill=track.querySelector('.progress-fill'),value=card.querySelector('[data-progress-value]');const from=before&&Number.isFinite(before.percent)?before.percent:target;if(fill&&Number.isFinite(from)&&Number.isFinite(target)&&from!==target){fill.style.transition='none';fill.style.width=from+'%';void fill.offsetWidth;fill.style.transition='';requestAnimationFrame(()=>{fill.style.width=target+'%';});animateProgressNumber(value,from,target);}else if(value&&Number.isFinite(target))value.textContent=Math.round(target)+'%';}});}
  function setMotionButtonState(button,state){button.classList.toggle('busy',state==='busy');button.classList.toggle('success',state==='success');}
  let queueDragging=null,queueSaveVersion=0,queueSaveChain=Promise.resolve();
  function queueBody(){return flow.querySelector('[data-section="queue"] .section-body');}
  function currentQueueCards(){const body=queueBody();return body?[...body.querySelectorAll('.queue-card[data-queueable="true"]')]:[];}
  function refreshQueueControls(){currentQueueCards().forEach((card,index)=>{const next=index===0;card.classList.toggle('queue-next-up',next);const position=card.querySelector('[data-queue-position]');if(position){position.textContent=next?t('queue.nextUp'):'#'+(index+1);position.classList.toggle('is-next',next);position.setAttribute('aria-label',t('queue.position',{position:index+1}));}const button=card.querySelector('[data-process-next]');if(button){const actionLabel=t(next?'queue.nextUp':'queue.processNext');button.disabled=next;button.classList.toggle('is-next',next);button.setAttribute('aria-label',actionLabel);button.setAttribute('title',actionLabel);button.dataset.tooltip=actionLabel;const label=button.querySelector('.motion-label');if(label){label.dataset.i18n=next?'queue.nextUp':'queue.processNext';applyElement(label);}}const handle=card.querySelector('[data-queue-drag]');if(handle){handle.setAttribute('title',t('queue.drag'));handle.setAttribute('aria-label',t('queue.drag'));}});}
  function showFeedback(text,isError=false){feedbackText=text;runStatus.classList.toggle('error',isError);runStatus.textContent=text();}
  function queueFeedback(key,values={},isError=false){showFeedback(()=>t(key,values),isError);}
  function persistQueueOrder(){
    const order=currentQueueCards().map(card=>card.dataset.videoId).filter(Boolean);
    const videoIds=order.slice(0,${MAX_QUEUE_ORDER_ITEMS}),version=++queueSaveVersion;
    queueFeedback('feedback.queueSaving');
    queueSaveChain=queueSaveChain.catch(()=>{}).then(async()=>{
      try{
        const response=await fetch('/dashboard/queue/order',{method:'POST',headers:{'content-type':'application/json','x-dashboard-action':'queue-order'},body:JSON.stringify({videoIds})});
        const data=await response.json();
        if(!response.ok)throw new Error(data.error||('HTTP '+response.status));
        if(version!==queueSaveVersion)return;
        if(order.length>videoIds.length){
          queueFeedback('feedback.queueLimited',{count:videoIds.length});
          flow.dataset.revision='';
          await refreshDashboard(false);
          return;
        }
        queueFeedback('feedback.queueSaved');
        setTimeout(()=>{if(version===queueSaveVersion&&runStatus.textContent===t('feedback.queueSaved'))runStatus.textContent='';},1500);
      }catch(error){
        if(version!==queueSaveVersion)return;
        queueFeedback('feedback.queueFailed',{error:error instanceof Error?error.message:String(error)},true);
        flow.dataset.revision='';
        await refreshDashboard(true);
      }
    });
    return queueSaveChain;
  }
  async function moveQueueToFront(card){const body=queueBody(),first=currentQueueCards()[0];if(!body||!first||first===card)return;await withViewTransition(()=>body.insertBefore(card,first));refreshQueueControls();await persistQueueOrder();}
  function refreshDynamicRefs(){
    const opened=new Set(cards.filter(card=>card.querySelector?.('.history[open]')).map(card=>card.dataset.videoId));
    cards=[...flow.querySelectorAll('.video-card')];
    sections=[...flow.querySelectorAll('.flow-section')];
    archive=flow.querySelector('[data-section="archive"]');
    assignViewTransitionNames();refreshQueueControls();
    if(opened.size)for(const card of cards){
      if(!opened.has(card.dataset.videoId))continue;
      const panel=card.querySelector('.history');
      if(panel)panel.open=true;
    }
  }
  function syncArchive(){if(!archive)return;const toggle=archive.querySelector('.section-toggle');const forced=active==='private'||Boolean((search.value||'').trim());const shouldOpen=forced||archiveOpen;archive.classList.toggle('collapsed',!shouldOpen);if(toggle){toggle.hidden=forced;toggle.setAttribute('aria-expanded',String(shouldOpen));toggle.dataset.i18n=shouldOpen?'section.collapse':'section.expand';applyElement(toggle);}}
  function toggleArchiveAnimated(){if(!archive)return;const body=archive.querySelector('.section-body');const opening=archive.classList.contains('collapsed');archiveOpen=opening;if(opening){syncArchive();if(body&&!window.matchMedia('(prefers-reduced-motion: reduce)').matches){body.classList.remove('archive-enter');void body.offsetWidth;body.classList.add('archive-enter');}}else if(body&&!window.matchMedia('(prefers-reduced-motion: reduce)').matches){const animation=body.animate([{opacity:1,transform:'translateY(0)'},{opacity:0,transform:'translateY(-4px)'}],{duration:135,easing:'ease-out'});animation.finished.then(()=>{syncArchive();saveView();}).catch(()=>syncArchive());return;}else syncArchive();saveView();}
  function apply(){
    const q=(search.value||'').trim().toLowerCase();
    const filter=active==='work'&&q?'all':active;
    cards.forEach(card=>{
      const {group,privacy}=card.dataset;
      const inProgress=group==='processing'||group==='waiting';
      const matches=filter==='work'?inProgress||group==='failed'||group==='ready':
        filter==='active'?inProgress:
        filter==='private'||filter==='unlisted'?privacy===filter:filter==='all'||group===filter;
      card.hidden=!matches||!(card.dataset.search||'').includes(q);
    });
    sections.forEach(section=>{
      const sectionCards=[...section.querySelectorAll('.video-card')];
      const visible=sectionCards.filter(card=>!card.hidden).length;
      const showEmpty=section.dataset.section==='attention'&&filter==='work'&&!q&&sectionCards.length===0;
      section.hidden=visible===0&&!showEmpty;
      section.querySelector('.section-count').textContent=String(visible);
    });
    filters.forEach(button=>{
      const selected=button.dataset.filter===filter;
      button.classList.toggle('active',selected);
      button.setAttribute('aria-pressed',String(selected));
    });
    statButtons.forEach(button=>button.classList.toggle('active',button.dataset.filterTarget===filter));
    syncArchive();
  }
  function saveView(){try{sessionStorage.setItem(stateKey,JSON.stringify({active,query:search.value||'',scrollY:window.scrollY,archiveOpen}));}catch{}}
  function chooseFilter(next,clearSearch=false){void withViewTransition(()=>{active=next||'work';if(clearSearch||active==='work')search.value='';apply();saveView();});}
  function renderAttention(animate=true){
    const wasWarn=attentionStrip.classList.contains('warn'),oldTitle=attentionTitle.textContent||'',warn=lastCounts.action>0;
    const automatic=lastCounts.active+lastCounts.failed;
    attentionStrip.classList.toggle('warn',warn);
    attentionIcon.textContent=warn?'!':'✓';
    attentionTitle.textContent=warn?t('attention.paused',{count:lastCounts.action}):t('attention.none');
    attentionDetail.textContent=warn?t('attention.detailIssues'):automatic?t('attention.detailActive',{count:automatic}):t('attention.detailClean');
    if(animate&&!reducedMotion()&&(wasWarn!==warn||oldTitle!==attentionTitle.textContent)){attentionStrip.classList.remove('attention-changed');void attentionStrip.offsetWidth;attentionStrip.classList.add('attention-changed');if(wasWarn!==warn){attentionIcon.classList.remove('icon-changed');void attentionIcon.offsetWidth;attentionIcon.classList.add('icon-changed');}}
  }
  function updateRelativeTimes(){const now=Date.now();document.querySelectorAll('.retry-time').forEach(node=>{const at=Date.parse(node.dataset.retryAt||'');if(!Number.isFinite(at))return;const minutes=Math.ceil((at-now)/60000);const verb=t(node.dataset.retryKind==='retry'?'retry.retry':'retry.resume');const absolute=formatTaipei(node.dataset.retryAt);const key=minutes>1?'retry.inMinutes':minutes===1?'retry.inOneMinute':minutes===0?'retry.soon':'retry.now';node.textContent=t(key,{verb,minutes,time:absolute});});document.querySelectorAll('[data-progress-percent]').forEach(node=>{const percent=node.dataset.progressPercent||'0';node.setAttribute('aria-label',language==='zh'?'轉錄進度 '+percent+'%':'Transcription progress '+percent+'%');});}
  function activityMarkup(items){return (items||[]).map(item=>{const key=String(item.at||'')+'|'+String(item.labelKey||'')+'|'+String(item.detail||'');return '<div class="activity-item" data-activity-key="'+escapeText(key)+'"><span class="activity-dot '+item.tone+'"></span><div><strong data-i18n="'+escapeText(item.labelKey)+'">'+escapeText(t(item.labelKey))+'</strong><span>'+escapeText(item.detail)+'</span></div><time>'+formatTaipei(item.at)+'</time></div>';}).join('')||'<div class="activity-empty" data-i18n="activity.empty">'+escapeText(t('activity.empty'))+'</div>';}
  function escapeText(value){return String(value??'').replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));}
  function formatTaipei(value){if(!value)return '—';const date=new Date(value);if(Number.isNaN(date.getTime()))return '—';return new Intl.DateTimeFormat('zh-TW',{timeZone:'Asia/Taipei',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}).format(date);}
  function scanMessage(data){
    const count=value=>Array.isArray(value)?value.length:value;
    const dispatched=count(data.dispatched),skipped=count(data.skipped),failed=count(data.failed);
    const parts=[];
    const scanError=data.error||(data.outcome==='failed'&&data.reason);
    const dispatchError=data.failed?.[0]?.error||data.dispatchError;
    if(scanError)parts.push(t('feedback.scanFailed',{error:scanError}));
    else if(dispatchError)parts.push(t('feedback.dispatchFailed',{error:dispatchError}));
    else if(failed||data.outcome==='failed'||data.outcome==='completed_with_errors')parts.push(t('feedback.scanErrors'));
    if(data.groqCooldownUntil)parts.push(t('feedback.cooldown',{time:formatTaipei(data.groqCooldownUntil)}));
    else if(data.outcome==='cooldown'&&!data.youtubeCooldownUntil)parts.push(t('activity.groqCooldown'));
    if(data.youtubeCooldownUntil)parts.push(t('feedback.youtubeCooldown',{time:formatTaipei(data.youtubeCooldownUntil)}));
    if(data.playlistPartial)parts.push(t('feedback.partial'));
    const reason=data.skipped?.[0]?.reason||(data.outcome!=='failed'?data.reason:undefined);
    const explained=(data.groqCooldownUntil&&reason?.includes(data.groqCooldownUntil))||
      (data.youtubeCooldownUntil&&reason?.includes(data.youtubeCooldownUntil));
    if(reason&&!explained)parts.push(t('feedback.skipped',{reason}));
    if(!parts.length){
      if(data.outcome==='started')parts.push(t('feedback.scanning'));
      else if(data.eligible===0)parts.push(t('feedback.noEligible'));
      else if(dispatched===0)parts.push(t('feedback.notDispatched'));
    }
    if(data.scanned!==undefined)parts.push(t(dispatched===undefined?'feedback.scanCoverage':'feedback.scanTotals',{
      scanned:data.scanned,eligible:data.eligible??'—',dispatched:dispatched??'—',skipped:skipped??'—',failed:failed??'—'
    }));
    return parts.join(' · ');
  }
  function renderLastScan(){
    lastScan.textContent=[scanMessage(latestScan),formatTaipei(latestScan.at)].filter(Boolean).join(' · ');
  }
  function animateCount(node){if(window.matchMedia('(prefers-reduced-motion: reduce)').matches)return;node.classList.remove('count-pop');void node.offsetWidth;node.classList.add('count-pop');}
  function updateStaticState(data){const oldActivity=new Map([...activityList.querySelectorAll('[data-activity-key]')].map(node=>[node.dataset.activityKey,node.getBoundingClientRect()]));lastCounts=data.counts;latestScan=data.lastScan||{};renderLastScan();lastCompleted.textContent=formatTaipei(data.lastCompletedAt);lastSync.dataset.i18n='ops.justNow';applyElement(lastSync);activityList.innerHTML=activityMarkup(data.activity);activityList.querySelectorAll('[data-activity-key]').forEach(node=>{if(reducedMotion())return;const previous=oldActivity.get(node.dataset.activityKey);if(previous){const rect=node.getBoundingClientRect(),dy=previous.top-rect.top;if(Math.abs(dy)>1)node.animate([{transform:'translateY('+dy+'px)'},{transform:'translateY(0)'}],{duration:230,easing:'cubic-bezier(.2,.8,.2,1)'});}else{node.classList.add('activity-new');setTimeout(()=>node.classList.remove('activity-new'),320);}});subtitle.dataset.i18nCount=String(data.counts.all);applyElement(subtitle);manifestStatus.dataset.i18nTime=data.manifestUpdatedAt;applyElement(manifestStatus);renderAttention(true);statButtons.forEach(button=>{const key=button.dataset.filterTarget;const value=key==='all'?data.counts.all:data.counts[key];const number=button.querySelector('b');if(number&&typeof value==='number'&&number.textContent!==String(value)){number.textContent=String(value);animateCount(number);}});}
  async function refreshDashboard(manual=false){if(queueDragging)return refreshing||Promise.resolve();if(refreshing)return refreshing;refreshButton.classList.add('spinning');syncPanel.classList.remove('offline','stale','sync-success');syncPanel.classList.add('syncing');refreshButton.disabled=true;refreshCopy.textContent=t(manual?'header.refreshing':'header.syncing');refreshing=(async()=>{try{const response=await fetch('/dashboard/data',{headers:{accept:'application/json'},cache:'no-store'});if(response.status===401){location.href='/dashboard';return;}const data=await response.json();if(!response.ok)throw new Error(data.error||('HTTP '+response.status));const previous=data.revision!==flow.dataset.revision?captureCardMotionState():null;updateStaticState(data);if(previous){flow.innerHTML=data.sectionsHtml||'<div class="empty" data-i18n="empty.playlist">'+escapeText(t('empty.playlist'))+'</div>';flow.dataset.revision=data.revision;refreshDynamicRefs();applyLocale(flow);apply();animateCardChanges(previous);flow.classList.remove('content-updated');void flow.offsetWidth;flow.classList.add('content-updated');}refreshCopy.textContent=t('header.synced');syncPanel.classList.remove('offline','stale','syncing');syncPanel.classList.add('sync-success');setTimeout(()=>syncPanel.classList.remove('sync-success'),560);setTimeout(()=>{if(!refreshing)refreshCopy.textContent=t('header.auto');},1400);}catch(error){refreshCopy.textContent=t(navigator.onLine?'header.syncUnavailable':'header.offline');syncPanel.classList.remove('syncing');syncPanel.classList.add(navigator.onLine?'stale':'offline');lastSync.dataset.i18n='ops.syncFailed';applyElement(lastSync);console.error('Dashboard refresh failed',error);}finally{refreshButton.classList.remove('spinning');syncPanel.classList.remove('syncing');refreshButton.disabled=false;refreshing=null;}})();return refreshing;}
  refreshDynamicRefs();applyLocale();apply();requestAnimationFrame(()=>{if(Number.isFinite(Number(saved.scrollY)))window.scrollTo(0,Number(saved.scrollY)||0);});
  filters.forEach(button=>button.addEventListener('click',()=>chooseFilter(button.dataset.filter)));
  statButtons.forEach(button=>button.addEventListener('click',()=>chooseFilter(button.dataset.filterTarget,true)));
  search.addEventListener('input',()=>{apply();saveView();});
  async function retryVideo(button){
    const videoId=button.dataset.retryVideo;
    if(!videoId||button.disabled)return;
    const label=button.querySelector('.motion-label');
    const retryLabel=label?.dataset.i18n||'card.retryNow';
    button.disabled=true;
    setMotionButtonState(button,'busy');
    if(label){label.dataset.i18n='card.retrying';applyElement(label);}
    let dispatched=false;
    try{
      const response=await fetch('/dashboard/retry/'+encodeURIComponent(videoId),{method:'POST',headers:{'x-dashboard-action':'retry'}});
      const data=await response.json();
      if(!response.ok)throw new Error(data.error||('HTTP '+response.status));
      if(data.failed?.length){
        showFeedback(()=>t('feedback.retryFailed',{error:data.failed[0].error}),true);
      }else if(data.skipped?.length||data.groqCooldownUntil||data.youtubeCooldownUntil){
        showFeedback(()=>t('feedback.retrySkipped',{reason:data.youtubeCooldownUntil?
          t('feedback.youtubeCooldown',{time:formatTaipei(data.youtubeCooldownUntil)}):data.groqCooldownUntil?
          t('feedback.cooldown',{time:formatTaipei(data.groqCooldownUntil)}):data.skipped[0].reason}),true);
      }else if(data.dispatched?.includes(videoId)){
        dispatched=true;
        setMotionButtonState(button,'success');
        showFeedback(()=>t('feedback.retryDispatched'));
      }else{
        showFeedback(()=>t('feedback.notDispatched'),true);
      }
      await refreshDashboard(true);
    }catch(error){
      showFeedback(()=>t('feedback.retryFailed',{error:error instanceof Error?error.message:String(error)}),true);
    }finally{
      button.disabled=dispatched;
      if(!dispatched)setMotionButtonState(button,'idle');
      if(label){label.dataset.i18n=dispatched?'feedback.retryDispatched':retryLabel;applyElement(label);}
    }
  }
  const historyClock=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Taipei',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
  function historyLabel(node,key,values={}){
    node.dataset.i18n=key;
    for(const [name,value] of Object.entries(values))node.setAttribute('data-i18n-'+name,String(value));
    applyElement(node);
    return node;
  }
  function historyEntry(item){
    const row=document.createElement('li'),time=document.createElement('time');
    time.dateTime=item.at;time.textContent=historyClock.format(new Date(item.at))+' (Taipei)';
    row.append(time,
      historyLabel(document.createElement('small'),'history.attempt',{number:item.attempt}),
      historyLabel(document.createElement('strong'),'event.'+item.kind,{part:item.part,total:item.total}));
    if(item.retryAt)row.append(historyLabel(document.createElement('span'),'history.next',{time:historyClock.format(new Date(item.retryAt))}));
    return row;
  }
  async function loadHistory(panel,older=false){
    const more=panel.querySelector('[data-history-more]'),list=panel.querySelector('ol'),status=panel.querySelector('[role=status]');
    if(more.disabled)return;
    const before=older?more.dataset.before:'';
    const id=panel.closest('article').dataset.videoId;
    if(!before){list.replaceChildren();delete more.dataset.before;}
    more.disabled=true;list.setAttribute('aria-busy','true');
    historyLabel(status,'history.loading');
    try{
      const response=await fetch('/dashboard/events/'+encodeURIComponent(id)+(before?'?before='+encodeURIComponent(before):''),{cache:'no-store'});
      if(response.status===401){location.href='/dashboard';return;}
      if(!response.ok)throw new Error('history unavailable');
      const data=await response.json(),rows=data.events.map(historyEntry);
      list.append(...rows);
      delete status.dataset.i18n;status.textContent='';
      if(!list.childElementCount)historyLabel(status,'history.empty');
      more.hidden=!data.before;
      if(data.before){more.dataset.before=String(data.before);historyLabel(more,'history.more');}
      if(older&&rows.length){rows[0].tabIndex=-1;rows[0].focus({preventScroll:true});}
    }catch{
      historyLabel(status,'history.error');
      historyLabel(more,'history.retry');more.hidden=false;
    }finally{
      more.disabled=false;list.removeAttribute('aria-busy');
    }
  }
  flow.addEventListener('toggle',event=>{
    const panel=event.target;
    if(panel.open&&panel.matches('details.history'))void loadHistory(panel);
  },true);
  flow.addEventListener('click',async event=>{
    const more=event.target.closest?.('[data-history-more]');
    if(more){await loadHistory(more.closest('.history'),true);return;}
    const processNext=event.target.closest?.('[data-process-next]');
    if(processNext){const card=processNext.closest('.queue-card');if(card&&!processNext.disabled)await moveQueueToFront(card);return;}
    const retry=event.target.closest?.('[data-retry-video]');
    if(retry){await retryVideo(retry);return;}
    const toggle=event.target.closest?.('.section-toggle');
    if(toggle&&archive?.contains(toggle))toggleArchiveAnimated();
  });
  flow.addEventListener('dragstart',event=>{const handle=event.target.closest?.('[data-queue-drag]');if(!handle)return;const card=handle.closest('.queue-card[data-queueable="true"]');if(!card)return;queueDragging=card;card.classList.add('dragging');if(event.dataTransfer){event.dataTransfer.effectAllowed='move';event.dataTransfer.setData('text/plain',card.dataset.videoId||'');}});
  flow.addEventListener('dragover',event=>{if(!queueDragging)return;const body=queueBody();if(!body||!body.contains(event.target))return;event.preventDefault();if(event.dataTransfer)event.dataTransfer.dropEffect='move';const target=event.target.closest?.('.queue-card[data-queueable="true"]');if(!target||target===queueDragging)return;const rect=target.getBoundingClientRect(),after=event.clientY>rect.top+rect.height/2,reference=after?target.nextElementSibling:target;if(reference!==queueDragging)body.insertBefore(queueDragging,reference);refreshQueueControls();});
  flow.addEventListener('drop',event=>{if(queueDragging)event.preventDefault();});
  flow.addEventListener('dragend',()=>{if(!queueDragging)return;queueDragging.classList.remove('dragging');queueDragging=null;refreshQueueControls();void persistQueueOrder();});
  window.addEventListener('pagehide',saveView);
  languageToggle.addEventListener('click',()=>setLanguage(language==='en'?'zh':'en'));refreshButton.addEventListener('click',()=>{void refreshDashboard(true);});setInterval(()=>{if(!document.hidden)void refreshDashboard(false);},60000);document.addEventListener('visibilitychange',()=>{if(!document.hidden)void refreshDashboard(false);});window.addEventListener('online',()=>{void refreshDashboard(false);});window.addEventListener('offline',()=>{refreshCopy.textContent=t('header.offline');syncPanel.classList.add('offline');});setInterval(updateRelativeTimes,30000);
  runButton.addEventListener('click',async()=>{
    runButton.disabled=true;
    setMotionButtonState(runButton,'busy');
    showFeedback(()=>t('feedback.scanning'));
    let succeeded=false;
    try{
      const response=await fetch('/dashboard/run',{method:'POST',headers:{'x-dashboard-action':'run'}});
      const data=await response.json();
      if(!response.ok)throw new Error(data.error||('HTTP '+response.status));
      showFeedback(()=>scanMessage(data),!!data.failed?.length);
      succeeded=data.eligible>0&&data.dispatched?.length>0&&!data.failed?.length&&!data.groqCooldownUntil&&!data.youtubeCooldownUntil&&!data.playlistPartial;
      setMotionButtonState(runButton,succeeded?'success':'idle');
      await refreshDashboard(false);
    }catch(error){
      showFeedback(()=>t('feedback.scanFailed',{error:error instanceof Error?error.message:String(error)}),true);
    }finally{
      if(succeeded&&!reducedMotion())setTimeout(()=>{if(!runButton.disabled)setMotionButtonState(runButton,'idle');},900);
      else setMotionButtonState(runButton,'idle');
      runButton.disabled=false;
    }
  });
  </script></body></html>`;
}

export async function handleDashboardRequest(request: Request, env: Env): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/dashboard")) return null;

  if (request.method === "POST" && url.pathname === "/dashboard/login") {
    const form = await request.formData();
    const token = String(form.get("token") || "");
    if (!env.ADMIN_TOKEN || token !== env.ADMIN_TOKEN) return htmlResponse(loginPage("Incorrect ADMIN_TOKEN."), 401);
    const session = await issueSession(env.ADMIN_TOKEN);
    return new Response(null, {
      status: 303,
      headers: {
        location: "/dashboard",
        "set-cookie": `${SESSION_COOKIE}=${encodeURIComponent(session)}; Path=/dashboard; Max-Age=${SESSION_SECONDS}; HttpOnly; Secure; SameSite=Strict`,
        "cache-control": "no-store",
      },
    });
  }

  if (request.method === "POST" && url.pathname === "/dashboard/logout") {
    return new Response(null, {
      status: 303,
      headers: {
        location: "/dashboard",
        "set-cookie": `${SESSION_COOKIE}=; Path=/dashboard; Max-Age=0; HttpOnly; Secure; SameSite=Strict`,
        "cache-control": "no-store",
      },
    });
  }

  if (request.method === "POST" && url.pathname === "/dashboard/run") {
    if (!(await dashboardAuthorized(request, env))) return jsonResponse({ error: "unauthorized" }, 401);
    if (request.headers.get("x-dashboard-action") !== "run") return jsonResponse({ error: "missing dashboard action header" }, 400);
    try {
      return jsonResponse(await runPlaylist(env, "manual"));
    } catch (error) {
      return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  }

  if (request.method === "POST" && url.pathname === "/dashboard/queue/order") {
    if (!(await dashboardAuthorized(request, env))) return jsonResponse({ error: "unauthorized" }, 401);
    if (request.headers.get("x-dashboard-action") !== "queue-order") return jsonResponse({ error: "missing dashboard action header" }, 400);
    let payload: unknown;
    try {
      payload = await request.json();
    } catch {
      return jsonResponse({ error: "invalid JSON body" }, 400);
    }
    const videoIds = payload && typeof payload === "object" && "videoIds" in payload
      ? (payload as { videoIds?: unknown }).videoIds
      : undefined;
    if (!Array.isArray(videoIds) || videoIds.length > MAX_QUEUE_ORDER_ITEMS || videoIds.some((videoId) => typeof videoId !== "string" || !/^[A-Za-z0-9_-]{6,20}$/.test(videoId))) {
      return jsonResponse({ error: "videoIds must be an array of valid video IDs" }, 400);
    }
    return jsonResponse({ videoIds: await setPlaylistQueueOrder(env, videoIds) });
  }

  if (request.method === "POST" && url.pathname.startsWith("/dashboard/retry/")) {
    if (!(await dashboardAuthorized(request, env))) return jsonResponse({ error: "unauthorized" }, 401);
    if (request.headers.get("x-dashboard-action") !== "retry") return jsonResponse({ error: "missing dashboard action header" }, 400);
    const videoId = url.pathname.slice("/dashboard/retry/".length).trim();
    if (!/^[A-Za-z0-9_-]{6,20}$/.test(videoId)) return jsonResponse({ error: "invalid video id" }, 400);
    const { manifest } = await loadManifest(env);
    const existing = manifest.videos[videoId];
    if (!existing || existing.status !== "failed") return jsonResponse({ error: "retry only applies to failed videos" }, 409);
    try {
      return jsonResponse(await runSingleVideo(env, videoId, true));
    } catch (error) {
      return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  }

  if (request.method === "GET" && url.pathname.startsWith("/dashboard/events/")) {
    if (!(await dashboardAuthorized(request, env))) return jsonResponse({ error: "unauthorized" }, 401);
    const videoId = url.pathname.slice("/dashboard/events/".length);
    const raw = url.searchParams.get("before");
    if (!/^[A-Za-z0-9_-]{6,20}$/.test(videoId) ||
        (raw !== null && (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw))))) {
      return jsonResponse({ error: "invalid video id or cursor" }, 400);
    }
    await ensureStateSchema(env);
    return jsonResponse(await listVideoEvents(env, videoId, raw === null ? undefined : Number(raw)));
  }

  if (request.method === "GET" && url.pathname === "/dashboard/data") {
    if (!(await dashboardAuthorized(request, env))) return jsonResponse({ error: "unauthorized" }, 401);
    try {
      const { rows, manifest, lastScan } = await loadDashboardState(env);
      return jsonResponse(dashboardData(env, rows, manifest, lastScan));
    } catch (error) {
      return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  }

  if (request.method !== "GET" || url.pathname !== "/dashboard") return htmlResponse("Not found", 404);
  if (!(await dashboardAuthorized(request, env))) return htmlResponse(loginPage());

  const { rows, manifest, lastScan } = await loadDashboardState(env);
  return htmlResponse(renderDashboard(env, rows, manifest, lastScan));
}
