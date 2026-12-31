// @ts-expect-error Node 22 測試專用，模擬 Workers 的 SubtleCrypto 擴充。
import { timingSafeEqual } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildDashboardRow } from "../src/dashboard";
import worker, { FinalizeMeetingWorkflow } from "../src/index";
import { runPlaylist } from "../src/pipeline";
import {
  claimVideo, deferVideo, ensureStateSchema, expireProcessingClaims, getManifestEntry, loadManifest,
  queueCooldowns, setPlaylistQueueOrder,
} from "../src/state";
import type { Env, VideoRecord } from "../src/types";
import { base64ToUtf8 } from "../src/util";
import { listVideoEvents } from "../src/video-events";
import { getStoredChunk, putStoredChunk } from "../src/work-store";
import { db, QUEUE_DB } from "./queue-db";

vi.mock("cloudflare:workers", () => ({ WorkflowEntrypoint: class {} }));

const token = "m".repeat(32), admin = "a".repeat(32);
const create = vi.fn(), summarize = vi.fn(async () => ({ response: '{"summary":"摘要內容"}' }));
const env = {
  QUEUE_DB, FINALIZE_WORKFLOW: { create }, AI: { run: summarize }, SUMMARY_ENABLED: "true", SUMMARY_MODEL: "summary",
  YOUTUBE_PLAYLIST_ID: "inbox", GROQ_TRANSCRIPTION_MODEL: "groq-model", TRANSCRIPT_ROOT: "meetings",
  ADMIN_TOKEN: admin, MAC_WORKER_TOKEN: token, MAC_CHANNEL_ID: "own",
} as unknown as Env;
const videoId = "unlisted001";
const original: VideoRecord = {
  id: videoId, title: "合成測試", privacyStatus: "unlisted", durationSeconds: 1690, channelId: "own",
  publishedAt: "2026-01-01", description: "private description",
};
const claim = { videoId, durationSeconds: 1690, source: "b".repeat(64), profile: "large-v3-silero-1" };
const line = { start: 1.5, end: 2.1, text: "測試逐字稿" };
let videos: VideoRecord[], published: string[];
const upstream = vi.fn(async (url: string, init?: RequestInit) => {
  const { hostname, pathname, searchParams } = new URL(url);
  if (hostname === "oauth2.googleapis.com") return Response.json({ access_token: "private OAuth" });
  if (pathname.endsWith("/playlistItems") && searchParams.get("playlistId") === "inbox") {
    const id = searchParams.get("videoId");
    return Response.json({ items: videos.filter(v => !id || v.id === id).map(v => ({ contentDetails: { videoId: v.id } })) });
  }
  if (pathname.endsWith("/videos")) {
    const ids = searchParams.get("id")!.split(",");
    return Response.json({ items: videos.filter(v => ids.includes(v.id)).map(v => ({
      id: v.id, snippet: { title: v.title, channelId: v.channelId, description: v.description, publishedAt: v.publishedAt },
      status: { privacyStatus: v.privacyStatus }, contentDetails: { duration: `PT${v.durationSeconds}S` },
    })) });
  }
  if (pathname.endsWith("/channels") && searchParams.get("mine") === "true") return Response.json({ items: [{ id: "own" }] });
  if (hostname === "api.github.com" && pathname.includes("/contents/")) {
    if (!init?.method) return new Response(null, { status: 404 });
    if (init.method === "PUT") {
      published.push(base64ToUtf8(JSON.parse(String(init.body)).content));
      return Response.json({ content: { sha: "new" } });
    }
  }
  throw new Error("unexpected upstream");
});

beforeEach(async () => {
  await ensureStateSchema(env);
  db.exec("DELETE FROM videos; DELETE FROM runtime_meta; DELETE FROM video_events");
  // 預設模擬 Groq 額度已用完，讓不公開影片可由 Mac 領取。
  db.exec(`INSERT INTO videos (video_id,title,youtube_url,status,updated_at,last_error,retry_after_at)
    VALUES ('cooldown001','','','waiting','','[groq-retry-after=900s]',strftime('%Y-%m-%dT%H:%M:%fZ','now','+900 seconds'))`);
  videos = [{ ...original }];
  published = [];
  vi.clearAllMocks();
  vi.stubGlobal("fetch", upstream);
  vi.stubGlobal("crypto", {
    randomUUID: crypto.randomUUID.bind(crypto),
    subtle: { digest: crypto.subtle.digest.bind(crypto.subtle), timingSafeEqual },
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function send(action: string, body?: unknown, config = env, bearer = token, mime = "application/json") {
  return worker.fetch(new Request(`https://worker.invalid/mac/v1/${action}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${bearer}`, "content-type": mime },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }), config, { waitUntil: vi.fn() });
}

async function api<T = unknown>(action: string, body?: unknown, status = 200, config = env): Promise<T> {
  const response = await send(action, body, config);
  const data = await response.json<T>();
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.status, JSON.stringify(data)).toBe(status);
  if (status >= 400) expect(data).toEqual({ error: expect.stringMatching(/^[a-z_]+$/) });
  return data;
}

const queue = async () => (await api<{ protocol: number; items: { state: string; id: string }[] }>("queue")).items;
const acquire = async () => (await api<{ lease: string }>("claim", claim)).lease;
const expire = () => db.exec("UPDATE mac_jobs SET expires_at='2000-01-01T00:00:00.000Z'");

describe("Mac 專用領件", () => {
  it("停用、短權杖、管理員權杖或誤用同一權杖都不開放，且不洩漏上游例外", async () => {
    for (const key of [undefined, "x".repeat(31), admin]) {
      const res = await send("queue", undefined, { ...env, MAC_WORKER_TOKEN: key }, key ?? admin);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "unauthorized" });
    }
    for (const path of ["queue", "preflight", "claim", "chunk", "renew", "release", "other"]) {
      expect((await send(path, undefined, env, admin)).status).toBe(401);
    }
    expect(upstream).not.toHaveBeenCalled();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    upstream.mockRejectedValueOnce(new Error("private upstream detail"));
    expect(await api("queue", undefined, 503)).toEqual({ error: "service_error" });
    expect(JSON.stringify(log.mock.calls)).not.toContain("private");
  });

  it("只在無快照時同步，沿用優先序，已完成及公開影片不可領", async () => {
    videos.push({ ...original, id: "public00001", privacyStatus: "public" }, { ...original, id: "history0001" });
    db.exec("INSERT INTO videos (video_id,title,youtube_url,status,updated_at,path) VALUES ('history0001','','','completed','','private path')");
    await setPlaylistQueueOrder(env, ["history0001"]);
    const snapshot = await api("queue");
    expect(snapshot).toEqual({ protocol: 1, items: [
      expect.objectContaining({ id: "history0001", state: "completed", nextChunk: 2 }),
      { id: videoId, title: original.title, durationSeconds: 1690, privacy: "unlisted", state: "ready", nextChunk: 0, totalChunks: 2 },
      expect.objectContaining({ id: "public00001", state: "held", reason: "visibility" }),
    ] });
    expect(JSON.stringify(snapshot)).not.toMatch(/private (OAuth|path|description)|channelId|lease/);
    upstream.mockClear();
    expect(await api("queue")).toEqual(snapshot);
    for (const id of ["history0001", "public00001", "absent00001"]) await api("claim", { ...claim, videoId: id }, 409);
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each(["private", "public", "unknown", ""])("不可下載 %s 的影片，包含快照過期時", async privacyStatus => {
    videos.push({ ...original, id: "other000001", privacyStatus });
    expect((await queue())[1]).toMatchObject({ state: "held", reason: "visibility" });
    videos[0].privacyStatus = privacyStatus;
    for (const id of [videoId, "other000001"]) {
      expect(await api("preflight", { videoId: id }, 409)).toEqual({ error: "not_unlisted" });
      expect(await api("claim", { ...claim, videoId: id }, 409)).toEqual({ error: "not_unlisted" });
      expect(await getManifestEntry(env, id)).toBeUndefined();
    }
    db.exec("DELETE FROM videos WHERE video_id='cooldown001'");
    expect((await runPlaylist(env)).claimed).toBe(0);
    for (const video of videos) expect((await claimVideo(env, video, true)).claimed).toBe(false);
  });

  it("下載預檢不授權領件，領件時重查影片且拒絕同時派發", async () => {
    await api("preflight", { videoId, extra: true }, 400);
    expect(await api("preflight", { videoId })).toEqual({ ok: true, videoId, privacy: "unlisted", durationSeconds: 1690 });
    expect(await getManifestEntry(env, videoId)).toBeUndefined();
    videos[0].privacyStatus = "public";
    expect(await api("claim", claim, 409)).toEqual({ error: "not_unlisted" });
    videos[0] = { ...original, channelId: "other" };
    expect(await api("preflight", { videoId }, 409)).toEqual({ error: "not_owner" });
    videos = [];
    expect(await api("preflight", { videoId }, 409)).toEqual({ error: "not_unlisted" });
    videos = [{ ...original }];
    await acquire();
    expect(await api("preflight", { videoId }, 409)).toEqual({ error: "lease_lost" });
  });

  it("暫停後改為私人即阻止續領，保留進度，回復不公開後才能續跑", async () => {
    const lease = await acquire();
    await api("chunk", { videoId, lease, index: 0, segments: [line] });
    await api("release", { videoId, lease });
    videos[0].privacyStatus = "private";
    expect(await api("preflight", { videoId }, 409)).toEqual({ error: "not_unlisted" });
    expect(await api("claim", claim, 409)).toEqual({ error: "not_unlisted" });
    expect(buildDashboardRow(videos[0], (await loadManifest(env)).manifest).actionKey).toBe("action.visibility");
    videos[0].privacyStatus = "unlisted";
    expect(await api("claim", claim)).toMatchObject({ nextChunk: 1 });
  });

  it("重驗清單、長度、權限和上傳者，沒有設定頻道時查 mine=true", async () => {
    await queue();
    for (const change of [{ durationSeconds: 1691 }, { privacyStatus: "private" }, { channelId: "foreign" }, null]) {
      videos = change ? [{ ...original, ...change }] : [];
      await api("claim", claim, 409);
    }
    for (const field of [{ profile: "other" }, { source: "A".repeat(64) }, { source: "0".repeat(63) }, { extra: "data" }]) {
      await api("claim", { ...claim, ...field }, 400);
    }
    videos = [{ ...original }];
    await api("claim", { ...claim, durationSeconds: 1692 }, 409);
    expect(await getManifestEntry(env, videoId)).toBeUndefined();
    await api("claim", claim, 200, { ...env, MAC_CHANNEL_ID: undefined });
    expect(upstream.mock.calls.some(([url]) => url.includes("mine=true"))).toBe(true);
  });

  it("本人頻道以外的影片即使能讀也不能領", async () => {
    videos[0].channelId = "other";
    for (const config of [env, { ...env, MAC_CHANNEL_ID: undefined }]) {
      expect(await api("claim", claim, 409, config)).toEqual({ error: "not_owner" });
    }
    expect(await getManifestEntry(env, videoId)).toBeUndefined();
  });

  it("Groq 優先，但額度等待允許 Mac 接走尚無進度的影片，不解除全域冷卻", async () => {
    db.exec("DELETE FROM videos WHERE video_id='cooldown001'");
    const video = videos[0];
    const other = { ...video, id: "unlisted002" };
    videos.push(other);
    expect((await queue())[0]).toMatchObject({ state: "held", reason: "groq_priority" });
    await api("claim", claim, 409);
    const owner = (await claimVideo(env, video)).entry!;
    expect((await queue())[0]).toMatchObject({ state: "busy", reason: "groq_busy" });
    await api("claim", claim, 409);
    const until = await deferVideo(env, video, 900, "[groq-retry-after=900s] private diagnostic", owner.startedAt!);
    expect((await queue()).map(v => v.state)).toEqual(["ready", "ready"]);
    const lease = await acquire();
    expect(queueCooldowns((await loadManifest(env)).manifest).groqCooldownUntil).toBe(until);
    expect((await claimVideo(env, other)).claimed).toBe(false);
    await api("chunk", { videoId, lease, index: 0, segments: [line] });
    await api("release", { videoId, lease });
    db.exec("UPDATE mac_jobs SET groq_until=NULL");
    expect((await claimVideo(env, video, true)).claimed).toBe(false);
    expect((await queue())[0].state).toBe("ready");
    expect(await api("claim", claim)).toMatchObject({ nextChunk: 1 });
  });

  it("Groq 已交過的區段永不混接", async () => {
    db.exec("DELETE FROM videos WHERE video_id='cooldown001'");
    const owner = (await claimVideo(env, videos[0])).entry!;
    await putStoredChunk(env, {
      version: 1, videoId, chunkIndex: 0, offsetSeconds: 0, transcript: { text: "groq", segments: [] },
    }, owner.startedAt!);
    await deferVideo(env, videos[0], 300, "[groq-retry-after=300s]", owner.startedAt!);
    expect((await queue())[0]).toMatchObject({ state: "held", reason: "groq_progress" });
    await api("claim", claim, 409);
    expect((await getStoredChunk(env, videoId, 0))?.transcript.text).toBe("groq");
  });

  it("Mac 還未交段時只有放手後才讓 Groq 接手，舊租約及模型不沿用", async () => {
    const lease = await acquire();
    const unlisted = { ...original, privacyStatus: "unlisted" };
    db.exec("DELETE FROM videos WHERE video_id='cooldown001'");
    expect((await claimVideo(env, unlisted, true)).claimed).toBe(false);
    await api("release", { videoId, lease });
    expect((await claimVideo(env, unlisted)).entry).toMatchObject({ transcriptionModel: "groq-model", nextChunkIndex: 0 });
    await api("chunk", { videoId, lease, index: 0, segments: [] }, 410);
    expect((await getManifestEntry(env, videoId))?.mac).toBeUndefined();
  });
});

describe("Mac 租約、交段及收尾", () => {
  it("競爭只發一張租約，續約、放手、過期及重領均檢查所有權和來源", async () => {
    const responses = await Promise.all([send("claim", claim), send("claim", claim)]);
    expect(responses.map(r => r.status).sort()).toEqual([200, 409]);
    const { lease } = await responses.find(r => r.ok)!.json<{ lease: string }>();
    const body = { videoId, lease, index: 0, segments: [line] };
    expect((await queue())[0]).toMatchObject({ state: "busy", retryAt: expect.stringMatching(/Z$/) });
    db.exec("UPDATE videos SET started_at='2000-01-01'; UPDATE mac_jobs SET expires_at=strftime('%Y-%m-%dT%H:%M:%fZ','now','+30 seconds')");
    expect(await api("renew", { videoId, lease })).toEqual({ ok: true });
    await expireProcessingClaims(env);
    const current = await getManifestEntry(env, videoId);
    expect(Date.parse(current!.mac!.expiresAt) - Date.now()).toBeGreaterThan(120_000);
    await api("renew", { videoId, lease: "wrong" }, 410);
    expect(await api("chunk", body)).toEqual({ state: "processing", nextChunk: 1 });
    expect(JSON.stringify(await queue())).not.toContain(line.text);
    expect(JSON.stringify(await loadManifest(env))).not.toContain(lease);
    expect(await api("release", { videoId, lease })).toEqual({ ok: true });
    expect(buildDashboardRow(original, (await loadManifest(env)).manifest).actionKey).toBe("action.macResume");
    await api("chunk", body, 410);
    await api("claim", { ...claim, source: "c".repeat(64) }, 409);
    const next = await api<{ lease: string }>("claim", claim);
    expect(next).toMatchObject({ nextChunk: 1, totalChunks: 2, lease: expect.not.stringMatching(lease) });
    await api("chunk", body, 410);
    expire();
    for (const action of ["renew", "release"]) await api(action, { videoId, lease: next.lease }, 410);
    await api("chunk", { ...body, index: 1, lease: next.lease }, 410);
    await expireProcessingClaims(env);
    expect(await api("claim", claim)).toMatchObject({ nextChunk: 1 });
  });

  it("驗證內容、大小與時間順序，空陣列只代表客戶端核對的靜音", async () => {
    const lease = await acquire();
    const base = { videoId, lease, index: 0 };
    expect((await send("chunk", base, env, token, "audio/wav")).status).toBe(415);
    await api("chunk", "{", 400);
    await api("chunk", " ".repeat(512 * 1024 + 1), 413);
    for (const segments of [
      [null], [line, line], [{ ...line, audio: "unexpected" }], [{ ...line, start: -1 }],
      [{ ...line, end: line.start }], [{ ...line, end: 1680.001 }], [{ ...line, start: "0" }],
      [{ ...line, text: "" }], [{ ...line, text: "a\nb" }], [{ ...line, text: {} }],
    ]) await api("chunk", { ...base, segments }, 400);
    await api("chunk", { ...base, segments: [{ ...line, text: "x".repeat(4097) }] }, 413);
    await api("chunk", { ...base, index: 1, segments: [] }, 409);
    expect(await getStoredChunk(env, videoId, 0)).toBeNull();
    await api("chunk", { ...base, segments: [] });
    await api("chunk", { ...base, index: 1, segments: [{ ...line, end: 11.001 }] }, 400);
    expect(await api("chunk", { ...base, index: 1, segments: [{ ...line, end: 11 }] })).toEqual({ state: "finalizing", nextChunk: 2 });
  });

  it("即使驗證後才過期也不能提交，交易中途失敗不留下半段或收據", async () => {
    const lease = await acquire();
    const body = { videoId, lease, index: 0, segments: [line] };
    const batch = QUEUE_DB.batch;
    vi.spyOn(QUEUE_DB, "batch").mockImplementationOnce(statements => { expire(); return batch(statements); });
    await api("chunk", body, 410);
    body.lease = await acquire();
    db.exec("CREATE TEMP TRIGGER reject_chunk BEFORE INSERT ON video_events BEGIN SELECT RAISE(ABORT, 'fail'); END");
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await api("chunk", body, 503);
      expect(await getStoredChunk(env, videoId, 0)).toBeNull();
      expect((await queue())[0]).toMatchObject({ nextChunk: 0 });
    } finally {
      db.exec("DROP TRIGGER reject_chunk");
    }
    await api("chunk", { ...body, segments: [] });
  });

  it("併發重送只存一份；不公開片走原摘要與發布，清除暫存後仍核對重送", async () => {
    const lease = await acquire();
    const first = { videoId, lease, index: 0, segments: [line] };
    const last = { ...first, index: 1, segments: [{ ...line, text: "第二段" }] };
    for (const body of [first, last]) {
      const copies = await Promise.all([api("chunk", body), api("chunk", body)]);
      expect(copies[0]).toEqual(copies[1]);
      await api("chunk", { ...body, segments: [] }, 409);
    }
    expect(create).toHaveBeenCalledOnce();
    const { id, params } = create.mock.calls[0][0];
    expect(params).toEqual({ videoId, workflowId: id });
    const workflow = Object.create(FinalizeMeetingWorkflow.prototype, { env: { value: env } });
    await workflow.run({ payload: params }, { do: (_name: string, _opts: unknown, step: () => unknown) => step() });
    expect(summarize).toHaveBeenCalled();
    expect(published).toHaveLength(1);
    for (const text of ["摘要內容", "privacy_at_ingest: \"unlisted\"", "transcription_model: \"mac:large-v3-silero-1\"",
      "[00:00:01] 測試逐字稿", "[00:28:01] 第二段"]) expect(published[0]).toContain(text);
    expect(await getStoredChunk(env, videoId, 1)).toBeNull();
    expect(await api("chunk", last)).toEqual({ state: "completed", nextChunk: 2 });
    await api("chunk", { ...last, segments: [line] }, 409);
    await api("claim", claim, 409);
    expect((await listVideoEvents(env, videoId)).events.filter(e => e.kind === "chunk")).toHaveLength(2);
    expect(create).toHaveBeenCalledOnce();
    expire();
    await expireProcessingClaims(env);
    expect((await getManifestEntry(env, videoId))?.mac).toBeUndefined();
    await api("chunk", last, 410);
    await api("claim", claim, 409);
  });

  it("建立 Workflow 失敗後由排程重試不公開片收尾，不重新領或轉錄", async () => {
    const lease = await acquire();
    await api("chunk", { videoId, lease, index: 0, segments: [line] });
    create.mockRejectedValueOnce(new Error("fixture"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    await api("chunk", { videoId, lease, index: 1, segments: [] }, 503);
    expect((await queue())[0]).toMatchObject({ state: "held", reason: "finalization_failed" });
    expect((await runPlaylist(env)).claimed).toBe(0);
    db.exec("UPDATE videos SET failed_at='2000-01-01'");
    expect((await runPlaylist(env)).dispatched).toEqual([videoId]);
    expect(create).toHaveBeenCalledTimes(2);
    expect(await getManifestEntry(env, videoId)).toMatchObject({ status: "finalizing", attempts: 1 });
  });
});
