import type { Env, StoredTranscriptChunk } from "./types";
import type { PartialSummary } from "./groq";
import { ensureStateSchema, getRuntimeMeta } from "./state";
import { eventAfterChange } from "./video-events";

const MAX_D1_CHUNK_BYTES = 1_900_000;

function encodedBytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function validateChunk(chunk: StoredTranscriptChunk, videoId: string, chunkIndex: number): void {
  if (chunk.version !== 1 || chunk.videoId !== videoId || chunk.chunkIndex !== chunkIndex) {
    throw new Error(`invalid D1 transcript chunk ${videoId}#${chunkIndex}`);
  }
}

export async function getStoredChunk(
  env: Env,
  videoId: string,
  chunkIndex: number,
): Promise<StoredTranscriptChunk | null> {
  await ensureStateSchema(env);
  const row = await env.QUEUE_DB.prepare(
    "SELECT payload_json FROM transcript_chunks WHERE video_id = ? AND chunk_index = ?",
  ).bind(videoId, chunkIndex).first<{ payload_json: string }>();
  if (!row) return null;
  const parsed = JSON.parse(row.payload_json) as StoredTranscriptChunk;
  validateChunk(parsed, videoId, chunkIndex);
  return parsed;
}

export function encodeChunk(chunk: StoredTranscriptChunk) {
  const payload = JSON.stringify(chunk);
  const payloadBytes = encodedBytes(payload);
  if (payloadBytes > MAX_D1_CHUNK_BYTES) {
    throw new Error(
      `transcript chunk ${chunk.videoId}#${chunk.chunkIndex} is ${payloadBytes} bytes; D1 chunk guard is ${MAX_D1_CHUNK_BYTES}`,
    );
  }
  return { payload, payloadBytes };
}

export async function putStoredChunk(env: Env, chunk: StoredTranscriptChunk, startedAt: string): Promise<void> {
  await ensureStateSchema(env);
  const { payload, payloadBytes } = encodeChunk(chunk);
  const nowIso = new Date().toISOString();
  const insert = env.QUEUE_DB.prepare(
    `INSERT INTO transcript_chunks (video_id,chunk_index,payload_json,payload_bytes,completed_at)
     SELECT video_id, ?, ?, ?, ? FROM videos
     WHERE video_id=? AND status='processing' AND started_at=? AND next_chunk_index=?
       AND NOT EXISTS (SELECT 1 FROM mac_jobs WHERE video_id=videos.video_id)
     ON CONFLICT(video_id,chunk_index) DO NOTHING`,
  ).bind(chunk.chunkIndex, payload, payloadBytes, nowIso, chunk.videoId, startedAt, chunk.chunkIndex);
  const [result] = await env.QUEUE_DB.batch([
    insert, eventAfterChange(env, chunk.videoId, "chunk", nowIso, { part: chunk.chunkIndex + 1 }),
  ]);
  if (Number(result.meta.changes) !== 1 && !(await getStoredChunk(env, chunk.videoId, chunk.chunkIndex))) {
    throw new Error("resolver claim superseded or out-of-order chunk");
  }
}

export async function getStoredChunks(env: Env, videoId: string, totalChunks: number): Promise<StoredTranscriptChunk[]> {
  const chunks: StoredTranscriptChunk[] = [];
  for (let index = 0; index < totalChunks; index += 1) {
    const chunk = await getStoredChunk(env, videoId, index);
    if (!chunk) throw new Error(`transcript chunk ${index}/${totalChunks} is missing for ${videoId}`);
    chunks.push(chunk);
  }
  return chunks;
}

const ownsFinalization = "EXISTS (SELECT 1 FROM videos WHERE video_id=? AND status='finalizing' AND finalization_id=?)";

// 只有輸入內容、模型與提示版本完全相同才沿用，不能用相同段數推論輸入沒變。
export async function prepareSummaryInputs(
  env: Env, videoId: string, workflowId: string, title: string, inputs: string[],
): Promise<number[]> {
  const key = `summary_config:${videoId}`;
  const signature = JSON.stringify(["quality-v1", env.SUMMARY_MODEL, title]);
  if ((await getRuntimeMeta(env, key))?.value === signature) {
    const { results } = await env.QUEUE_DB.prepare(
      `SELECT i.part_index, i.input_text, o.completed_at FROM summary_inputs i
       LEFT JOIN summary_outputs o ON o.video_id=i.video_id AND o.part_index=i.part_index
       WHERE i.video_id=? ORDER BY i.part_index`,
    ).bind(videoId).all<{ part_index: number; input_text: string; completed_at: string | null }>();
    if (results.length === inputs.length && results.every((row, i) => row.part_index === i && row.input_text === inputs[i])) {
      return results.filter((row) => row.completed_at).map((row) => row.part_index);
    }
  }
  const nowIso = new Date().toISOString();
  const [config] = await env.QUEUE_DB.batch([
    env.QUEUE_DB.prepare(
      `INSERT OR REPLACE INTO runtime_meta (key,value,updated_at) SELECT ?,?,? WHERE ${ownsFinalization}`,
    ).bind(key, signature, nowIso, videoId, workflowId),
    env.QUEUE_DB.prepare(`DELETE FROM summary_outputs WHERE video_id=? AND ${ownsFinalization}`).bind(videoId, videoId, workflowId),
    env.QUEUE_DB.prepare(`DELETE FROM summary_inputs WHERE video_id=? AND ${ownsFinalization}`).bind(videoId, videoId, workflowId),
    ...inputs.map((input, index) =>
      env.QUEUE_DB.prepare(
        `INSERT INTO summary_inputs (video_id,part_index,input_text,created_at) SELECT ?,?,?,? WHERE ${ownsFinalization}`,
      ).bind(videoId, index, input, nowIso, videoId, workflowId),
    ),
  ]);
  if (Number(config.meta.changes) !== 1) throw new Error("summary workflow superseded");
  return [];
}

export async function getSummaryInput(env: Env, videoId: string, index: number): Promise<string> {
  await ensureStateSchema(env);
  const row = await env.QUEUE_DB.prepare(
    "SELECT input_text FROM summary_inputs WHERE video_id = ? AND part_index = ?",
  ).bind(videoId, index).first<{ input_text: string }>();
  if (!row) throw new Error(`missing summary input ${index} for ${videoId}`);
  return row.input_text;
}

export async function putSummaryOutput(
  env: Env,
  videoId: string,
  index: number,
  value: PartialSummary,
  workflowId: string,
): Promise<void> {
  await ensureStateSchema(env);
  const nowIso = new Date().toISOString();
  const payload = JSON.stringify(value);
  const insert = env.QUEUE_DB.prepare(
    `INSERT INTO summary_outputs (video_id,part_index,payload_json,completed_at)
     SELECT video_id,part_index,?,? FROM summary_inputs WHERE video_id=? AND part_index=? AND ${ownsFinalization}
     ON CONFLICT(video_id,part_index) DO NOTHING`,
  ).bind(payload, nowIso, videoId, index, videoId, workflowId);
  const [result] = await env.QUEUE_DB.batch([
    insert, eventAfterChange(env, videoId, "summary", nowIso, { part: index + 1 }),
    env.QUEUE_DB.prepare(
      `UPDATE videos SET updated_at=? WHERE video_id=? AND status='finalizing' AND finalization_id=? AND changes()=1`,
    ).bind(nowIso, videoId, workflowId),
  ]);
  if (Number(result.meta.changes) === 1) return;
  const replay = await env.QUEUE_DB.prepare(
    `SELECT 1 FROM summary_outputs WHERE video_id=? AND part_index=? AND payload_json=? AND ${ownsFinalization}`,
  ).bind(videoId, index, payload, videoId, workflowId).first();
  if (!replay) throw new Error("summary workflow superseded or conflicting checkpoint");
}

export async function getSummaryOutputs(
  env: Env,
  videoId: string,
  totalParts: number,
): Promise<PartialSummary[]> {
  await ensureStateSchema(env);
  const result = await env.QUEUE_DB.prepare(
    "SELECT part_index, payload_json FROM summary_outputs WHERE video_id = ? ORDER BY part_index",
  ).bind(videoId).all<{ part_index: number; payload_json: string }>();

  if (result.results.length !== totalParts) {
    throw new Error(
      `expected ${totalParts} summary outputs for ${videoId}, found ${result.results.length}`,
    );
  }

  return result.results.map((row, expectedIndex) => {
    if (row.part_index !== expectedIndex) {
      throw new Error(
        `summary output index mismatch for ${videoId}: expected ${expectedIndex}, got ${row.part_index}`,
      );
    }
    return JSON.parse(row.payload_json) as PartialSummary;
  });
}

export async function getFinalizationProgress(
  env: Env,
  videoId: string,
): Promise<{
  summaryInputs: number;
  summaryOutputs: number;
  lastSummaryAt?: string;
}> {
  await ensureStateSchema(env);
  const [inputs, outputs] = await Promise.all([
    env.QUEUE_DB.prepare(
      "SELECT COUNT(*) AS count FROM summary_inputs WHERE video_id = ?",
    ).bind(videoId).first<{ count: number }>(),
    env.QUEUE_DB.prepare(
      "SELECT COUNT(*) AS count, MAX(completed_at) AS last_completed_at FROM summary_outputs WHERE video_id = ?",
    ).bind(videoId).first<{ count: number; last_completed_at: string | null }>(),
  ]);

  return {
    summaryInputs: Number(inputs?.count || 0),
    summaryOutputs: Number(outputs?.count || 0),
    ...(outputs?.last_completed_at ? { lastSummaryAt: outputs.last_completed_at } : {}),
  };
}

export async function cleanupVideoWork(env: Env, videoId: string): Promise<void> {
  await ensureStateSchema(env);
  await env.QUEUE_DB.batch([
    env.QUEUE_DB.prepare("DELETE FROM runtime_meta WHERE key=? AND EXISTS (SELECT 1 FROM videos WHERE video_id=? AND status='completed')")
      .bind(`summary_config:${videoId}`, videoId),
    ...["summary_outputs", "summary_inputs", "transcript_chunks"].map((table) =>
      env.QUEUE_DB.prepare(`DELETE FROM ${table} WHERE video_id=? AND EXISTS (SELECT 1 FROM videos WHERE video_id=? AND status='completed')`)
        .bind(videoId, videoId),
    ),
  ]);
}
