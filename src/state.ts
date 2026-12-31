import type { ClaimResult, Env, Manifest, ManifestEntry, VideoRecord } from "./types";
import { DEFAULT_TRANSCRIPTION_CHUNK_SECONDS, chunkCount, nextPendingChunk, normalizedCompletedChunks } from "./chunks";
import { errorMessage, parsePositiveInt, truncate } from "./util";
import { eventAfterChange, type VideoEventKind } from "./video-events";

export const YOUTUBE_BOT_BLOCK_MARKER = "[youtube_bot_blocked]";
export const GROQ_RATE_LIMIT_MARKER = "[groq-retry-after=";
export const SOURCE_CHANGED = "[source_changed]";
export const PUBLICATION_CONFLICT = "[publication_conflict]";
export const DB_NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

export function reviewReason(error?: string): "publicationConflict" | "splitMismatch" | "durationMismatch" | undefined {
  if (error?.includes(PUBLICATION_CONFLICT)) return "publicationConflict";
  if (error?.startsWith("resolver failed: Chunk count mismatch:")) return "splitMismatch";
  if (error?.startsWith("resolver failed: Audio duration mismatch:")) return "durationMismatch";
}

function failureEvent(error: string, finalizing = false): VideoEventKind {
  if (error.includes(SOURCE_CHANGED)) return "sourceChanged";
  const review = reviewReason(error);
  if (review) return review;
  if (finalizing) return "finalizationFailed";
  if (error.startsWith("GitHub resolver dispatch failed")) return "dispatchFailed";
  if (error.includes("yt-dlp") || error.includes("WireGuard")) return "downloadFailed";
  if (error.startsWith("Groq ")) return "transcriptionFailed";
  return "resolverFailed";
}

function failureRetryAt(env: Env, at: string, error: string): string | undefined {
  if (error.includes(SOURCE_CHANGED) || reviewReason(error)) return;
  return new Date(Date.parse(at) + parsePositiveInt(env.RETRY_FAILED_AFTER_MINUTES, 30) * 60_000).toISOString();
}

export function changedDuration(video: VideoRecord, entry: ManifestEntry): boolean {
  return Boolean(entry.durationSeconds && (!video.durationSeconds || Math.ceil(video.durationSeconds) !== entry.durationSeconds));
}

export function hasRecordingLength(video: VideoRecord): boolean {
  return Number.isFinite(video.durationSeconds) && (video.durationSeconds ?? 0) > 0;
}

export async function expireProcessingClaims(env: Env): Promise<void> {
  await ensureStateSchema(env);
  const now = Date.now();
  const cutoff = new Date(now - parsePositiveInt(env.PROCESSING_LEASE_MINUTES, 90) * 60_000).toISOString();
  const at = new Date(now).toISOString();
  const expired = `status='processing' AND COALESCE(
    (SELECT expires_at<=${DB_NOW} FROM mac_jobs WHERE video_id=videos.video_id),
    started_at IS NULL OR started_at<=?
  )`;
  await env.QUEUE_DB.batch([
    env.QUEUE_DB.prepare(
      `INSERT INTO video_events (video_id,attempt,kind,occurred_at)
       SELECT video_id,attempts,'expired',? FROM videos WHERE ${expired}`,
    ).bind(at, cutoff),
    env.QUEUE_DB.prepare(
      `UPDATE videos SET status='failed', last_error='[lease_expired] Processing lease expired', failed_at=?, updated_at=?
       WHERE ${expired}`,
    ).bind(at, at, cutoff),
    // 保留尚能重送的收據和上游冷卻期限，之後清掉成品的暫存指紋。
    env.QUEUE_DB.prepare(
      `DELETE FROM mac_jobs WHERE expires_at<=${DB_NOW} AND COALESCE(groq_until,'')<=${DB_NOW}
       AND COALESCE(youtube_until,'')<=${DB_NOW}
       AND EXISTS (SELECT 1 FROM videos WHERE video_id=mac_jobs.video_id AND status='completed')`,
    ),
  ]);
}

const STATE_SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS videos (
    video_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    youtube_url TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('processing','waiting','finalizing','completed','failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    started_at TEXT,
    completed_at TEXT,
    failed_at TEXT,
    retry_after_at TEXT,
    path TEXT,
    last_error TEXT,
    transcription_model TEXT,
    summary_model TEXT,
    duration_seconds INTEGER,
    chunk_seconds INTEGER,
    total_chunks INTEGER,
    next_chunk_index INTEGER NOT NULL DEFAULT 0,
    finalization_id TEXT,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS transcript_chunks (
    video_id TEXT NOT NULL,
    chunk_index INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    payload_bytes INTEGER NOT NULL,
    completed_at TEXT NOT NULL,
    PRIMARY KEY (video_id, chunk_index),
    FOREIGN KEY (video_id) REFERENCES videos(video_id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS mac_jobs (
    video_id TEXT PRIMARY KEY REFERENCES videos(video_id) ON DELETE CASCADE,
    source TEXT NOT NULL,
    profile TEXT NOT NULL,
    lease_hash TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    receipts TEXT NOT NULL DEFAULT '[]',
    groq_until TEXT,
    youtube_until TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS summary_inputs (
    video_id TEXT NOT NULL,
    part_index INTEGER NOT NULL,
    input_text TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (video_id, part_index),
    FOREIGN KEY (video_id) REFERENCES videos(video_id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS summary_outputs (
    video_id TEXT NOT NULL,
    part_index INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    completed_at TEXT NOT NULL,
    PRIMARY KEY (video_id, part_index),
    FOREIGN KEY (video_id) REFERENCES videos(video_id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS runtime_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS video_events (
    event_id INTEGER PRIMARY KEY,
    video_id TEXT NOT NULL,
    attempt INTEGER NOT NULL,
    kind TEXT NOT NULL,
    occurred_at TEXT NOT NULL,
    part INTEGER,
    total INTEGER,
    retry_after_at TEXT
  )`,
  "CREATE INDEX IF NOT EXISTS idx_video_events_history ON video_events(video_id, event_id)",
  "CREATE INDEX IF NOT EXISTS idx_videos_status_updated ON videos(status, updated_at)",
  "CREATE INDEX IF NOT EXISTS idx_videos_retry_after ON videos(status, retry_after_at)",
  "CREATE INDEX IF NOT EXISTS idx_transcript_chunks_video ON transcript_chunks(video_id, chunk_index)",
  "CREATE INDEX IF NOT EXISTS idx_summary_inputs_video ON summary_inputs(video_id, part_index)",
  "CREATE INDEX IF NOT EXISTS idx_summary_outputs_video ON summary_outputs(video_id, part_index)",
] as const;


let schemaReady: Promise<void> | undefined;

export async function ensureStateSchema(env: Env): Promise<void> {
  if (!schemaReady) {
    schemaReady = env.QUEUE_DB.batch(
      STATE_SCHEMA_STATEMENTS.map((statement) => env.QUEUE_DB.prepare(statement)),
    ).then(() => undefined)
      .catch((error) => {
        schemaReady = undefined;
        throw error;
      });
  }
  await schemaReady;
}


type VideoRow = {
  video_id: string;
  title: string;
  youtube_url: string;
  status: ManifestEntry["status"];
  attempts: number;
  started_at: string | null;
  completed_at: string | null;
  failed_at: string | null;
  retry_after_at: string | null;
  path: string | null;
  last_error: string | null;
  transcription_model: string | null;
  summary_model: string | null;
  duration_seconds: number | null;
  chunk_seconds: number | null;
  total_chunks: number | null;
  next_chunk_index: number | null;
  finalization_id: string | null;
  expires_at?: string;
  groq_until?: string;
  youtube_until?: string;
  summary_inputs?: number;
  summary_outputs?: number;
  updated_at: string;
};

type ChunkRow = { video_id: string; chunk_index: number; completed_at: string };

// 租約、來源指紋與逐段收據不得出現在一般狀態查詢。
const manifestColumns = "videos.*, mac_jobs.expires_at, mac_jobs.groq_until, mac_jobs.youtube_until";
const manifestTables = "videos LEFT JOIN mac_jobs USING (video_id)";

function rowToEntry(row: VideoRow, completedChunks: number[] = []): ManifestEntry {
  return {
    status: row.status,
    title: row.title,
    youtubeUrl: row.youtube_url,
    attempts: row.attempts,
    startedAt: row.started_at || undefined,
    completedAt: row.completed_at || undefined,
    failedAt: row.failed_at || undefined,
    retryAfterAt: row.retry_after_at || undefined,
    path: row.path || undefined,
    lastError: row.last_error || undefined,
    transcriptionModel: row.transcription_model || undefined,
    summaryModel: row.summary_model || undefined,
    durationSeconds: row.duration_seconds ?? undefined,
    chunkSeconds: row.chunk_seconds ?? undefined,
    totalChunks: row.total_chunks ?? undefined,
    nextChunkIndex: row.next_chunk_index ?? undefined,
    completedChunks,
    finalizationId: row.finalization_id || undefined,
    ...(row.expires_at ? { mac: {
      expiresAt: row.expires_at, groqUntil: row.groq_until || undefined, youtubeUntil: row.youtube_until || undefined,
    } } : {}),
    ...(row.summary_inputs ? { summaryParts: row.summary_inputs, savedSummaries: row.summary_outputs ?? 0 } : {}),
    updatedAt: row.updated_at,
  };
}

async function chunkIndexes(env: Env, videoId: string): Promise<number[]> {
  await ensureStateSchema(env);
  const result = await env.QUEUE_DB.prepare(
    "SELECT chunk_index FROM transcript_chunks WHERE video_id = ? ORDER BY chunk_index",
  ).bind(videoId).all<{ chunk_index: number }>();
  return result.results.map((row) => row.chunk_index);
}

export async function getManifestEntry(env: Env, videoId: string): Promise<ManifestEntry | undefined> {
  await ensureStateSchema(env);
  const row = await env.QUEUE_DB.prepare(`SELECT ${manifestColumns} FROM ${manifestTables} WHERE video_id = ?`)
    .bind(videoId)
    .first<VideoRow>();
  if (!row) return undefined;
  const [completedChunks, runMeta] = await Promise.all([
    chunkIndexes(env, videoId),
    env.QUEUE_DB.prepare("SELECT value FROM runtime_meta WHERE key = ?")
      .bind(resolverRunKey(videoId))
      .first<{ value: string }>(),
  ]);
  const entry = rowToEntry(row, completedChunks);
  return { ...entry, ...resolverRunFields(entry, runMeta?.value) };
}

export async function setRuntimeMeta(env: Env, key: string, value: string): Promise<void> {
  await ensureStateSchema(env);
  const nowIso = new Date().toISOString();
  await env.QUEUE_DB.prepare(
    `INSERT INTO runtime_meta (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
  ).bind(key, value, nowIso).run();
}

export async function getRuntimeMeta(env: Env, key: string): Promise<{ value: string; updatedAt: string } | undefined> {
  await ensureStateSchema(env);
  const row = await env.QUEUE_DB.prepare(
    "SELECT value, updated_at FROM runtime_meta WHERE key = ?",
  ).bind(key).first<{ value: string; updated_at: string }>();
  return row ? { value: row.value, updatedAt: row.updated_at } : undefined;
}

const RESOLVER_RUN_PREFIX = "resolver_run:";
const RESOLVER_RUN_VERSION = 1;

type ResolverRunMetaRow = { key: string; value: string };
type StoredResolverRunMetadata = {
  version: typeof RESOLVER_RUN_VERSION;
  claimStartedAt: string;
  runId: string;
  runUrl: string;
  registeredAt: string;
};

function resolverRunKey(videoId: string): string {
  return `${RESOLVER_RUN_PREFIX}${videoId}`;
}

function resolverRunFields(entry: ManifestEntry, rawValue?: string): Pick<ManifestEntry, "resolverRunId" | "resolverRunUrl"> {
  if (!entry.startedAt || !rawValue) return {};
  try {
    const stored = JSON.parse(rawValue) as StoredResolverRunMetadata;
    if (
      stored.version !== RESOLVER_RUN_VERSION ||
      stored.claimStartedAt !== entry.startedAt ||
      !/^[1-9][0-9]{5,20}$/.test(stored.runId) ||
      !/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/actions\/runs\/[1-9][0-9]{5,20}$/.test(stored.runUrl)
    ) {
      return {};
    }
    return { resolverRunId: stored.runId, resolverRunUrl: stored.runUrl };
  } catch {
    return {};
  }
}

export async function setResolverRunMetadata(
  env: Env,
  videoId: string,
  claimStartedAt: string,
  runId: string,
  runUrl: string,
): Promise<void> {
  await ensureStateSchema(env);
  const nowIso = new Date().toISOString();
  const value = JSON.stringify({
    version: RESOLVER_RUN_VERSION,
    claimStartedAt,
    runId,
    runUrl,
    registeredAt: nowIso,
  } satisfies StoredResolverRunMetadata);
  const [insert] = await env.QUEUE_DB.batch([
    env.QUEUE_DB.prepare(
      `INSERT INTO runtime_meta (key, value, updated_at)
       SELECT ?, ?, ? FROM videos WHERE video_id=? AND started_at=? AND status='processing'
       ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at
       WHERE CASE WHEN json_valid(runtime_meta.value)
         THEN json_extract(runtime_meta.value,'$.claimStartedAt') IS NOT ?
           OR json_extract(runtime_meta.value,'$.runId') IS NOT ?
         ELSE 1 END`,
    ).bind(resolverRunKey(videoId), value, nowIso, videoId, claimStartedAt, claimStartedAt, runId),
    env.QUEUE_DB.prepare(
      "UPDATE videos SET updated_at=? WHERE video_id=? AND started_at=? AND status='processing' AND changes()=1",
    ).bind(nowIso, videoId, claimStartedAt),
    eventAfterChange(env, videoId, "resolver", nowIso),
  ]);
  if (Number(insert.meta.changes) === 1) return;
  const current = await getManifestEntry(env, videoId);
  if (current?.status !== "processing" || current.startedAt !== claimStartedAt || current.resolverRunId !== runId) {
    throw new Error("resolver registration superseded");
  }
}

const PLAYLIST_QUEUE_ORDER_KEY = "playlist_queue_order";
const VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{6,20}$/;
export const MAX_QUEUE_ORDER_ITEMS = 500;

export function normalizePlaylistQueueOrder(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of value) {
    if (typeof raw !== "string" || !VIDEO_ID_PATTERN.test(raw) || seen.has(raw)) continue;
    seen.add(raw);
    normalized.push(raw);
    if (normalized.length >= MAX_QUEUE_ORDER_ITEMS) break;
  }
  return normalized;
}

export async function getPlaylistQueueOrder(env: Env): Promise<string[]> {
  const meta = await getRuntimeMeta(env, PLAYLIST_QUEUE_ORDER_KEY);
  if (!meta) return [];
  try {
    const parsed = JSON.parse(meta.value) as unknown;
    if (Array.isArray(parsed)) return normalizePlaylistQueueOrder(parsed);
    if (parsed && typeof parsed === "object" && "videoIds" in parsed) {
      return normalizePlaylistQueueOrder((parsed as { videoIds?: unknown }).videoIds);
    }
  } catch {
    // Ignore corrupt legacy/runtime metadata and fall back to playlist order.
  }
  return [];
}

export async function setPlaylistQueueOrder(env: Env, videoIds: string[]): Promise<string[]> {
  const normalized = normalizePlaylistQueueOrder(videoIds);
  await setRuntimeMeta(
    env,
    PLAYLIST_QUEUE_ORDER_KEY,
    JSON.stringify({ version: 1, videoIds: normalized }),
  );
  return normalized;
}

export function orderVideosByQueuePreference(videos: VideoRecord[], queueOrder: string[]): VideoRecord[] {
  const rank = new Map(normalizePlaylistQueueOrder(queueOrder).map((videoId, index) => [videoId, index]));
  return videos
    .map((video, index) => ({ video, index, rank: rank.get(video.id) }))
    .sort((a, b) => {
      if (a.rank !== undefined && b.rank !== undefined) return a.rank - b.rank;
      if (a.rank !== undefined) return -1;
      if (b.rank !== undefined) return 1;
      return Date.parse(a.video.playlistAddedAt || a.video.publishedAt)
        - Date.parse(b.video.playlistAddedAt || b.video.publishedAt) || a.index - b.index;
    })
    .map(({ video }) => video);
}

export async function loadManifest(env: Env): Promise<{ manifest: Manifest }> {
  await ensureStateSchema(env);
  const [videoResult, chunkResult, resolverRunResult] = await Promise.all([
    env.QUEUE_DB.prepare(
      `SELECT ${manifestColumns},
         CASE WHEN status='finalizing' THEN (SELECT COUNT(*) FROM summary_inputs WHERE video_id=videos.video_id) END AS summary_inputs,
         CASE WHEN status='finalizing' THEN (SELECT COUNT(*) FROM summary_outputs WHERE video_id=videos.video_id) END AS summary_outputs
       FROM ${manifestTables} ORDER BY updated_at DESC`,
    ).all<VideoRow>(),
    env.QUEUE_DB.prepare("SELECT video_id, chunk_index, completed_at FROM transcript_chunks ORDER BY video_id, chunk_index")
      .all<ChunkRow>(),
    env.QUEUE_DB.prepare("SELECT key, value FROM runtime_meta WHERE key LIKE 'resolver_run:%'")
      .all<ResolverRunMetaRow>(),
  ]);
  const byVideo = new Map<string, number[]>();
  for (const chunk of chunkResult.results) {
    const list = byVideo.get(chunk.video_id) || [];
    list.push(chunk.chunk_index);
    byVideo.set(chunk.video_id, list);
  }

  const resolverRuns = new Map<string, string>();
  for (const meta of resolverRunResult.results) {
    if (!meta.key.startsWith(RESOLVER_RUN_PREFIX)) continue;
    resolverRuns.set(meta.key.slice(RESOLVER_RUN_PREFIX.length), meta.value);
  }

  const videos: Record<string, ManifestEntry> = {};
  let updatedAt = new Date(0).toISOString();
  for (const row of videoResult.results) {
    const entry = rowToEntry(row, byVideo.get(row.video_id) || []);
    videos[row.video_id] = { ...entry, ...resolverRunFields(entry, resolverRuns.get(row.video_id)) };
    if (Date.parse(row.updated_at) > Date.parse(updatedAt)) updatedAt = row.updated_at;
  }
  return { manifest: { version: 1, updatedAt, videos } };
}

function cooldownUntil(manifest: Manifest, marker: string, provider: "youtubeUntil" | "groqUntil", now: number) {
  let latestRetryAt = now;
  for (const entry of Object.values(manifest.videos)) {
    // Mac 接走觸發限流的那支影片時，其他影片仍要遵守原冷卻時間。
    const until = entry.mac?.[provider] ??
      (entry.status === "waiting" && entry.lastError?.includes(marker) ? entry.retryAfterAt : undefined);
    if (until && Date.parse(until) > latestRetryAt) latestRetryAt = Date.parse(until);
  }
  return latestRetryAt > now ? new Date(latestRetryAt).toISOString() : undefined;
}

export function youtubeResolverCooldownUntil(manifest: Manifest, now = Date.now()): string | undefined {
  return cooldownUntil(manifest, YOUTUBE_BOT_BLOCK_MARKER, "youtubeUntil", now);
}

export function groqTranscriptionCooldownUntil(manifest: Manifest, now = Date.now()): string | undefined {
  return cooldownUntil(manifest, GROQ_RATE_LIMIT_MARKER, "groqUntil", now);
}

// started_at 也是舊票證的所有權識別值；即時重試不得重用相同毫秒。
export function claimTimestamp(existing?: ManifestEntry, now = Date.now()): string {
  return new Date(Math.max(now, (Date.parse(existing?.startedAt || "") || 0) + 1)).toISOString();
}

// 兩個來源都在同一列搶所有權。另驗資料庫當下的租約和段數，防止讀取後又續約或交段。
export function prepareClaim(
  env: Env, videoId: string, entry: ManifestEntry, existing?: ManifestEntry, mac?: { source: string; profile: string },
): D1PreparedStatement {
  const values = [
    entry.title, entry.youtubeUrl, entry.attempts, entry.startedAt, entry.transcriptionModel, entry.summaryModel ?? null,
    entry.durationSeconds, entry.chunkSeconds, entry.totalChunks, entry.nextChunkIndex, entry.startedAt, videoId,
  ];
  if (!existing) return env.QUEUE_DB.prepare(
    `INSERT OR IGNORE INTO videos (
      title,youtube_url,status,attempts,started_at,transcription_model,summary_model,
      duration_seconds,chunk_seconds,total_chunks,next_chunk_index,updated_at,video_id
    ) VALUES (?,?,'processing',?,?,?,?,?,?,?,?,?,?)`,
  ).bind(...values);

  const guard = mac
    ? `AND (SELECT COUNT(*) FROM transcript_chunks WHERE video_id=videos.video_id)=?
       AND COALESCE((SELECT expires_at<=${DB_NOW} AND source=? AND profile=? AND json_array_length(receipts)=?
         FROM mac_jobs WHERE video_id=videos.video_id),?=0)`
    : `AND NOT EXISTS (SELECT 1 FROM mac_jobs WHERE video_id=videos.video_id
         AND (expires_at>${DB_NOW} OR receipts<>'[]'))`;
  return env.QUEUE_DB.prepare(
    `UPDATE videos SET title=?, youtube_url=?, status='processing', attempts=?, started_at=?,
       completed_at=NULL, failed_at=NULL, retry_after_at=NULL, last_error=NULL,
       transcription_model=?, summary_model=?, duration_seconds=?, chunk_seconds=?, total_chunks=?,
       next_chunk_index=?, finalization_id=NULL, updated_at=?
     WHERE video_id=? AND updated_at=? AND status=? AND attempts=? ${guard}`,
  ).bind(...values, existing.updatedAt || "", existing.status, existing.attempts,
    ...(mac ? [entry.nextChunkIndex, mac.source, mac.profile, entry.nextChunkIndex, entry.nextChunkIndex] : []));
}

export function queueCooldowns(manifest: Manifest, now = Date.now()) {
  return {
    youtubeCooldownUntil: youtubeResolverCooldownUntil(manifest, now),
    groqCooldownUntil: groqTranscriptionCooldownUntil(manifest, now),
  };
}

export function processingUntil(env: Env, entry: ManifestEntry): number {
  if (entry.mac) return Date.parse(entry.mac.expiresAt);
  return Date.parse(entry.startedAt || "") + parsePositiveInt(env.PROCESSING_LEASE_MINUTES, 90) * 60_000;
}

// 掃描和領件共用相同規則。只重試失敗的工作，不修改失敗時間或提前解除上游限流。
export function claimBlockReason(
  env: Env,
  video: VideoRecord,
  existing: ManifestEntry | undefined,
  cooldowns: ReturnType<typeof queueCooldowns>,
  retryFailed = false,
  now = Date.now(),
): string | undefined {
  if (video.privacyStatus !== "unlisted") return `video privacy is ${video.privacyStatus}; only unlisted is processed`;
  if (existing?.status === "completed") return "already completed";
  if (existing?.status === "finalizing") return "finalization workflow is active";
  if (existing?.mac && existing.completedChunks?.length) return "saved transcript belongs to Mac";
  const retryMs = parsePositiveInt(env.RETRY_FAILED_AFTER_MINUTES, 30) * 60_000;
  if (existing?.status === "processing" && processingUntil(env, existing) > now) {
    return "processing lease is still active";
  }
  if (existing?.status === "waiting" && existing.retryAfterAt && now < Date.parse(existing.retryAfterAt)) {
    return `waiting for retry window at ${existing.retryAfterAt}`;
  }
  if (existing?.lastError?.includes(SOURCE_CHANGED)) return "recording changed; review saved work before retrying";
  if (!retryFailed && reviewReason(existing?.lastError)) return "automatic retries paused for review";
  if (!hasRecordingLength(video)) return "waiting for YouTube recording duration";
  if (!retryFailed && existing?.status === "failed" && existing.failedAt && !existing.lastError?.startsWith("[lease_expired]") && now - Date.parse(existing.failedAt) < retryMs) {
    return "failure retry cooldown is still active";
  }
  if (existing?.completedChunks?.length) {
    if (changedDuration(video, existing)) return "saved transcript chunks no longer match the video duration";
    const size = parsePositiveInt(env.TRANSCRIPTION_CHUNK_SECONDS, DEFAULT_TRANSCRIPTION_CHUNK_SECONDS);
    if (existing.chunkSeconds !== size) return "saved transcript chunks use a different segment length; reset inactive runtime before retrying";
    const total = chunkCount(video.durationSeconds || existing.durationSeconds, size);
    if ((existing.totalChunks && existing.totalChunks !== total) || existing.completedChunks.some(i => i >= total)) {
      return "saved transcript chunks no longer match the video duration";
    }
    // 已有完整逐字稿，只需收尾；不需要再派下載或向 Groq 要額度。
    if (normalizedCompletedChunks(total, existing.completedChunks).length === total) return;
  }
  if (cooldowns.youtubeCooldownUntil) return `YouTube resolver cooldown is active until ${cooldowns.youtubeCooldownUntil}`;
  if (cooldowns.groqCooldownUntil) return `Groq transcription cooldown is active until ${cooldowns.groqCooldownUntil}`;
}

export async function claimVideo(env: Env, video: VideoRecord, retryFailed = false): Promise<ClaimResult> {
  const { manifest } = await loadManifest(env);
  const now = Date.now();
  const existing = manifest.videos[video.id];
  const cooldowns = queueCooldowns(manifest, now);
  const reason = claimBlockReason(env, video, existing, cooldowns, retryFailed, now);
  if (reason) return { claimed: false, reason, ...(
    reason.startsWith("Groq transcription cooldown") || reason.startsWith("YouTube resolver cooldown") ? cooldowns : {}
  ) };
  const nowIso = claimTimestamp(existing, now);
  const chunkSeconds = parsePositiveInt(env.TRANSCRIPTION_CHUNK_SECONDS, DEFAULT_TRANSCRIPTION_CHUNK_SECONDS);
  const durationSeconds = Math.ceil(video.durationSeconds!);
  const totalChunks = chunkCount(durationSeconds, chunkSeconds);
  const completedChunks = normalizedCompletedChunks(totalChunks, existing?.completedChunks);
  const nextChunkIndex = nextPendingChunk(totalChunks, completedChunks);
  const attempts = (existing?.attempts || 0) + 1;

  const nextEntry: ManifestEntry = {
    ...(existing || {}),
    status: "processing",
    title: video.title,
    youtubeUrl: `https://youtu.be/${video.id}`,
    attempts,
    startedAt: nowIso,
    failedAt: undefined,
    retryAfterAt: undefined,
    lastError: undefined,
    mac: undefined,
    transcriptionModel: (!existing?.mac && existing?.transcriptionModel) || env.GROQ_TRANSCRIPTION_MODEL || "whisper-large-v3",
    summaryModel: env.SUMMARY_ENABLED === "true" ? env.SUMMARY_MODEL : undefined,
    durationSeconds,
    chunkSeconds,
    totalChunks,
    nextChunkIndex,
    completedChunks,
    finalizationId: undefined,
    resolverRunId: undefined,
    resolverRunUrl: undefined,
    updatedAt: nowIso,
  };

  const [result] = await env.QUEUE_DB.batch([
    prepareClaim(env, video.id, nextEntry, existing),
    eventAfterChange(env, video.id, "claimed", nowIso),
    ...(existing?.mac ? [env.QUEUE_DB.prepare("DELETE FROM mac_jobs WHERE video_id=? AND changes()=1").bind(video.id)] : []),
  ]);

  if (Number(result.meta.changes || 0) !== 1) return { claimed: false, reason: "claim lost to another worker" };
  return { claimed: true, attempts, entry: nextEntry };
}

export async function recordChunkCompleted(
  env: Env,
  videoId: string,
  chunkIndex: number,
  startedAt: string,
): Promise<ManifestEntry> {
  const existing = await getManifestEntry(env, videoId);
  if (existing?.status !== "processing" || existing.mac || existing.startedAt !== startedAt) throw new Error("resolver claim superseded");
  const totalChunks = existing.totalChunks || 1;
  if (chunkIndex < 0 || chunkIndex >= totalChunks) throw new Error(`invalid chunk index ${chunkIndex}/${totalChunks}`);

  const nowIso = new Date().toISOString();
  const completedChunks = normalizedCompletedChunks(totalChunks, existing.completedChunks);
  if (!completedChunks.includes(chunkIndex)) throw new Error("transcript chunk was not stored");
  const nextChunkIndex = nextPendingChunk(totalChunks, completedChunks);
  const result = await env.QUEUE_DB.prepare(
    `UPDATE videos SET next_chunk_index=?, updated_at=?
     WHERE video_id=? AND status='processing' AND started_at=? AND next_chunk_index<=?`,
  ).bind(nextChunkIndex, nowIso, videoId, startedAt, nextChunkIndex).run();
  if (Number(result.meta.changes) !== 1) throw new Error("resolver progress superseded");

  return { ...existing, completedChunks, nextChunkIndex, updatedAt: nowIso };
}

export async function deferVideo(env: Env, video: Pick<VideoRecord, "id" | "title">, retryAfterSeconds: number, error: unknown, startedAt: string): Promise<string> {
  await ensureStateSchema(env);
  const nowIso = new Date().toISOString();
  const retryAt = new Date(Date.now() + Math.max(1, Math.ceil(retryAfterSeconds)) * 1000).toISOString();
  const message = truncate(errorMessage(error), 1200);
  const update = env.QUEUE_DB.prepare(
    `UPDATE videos SET status='waiting', retry_after_at=?, last_error=?, failed_at=NULL,
       title=?, youtube_url=?, updated_at=? WHERE video_id=? AND status='processing' AND started_at=?`,
  ).bind(
    retryAt,
    message,
    video.title,
    `https://youtu.be/${video.id}`,
    nowIso,
    video.id,
    startedAt,
  );
  const kind = message.includes(YOUTUBE_BOT_BLOCK_MARKER) ? "youtubeWait" : "groqWait";
  const [result] = await env.QUEUE_DB.batch([update, eventAfterChange(env, video.id, kind, nowIso, { retryAt })]);
  if (Number(result.meta.changes) !== 1) throw new Error("resolver claim superseded");
  return retryAt;
}

export async function markFinalizing(env: Env, videoId: string, workflowId: string, owner: ManifestEntry): Promise<void> {
  if (owner.status === "completed") throw new Error("meeting already completed");
  const nowIso = new Date().toISOString();
  const update = env.QUEUE_DB.prepare(
    `UPDATE videos SET status='finalizing', finalization_id=?, failed_at=NULL,
       retry_after_at=NULL, last_error=NULL, updated_at=?
     WHERE video_id=? AND status=? AND started_at IS ? AND finalization_id IS ? AND attempts=?
       AND total_chunks > 0 AND total_chunks = (
         SELECT COUNT(*) FROM transcript_chunks
         WHERE video_id=videos.video_id AND chunk_index >= 0 AND chunk_index < videos.total_chunks
       )`,
  ).bind(workflowId, nowIso, videoId, owner.status, owner.startedAt || null, owner.finalizationId || null, owner.attempts);
  const [result] = await env.QUEUE_DB.batch([update, eventAfterChange(env, videoId, "finalizing", nowIso)]);
  if (Number(result.meta.changes) !== 1) throw new Error("finalization claim superseded or incomplete transcript");
}

export async function completeVideo(
  env: Env,
  video: VideoRecord,
  path: string,
  workflowId: string,
): Promise<void> {
  await ensureStateSchema(env);
  const nowIso = new Date().toISOString();
  const update = env.QUEUE_DB.prepare(
    `UPDATE videos SET status='completed', path=?, completed_at=?, failed_at=NULL,
       retry_after_at=NULL, last_error=NULL,
       title=?, youtube_url=?, transcription_model=COALESCE(transcription_model, ?), summary_model=?, updated_at=?
     WHERE video_id=? AND status='finalizing' AND finalization_id=? AND (path IS NULL OR path=?)`,
  ).bind(
    path, nowIso, video.title, `https://youtu.be/${video.id}`,
    env.GROQ_TRANSCRIPTION_MODEL, env.SUMMARY_ENABLED === "true" ? env.SUMMARY_MODEL : null,
    nowIso, video.id, workflowId, path,
  );
  const [result] = await env.QUEUE_DB.batch([update, eventAfterChange(env, video.id, "completed", nowIso)]);
  if (Number(result.meta.changes) !== 1) {
    const current = await getManifestEntry(env, video.id);
    if (current?.status === "completed" && current.path === path && current.finalizationId === workflowId) return;
    throw new Error(`finalization ${workflowId} no longer owns ${video.id}`);
  }
}

export async function failVideo(env: Env, video: Pick<VideoRecord, "id" | "title">, error: unknown, startedAt: string | undefined): Promise<boolean> {
  if (!startedAt) throw new Error("missing resolver claim");
  await ensureStateSchema(env);
  const nowIso = new Date().toISOString();
  const message = truncate(errorMessage(error), 1200);
  const update = env.QUEUE_DB.prepare(
    `UPDATE videos SET status='failed', failed_at=?, retry_after_at=NULL,
       last_error=?, finalization_id=NULL, title=?, youtube_url=?, updated_at=?
     WHERE video_id=? AND status='processing' AND started_at=?`,
  ).bind(nowIso, message, video.title, `https://youtu.be/${video.id}`, nowIso, video.id, startedAt);
  const retryAt = failureRetryAt(env, nowIso, message);
  const [result] = await env.QUEUE_DB.batch([
    update, eventAfterChange(env, video.id, failureEvent(message), nowIso, { retryAt }),
  ]);
  return Number(result.meta.changes) === 1;
}

export async function failVideoById(
  env: Env,
  videoId: string,
  error: unknown,
  workflowId: string,
): Promise<void> {
  await ensureStateSchema(env);
  const nowIso = new Date().toISOString();
  const message = truncate(errorMessage(error), 1200);
  const update = env.QUEUE_DB.prepare(
    `UPDATE videos SET status='failed', failed_at=?, retry_after_at=NULL,
       last_error=?, finalization_id=NULL, updated_at=?
     WHERE video_id=? AND status='finalizing' AND finalization_id=?`,
  ).bind(nowIso, message, nowIso, videoId, workflowId);
  const retryAt = failureRetryAt(env, nowIso, message);
  await env.QUEUE_DB.batch([
    update, eventAfterChange(env, videoId, failureEvent(message, true), nowIso, { retryAt }),
  ]);
}

export async function resetVideo(env: Env, videoId: string, expected: ManifestEntry): Promise<boolean> {
  // 由外鍵連帶清除該次暫存。若檢查狀態後又被領件，不動新工作的任何資料。
  const inactive = "video_id=? AND status IN ('failed','waiting') AND updated_at=? AND attempts=?";
  const values = [videoId, expected.updatedAt || "", expected.attempts];
  const [, result] = await env.QUEUE_DB.batch([
    env.QUEUE_DB.prepare(
      `INSERT INTO video_events (video_id,attempt,kind,occurred_at)
       SELECT video_id,attempts,'reset',? FROM videos WHERE ${inactive}`,
    ).bind(new Date().toISOString(), ...values),
    env.QUEUE_DB.prepare(`DELETE FROM videos WHERE ${inactive}`).bind(...values),
    env.QUEUE_DB.prepare(
      "DELETE FROM runtime_meta WHERE key IN (?,?) AND NOT EXISTS (SELECT 1 FROM videos WHERE video_id=?)",
    ).bind(`summary_config:${videoId}`, resolverRunKey(videoId), videoId),
  ]);
  // D1 的 changes 也會計入外鍵連帶清除的暫存列。
  return Number(result.meta.changes) > 0;
}
