import type { SubtleCrypto as WorkerSubtleCrypto } from "@cloudflare/workers-types";
import { chunkCount, DEFAULT_TRANSCRIPTION_CHUNK_SECONDS as CHUNK_SECONDS } from "./chunks";
import { startFinalizationWorkflow } from "./pipeline";
import { dashboardPlaylist } from "./playlist";
import {
  changedDuration, claimBlockReason, claimTimestamp, DB_NOW, ensureStateSchema, getPlaylistQueueOrder,
  GROQ_RATE_LIMIT_MARKER, hasRecordingLength, loadManifest, orderVideosByQueuePreference, prepareClaim,
  processingUntil, queueCooldowns, reviewReason, SOURCE_CHANGED, YOUTUBE_BOT_BLOCK_MARKER,
} from "./state";
import type { Env, ManifestEntry, TranscriptSegment, VideoRecord } from "./types";
import { eventAfterChange } from "./video-events";
import { encodeChunk } from "./work-store";
import { getYouTubeAccessToken, isOwnUpload, recheckPlaylistVideo } from "./youtube";

const PROFILE = "large-v3-silero-1";
// 客戶端每分鐘續約。授予、續約和最後一次驗權都用 D1 的時間。
const DEADLINE = "strftime('%Y-%m-%dT%H:%M:%fZ','now','+3 minutes')";
const LIVE_LEASE = `mac_jobs.video_id=? AND lease_hash=? AND expires_at>${DB_NOW}`;

class MacError extends Error {
  constructor(readonly status: number, code: string) { super(code); }
}

function digest(text: string) {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
}

async function fingerprint(text: string) {
  return btoa(String.fromCharCode(...new Uint8Array(await digest(text))));
}

async function authorized(request: Request, env: Env) {
  const token = env.MAC_WORKER_TOKEN;
  if (!token || !/^[!-~]{32,512}$/.test(token)) return false;
  const [provided, expected, admin] = await Promise.all([
    digest(request.headers.get("authorization") ?? ""), digest(`Bearer ${token}`), digest(`Bearer ${env.ADMIN_TOKEN}`),
  ]);
  // 專案同時載入 DOM 型別，補上 Workers 提供的定時安全比較。
  const subtle = crypto.subtle as SubtleCrypto & Pick<WorkerSubtleCrypto, "timingSafeEqual">;
  const reused = subtle.timingSafeEqual(expected, admin);
  return subtle.timingSafeEqual(provided, expected) && !reused;
}

function fields(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) {
    throw new MacError(400, "invalid_fields");
  }
}

async function readBody(request: Request, limit: number): Promise<unknown> {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new MacError(415, "json_required");
  }
  if (Number(request.headers.get("content-length")) > limit) throw new MacError(413, "too_large");
  if (!request.body) throw new MacError(400, "invalid_json");
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    let text = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(text + decoder.decode());
      limit -= value.byteLength;
      if (limit < 0) {
        await reader.cancel();
        throw new MacError(413, "too_large");
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    if (error instanceof MacError) throw error;
    throw new MacError(400, "invalid_json");
  }
}

function availability(env: Env, video: VideoRecord, entry: ManifestEntry | undefined, cooldowns: ReturnType<typeof queueCooldowns>) {
  if (entry?.status === "completed" || entry?.status === "finalizing") return { state: entry.status };
  if (entry?.status === "processing") {
    const until = processingUntil(env, entry);
    if (until > Date.now()) return {
      state: "busy", reason: entry.mac ? "mac_busy" : "groq_busy", retryAt: new Date(until).toISOString(),
    };
  }
  if (video.privacyStatus !== "unlisted") return { state: "held", reason: "visibility" };
  if (env.MAC_CHANNEL_ID && video.channelId && video.channelId !== env.MAC_CHANNEL_ID) return { state: "held", reason: "not_owner" };
  if (!hasRecordingLength(video)) return { state: "held", reason: "duration_unknown" };
  if (reviewReason(entry?.lastError) || entry?.lastError?.includes(SOURCE_CHANGED)) return { state: "held", reason: "review" };
  const done = entry?.completedChunks ?? [];
  if (entry?.mac) {
    if (changedDuration(video, entry) || entry.chunkSeconds !== CHUNK_SECONDS
      || entry.nextChunkIndex !== done.length || done.some((index, i) => index !== i)) {
      return { state: "held", reason: "source_changed" };
    }
    if (done.length === entry.totalChunks) return { state: "held", reason: "finalization_failed" };
  } else if (done.length || entry?.nextChunkIndex) {
    return { state: "held", reason: "groq_progress" };
  }
  if (!claimBlockReason(env, video, entry, cooldowns)) return { state: "held", reason: "groq_priority" };
  return { state: "ready" };
}

async function queue(env: Env) {
  const [videos, order, { manifest }] = await Promise.all([
    dashboardPlaylist(env, true), getPlaylistQueueOrder(env), loadManifest(env),
  ]);
  const cooldowns = queueCooldowns(manifest);
  const items = orderVideosByQueuePreference(videos, order).map(video => {
    const entry = manifest.videos[video.id];
    const durationSeconds = Math.ceil(video.durationSeconds ?? 0);
    const totalChunks = durationSeconds ? chunkCount(durationSeconds, CHUNK_SECONDS) : 0;
    const status = availability(env, video, entry, cooldowns);
    const finished = status.state === "completed" || status.state === "finalizing";
    return {
      id: video.id, title: video.title, durationSeconds, privacy: video.privacyStatus, ...status,
      // 片長變短或暫時讀不到時，不能讓單片無效的進度使整份佇列失效。
      nextChunk: finished ? totalChunks : Math.min(totalChunks, entry?.completedChunks?.length ?? 0), totalChunks,
    };
  });
  return { protocol: 1, items };
}

// 下載前與領件時各自從 YouTube 核對。預檢不發租約，不能拿來取代原子領件。
async function eligibleSource(env: Env, videoId: string) {
  const cached = (await dashboardPlaylist(env, true)).find(v => v.id === videoId);
  if (!cached || cached.privacyStatus !== "unlisted") throw new MacError(409, "not_unlisted");
  const { manifest } = await loadManifest(env);
  const previous = manifest.videos[videoId];
  const status = availability(env, cached, previous, queueCooldowns(manifest));
  if (status.state !== "ready") throw new MacError(409, status.reason === "not_owner" ? "not_owner" : "lease_lost");

  const token = await getYouTubeAccessToken(env);
  const video = await recheckPlaylistVideo(env, token, videoId);
  if (!video || video.privacyStatus !== "unlisted") throw new MacError(409, "not_unlisted");
  if ((cached.channelId && video.channelId !== cached.channelId) || !(await isOwnUpload(env, token, video))) {
    throw new MacError(409, "not_owner");
  }
  if (!video.durationSeconds || video.durationSeconds !== cached.durationSeconds) throw new MacError(409, "lease_lost");
  return { video, seconds: video.durationSeconds, previous };
}

async function claim(env: Env, videoId: string, { source, profile, durationSeconds }: Record<string, unknown>) {
  if (typeof source !== "string" || !/^[a-f0-9]{64}$/.test(source) || profile !== PROFILE
    || typeof durationSeconds !== "number" || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new MacError(400, "invalid_claim");
  }
  const { video, seconds, previous } = await eligibleSource(env, videoId);
  if (Math.abs(seconds - durationSeconds) > 1) throw new MacError(409, "source_changed");

  const totalChunks = chunkCount(seconds, CHUNK_SECONDS);
  if (totalChunks !== chunkCount(durationSeconds, CHUNK_SECONDS)) throw new MacError(409, "source_changed");
  const nextChunk = previous?.completedChunks?.length ?? 0;
  const lease = crypto.randomUUID();
  const now = claimTimestamp(previous);
  const hold = (marker: string) => previous?.status === "waiting" && previous.lastError?.includes(marker)
    ? previous.retryAfterAt ?? null : null;
  const [result] = await env.QUEUE_DB.batch([
    prepareClaim(env, videoId, {
      status: "processing", title: video.title, youtubeUrl: `https://youtu.be/${videoId}`,
      attempts: (previous?.attempts ?? 0) + 1, startedAt: now, transcriptionModel: `mac:${profile}`,
      summaryModel: env.SUMMARY_ENABLED === "true" ? env.SUMMARY_MODEL : undefined,
      durationSeconds: Math.ceil(seconds), chunkSeconds: CHUNK_SECONDS, totalChunks, nextChunkIndex: nextChunk,
    }, previous, { source, profile }),
    env.QUEUE_DB.prepare(
      `INSERT INTO mac_jobs (video_id,source,profile,lease_hash,expires_at,groq_until,youtube_until)
       SELECT ?,?,?,?,${DEADLINE},?,? WHERE changes()=1
       ON CONFLICT(video_id) DO UPDATE SET lease_hash=excluded.lease_hash,expires_at=excluded.expires_at`,
    ).bind(videoId, source, profile, await fingerprint(lease), hold(GROQ_RATE_LIMIT_MARKER), hold(YOUTUBE_BOT_BLOCK_MARKER)),
    eventAfterChange(env, videoId, "claimed", now),
  ]);
  if (Number(result.meta.changes) !== 1) throw new MacError(409, "claim_conflict");
  return { lease, nextChunk, totalChunks };
}

async function changeLease(env: Env, videoId: string, leaseHash: string, release: boolean) {
  const [result] = await env.QUEUE_DB.batch([
    env.QUEUE_DB.prepare(
      `UPDATE mac_jobs SET expires_at=${release ? DB_NOW : DEADLINE} WHERE ${LIVE_LEASE}
         AND EXISTS (SELECT 1 FROM videos WHERE video_id=mac_jobs.video_id AND status='processing')`,
    ).bind(videoId, leaseHash),
    ...(release ? [env.QUEUE_DB.prepare(
      `UPDATE videos SET status='waiting',updated_at=${DB_NOW} WHERE video_id=? AND changes()=1`,
    ).bind(videoId)] : []),
  ]);
  if (Number(result.meta.changes) !== 1) throw new MacError(410, "lease_expired");
  return { ok: true };
}

function validateSegments(input: unknown): TranscriptSegment[] {
  if (!Array.isArray(input)) throw new MacError(400, "invalid_segments");
  if (input.length > 4096) throw new MacError(413, "too_large");
  let previous = 0, chars = 0;
  return input.map((segment: unknown) => {
    fields(segment, ["start", "end", "text"]);
    const { start, end, text } = segment;
    if (typeof start !== "number" || typeof end !== "number" || !Number.isFinite(start) || !Number.isFinite(end)
      || start < previous || end <= start || typeof text !== "string" || !text.trim() || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(text)) {
      throw new MacError(400, "invalid_segment");
    }
    chars += text.length;
    if (text.length > 4096 || chars > 64 * 1024) throw new MacError(413, "too_large");
    previous = end;
    return { start, end, text };
  });
}

async function chunk(env: Env, videoId: string, leaseHash: string, { index, segments: input }: Record<string, unknown>) {
  if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) throw new MacError(400, "invalid_index");
  const segments = validateSegments(input);
  const offsetSeconds = index * CHUNK_SECONDS;
  const { payload, payloadBytes } = encodeChunk({
    version: 1, videoId, chunkIndex: index, offsetSeconds, transcript: { segments, text: segments.map(s => s.text).join(" ") },
  });
  const receipt = await fingerprint(payload);
  const progress = async () => {
    const row = await env.QUEUE_DB.prepare(
      `SELECT status AS state,next_chunk_index AS nextChunk,total_chunks AS total,duration_seconds AS duration,
        json_extract(receipts,?) AS receipt FROM videos JOIN mac_jobs USING (video_id) WHERE ${LIVE_LEASE}`,
    ).bind(`$[${index}]`, videoId, leaseHash).first<{
      state: ManifestEntry["status"]; nextChunk: number; total: number; duration: number; receipt: string | null;
    }>();
    if (!row) throw new MacError(410, "lease_expired");
    if (row.state === "waiting" || row.state === "failed") throw new MacError(409, "inactive");
    if (row.receipt && row.receipt !== receipt) throw new MacError(409, "chunk_conflict");
    return row;
  };
  const owner = await progress();
  if (owner.receipt) return { state: owner.state, nextChunk: owner.nextChunk };
  if (owner.state !== "processing" || index !== owner.nextChunk || index >= owner.total) throw new MacError(409, "out_of_order");
  const last = index + 1 === owner.total;
  if ((segments.at(-1)?.end ?? 0) > (last ? owner.duration - offsetSeconds + 1 : CHUNK_SECONDS)) {
    throw new MacError(400, "invalid_time");
  }

  // 同一筆交易寫入內容、收據、進度與收尾所有權。清除逐字稿後，仍可核對遺失回應的重送。
  const workflowId = last ? `finalize-${videoId}-${crypto.randomUUID()}` : null;
  const now = new Date().toISOString();
  const [result] = await env.QUEUE_DB.batch([
    env.QUEUE_DB.prepare(
      `INSERT INTO transcript_chunks (video_id,chunk_index,payload_json,payload_bytes,completed_at)
       SELECT videos.video_id,?,?,?,? FROM videos JOIN mac_jobs USING (video_id)
       WHERE ${LIVE_LEASE} AND status='processing' AND next_chunk_index=? AND json_array_length(receipts)=?
       ON CONFLICT(video_id,chunk_index) DO NOTHING`,
    ).bind(index, payload, payloadBytes, now, videoId, leaseHash, index, index),
    env.QUEUE_DB.prepare(
      "UPDATE mac_jobs SET receipts=json_insert(receipts,'$[#]',?) WHERE video_id=? AND changes()=1",
    ).bind(receipt, videoId),
    env.QUEUE_DB.prepare(
      `UPDATE videos SET next_chunk_index=?,updated_at=?,status=?,finalization_id=? WHERE video_id=? AND changes()=1`,
    ).bind(index + 1, now, last ? "finalizing" : "processing", workflowId, videoId),
    eventAfterChange(env, videoId, "chunk", now, { part: index + 1 }),
    ...(last ? [eventAfterChange(env, videoId, "finalizing", now)] : []),
  ]);
  if (Number(result.meta.changes) !== 1) {
    const current = await progress();
    if (!current.receipt) throw new MacError(409, "chunk_conflict");
    return { state: current.state, nextChunk: current.nextChunk };
  }
  if (workflowId) await startFinalizationWorkflow(env, videoId, workflowId);
  return { state: last ? "finalizing" : "processing", nextChunk: index + 1 };
}

async function route(request: Request, env: Env, path: string) {
  if (!(await authorized(request, env))) throw new MacError(401, "unauthorized");
  if (path === "/mac/v1/queue" && request.method === "GET") return queue(env);
  const action = /^\/mac\/v1\/(preflight|claim|renew|release|chunk)$/.exec(path)?.[1];
  if (!action || request.method !== "POST") throw new MacError(404, "not_found");
  const body = await readBody(request, action === "chunk" ? 512 * 1024 : 4096);
  fields(body, action === "preflight" ? ["videoId"] : action === "claim" ? ["videoId", "durationSeconds", "source", "profile"]
    : action === "chunk" ? ["videoId", "lease", "index", "segments"] : ["videoId", "lease"]);
  const { videoId, lease } = body;
  if (typeof videoId !== "string" || !/^[A-Za-z0-9_-]{11}$/.test(videoId)) throw new MacError(400, "invalid_id");
  if (action === "preflight") {
    const { seconds } = await eligibleSource(env, videoId);
    return { ok: true, videoId, privacy: "unlisted", durationSeconds: Math.ceil(seconds) };
  }
  if (action === "claim") return claim(env, videoId, body);
  if (typeof lease !== "string" || !lease || lease.length > 128) throw new MacError(400, "invalid_lease");
  await ensureStateSchema(env);
  const leaseHash = await fingerprint(lease);
  return action === "chunk" ? chunk(env, videoId, leaseHash, body) : changeLease(env, videoId, leaseHash, action === "release");
}

export async function handleMacRequest(request: Request, env: Env, path: string): Promise<Response> {
  const headers = { "cache-control": "no-store" };
  try {
    return Response.json(await route(request, env, path), { headers });
  } catch (error) {
    if (error instanceof MacError) return Response.json({ error: error.message }, { status: error.status, headers });
    console.error(JSON.stringify({ message: "Mac worker request failed" }));
    return Response.json({ error: "service_error" }, { status: 503, headers });
  }
}
