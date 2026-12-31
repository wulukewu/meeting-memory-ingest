import type { Env, VideoRecord } from "./types";
import { ensureStateSchema, getRuntimeMeta } from "./state";
import { getYouTubeAccessToken, InvalidPageTokenError, scanPlaylistWindow } from "./youtube";

// complete 是上次走到最後一頁的快照。同步途中只覆蓋已看到的影片，不推斷其他影片已移除。
type Cursor = { complete: string[]; pending: string[]; token?: string };
class ScanConflict extends Error {}

function prefix(env: Env): string {
  return `playlist:${encodeURIComponent(env.YOUTUBE_PLAYLIST_ID)}:`;
}

export async function syncPlaylistWindow(env: Env) {
  const base = prefix(env);
  const key = base + "cursor";
  const raw = (await getRuntimeMeta(env, key))?.value;
  const cursor: Cursor = raw ? JSON.parse(raw) : { complete: [], pending: [] };
  const token = await getYouTubeAccessToken(env);
  let pending = cursor.pending;
  let window;
  try {
    window = await scanPlaylistWindow(env, token, cursor.token);
  } catch (error) {
    if (!cursor.token || !(error instanceof InvalidPageTokenError)) throw error;
    pending = [];
    window = await scanPlaylistWindow(env, token);
  }

  // 每個視窗最多 500 筆，只留清單顯示需要的欄位。派工前另驗其他頁的候選項。
  const id = crypto.randomUUID();
  const windows = [...pending, id];
  const next: Cursor = window.nextPageToken
    ? { complete: cursor.complete, pending: windows, token: window.nextPageToken }
    : { complete: windows, pending: [] };
  const obsolete = [...cursor.complete, ...cursor.pending]
    .filter((old) => !next.complete.includes(old) && !next.pending.includes(old));
  const records = window.videos.map((video) => ({ ...video, description: "" }));
  const value = JSON.stringify(next);
  const now = new Date().toISOString();
  // 游標及內容一起提交。兩次掃描撞在一起時，落後的一方不能蓋掉新的視窗或派工。
  const [change] = await env.QUEUE_DB.batch([
    raw
      ? env.QUEUE_DB.prepare("UPDATE runtime_meta SET value=?, updated_at=? WHERE key=? AND value=?")
          .bind(value, now, key, raw)
      : env.QUEUE_DB.prepare("INSERT OR IGNORE INTO runtime_meta (key,value,updated_at) VALUES (?,?,?)")
          .bind(key, value, now),
    env.QUEUE_DB.prepare(
      "INSERT INTO runtime_meta (key,value,updated_at) SELECT ?,?,? WHERE EXISTS (SELECT 1 FROM runtime_meta WHERE key=? AND value=?)",
    ).bind(base + id, JSON.stringify(records), now, key, value),
    ...(obsolete.length ? [env.QUEUE_DB.prepare(
      `DELETE FROM runtime_meta WHERE key IN (SELECT value FROM json_each(?))
       AND EXISTS (SELECT 1 FROM runtime_meta WHERE key=? AND value=?)`,
    ).bind(JSON.stringify(obsolete.map((old) => base + old)), key, value)] : []),
  ]);
  if (Number(change.meta.changes) !== 1) throw new ScanConflict("Another playlist scan advanced the cursor. Refresh the dashboard.");
  return window;
}

export async function dashboardPlaylist(env: Env, initialize = false): Promise<VideoRecord[]> {
  await ensureStateSchema(env);
  const base = prefix(env);
  const { results } = await env.QUEUE_DB.prepare("SELECT key, value FROM runtime_meta WHERE key GLOB ?")
    .bind(base + "*").all<{ key: string; value: string }>();
  const data = new Map(results.map(({ key, value }) => [key.slice(base.length), value]));
  const raw = data.get("cursor");
  if (!raw) {
    if (!initialize) return (await scanPlaylistWindow(env, await getYouTubeAccessToken(env))).videos;
    try {
      return (await syncPlaylistWindow(env)).videos;
    } catch (error) {
      if (!(error instanceof ScanConflict)) throw error;
      return dashboardPlaylist(env);
    }
  }
  const cursor: Cursor = JSON.parse(raw);
  const videos = new Map<string, VideoRecord>();
  for (const id of [...cursor.complete, ...cursor.pending]) {
    const part = data.get(id);
    if (!part) throw new Error("Incomplete playlist cache. Run a new scan.");
    for (const video of JSON.parse(part) as VideoRecord[]) videos.set(video.id, video);
  }
  return [...videos.values()];
}
