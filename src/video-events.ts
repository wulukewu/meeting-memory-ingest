import type { Env } from "./types";

export type VideoEventKind =
  | "claimed" | "resolver" | "chunk" | "groqWait" | "youtubeWait" | "expired"
  | "dispatchFailed" | "downloadFailed" | "transcriptionFailed" | "resolverFailed"
  | "sourceChanged" | "splitMismatch" | "durationMismatch" | "finalizing" | "summary" | "finalizationFailed"
  | "publicationConflict" | "completed" | "reset";

interface VideoEvent {
  eventId: number;
  attempt: number;
  kind: VideoEventKind;
  at: string;
  part: number | null;
  total: number | null;
  retryAt: string | null;
}

// 和狀態寫入放在同一筆 D1 batch，changes() 只看緊鄰的那條 SQL。
// 若已失去所有權或收到重複分段，更新 0 列，也不會多出一筆事件。
export function eventAfterChange(
  env: Env, videoId: string, kind: VideoEventKind, at: string,
  { part, retryAt }: { part?: number; retryAt?: string } = {},
): D1PreparedStatement {
  return env.QUEUE_DB.prepare(
    `INSERT INTO video_events (video_id,attempt,kind,occurred_at,part,total,retry_after_at)
     SELECT video_id, attempts, ?, ?, ?,
       CASE ? WHEN 'chunk' THEN total_chunks
              WHEN 'summary' THEN (SELECT COUNT(*) FROM summary_inputs WHERE video_id=videos.video_id) END,
       ?
     FROM videos WHERE video_id=? AND changes()=1`,
  ).bind(kind, at, part ?? null, kind, retryAt ?? null, videoId);
}

// 使用事件編號翻頁：同毫秒寫入或查看期間有新進度，都不會跳過或重複。
export async function listVideoEvents(env: Env, videoId: string, before?: number) {
  const pageSize = 20;
  const { results } = await env.QUEUE_DB.prepare(
    `SELECT event_id AS eventId, attempt, kind, occurred_at AS at, part, total, retry_after_at AS retryAt
     FROM video_events WHERE video_id=? AND event_id<? ORDER BY event_id DESC LIMIT ?`,
  ).bind(videoId, before ?? Number.MAX_SAFE_INTEGER, pageSize + 1).all<VideoEvent>();
  return {
    events: results.slice(0, pageSize),
    before: results.length > pageSize ? results[pageSize - 1].eventId : undefined,
  };
}
