-- 只保留執行資訊；不存原文、錯誤字串、下載網址或工作票證。
CREATE TABLE IF NOT EXISTS video_events (
  event_id INTEGER PRIMARY KEY,
  video_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  kind TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  part INTEGER,
  total INTEGER,
  retry_after_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_video_events_history ON video_events(video_id, event_id);
