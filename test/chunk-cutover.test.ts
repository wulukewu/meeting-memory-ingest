import { describe, expect, it, vi } from "vitest";
import { claimVideo } from "../src/state";
import type { Env, VideoRecord } from "../src/types";

const video: VideoRecord = {
  id: "test-video",
  title: "Test meeting",
  description: "",
  publishedAt: "",
  privacyStatus: "unlisted",
  durationSeconds: 3600,
};

function queue(oldChunkSeconds?: number, completed: number[] = [], configured?: string) {
  const rows = oldChunkSeconds === undefined ? [] : [{
    video_id: video.id,
    status: "failed",
    attempts: 1,
    chunk_seconds: oldChunkSeconds,
    updated_at: "2026-12-01T00:00:00Z",
  }];
  const writes = vi.fn(async () => ({ meta: { changes: 1 } }));
  const prepare = (sql: string) => ({
    all: async () => ({
      results: sql.includes("FROM videos") ? rows
        : sql.includes("FROM transcript_chunks") ? completed.map((chunk_index) => ({ video_id: video.id, chunk_index }))
        : [],
    }),
    bind: () => ({ run: sql.includes("video_events") ? async () => ({}) : writes }),
  });
  const env = {
    QUEUE_DB: {
      prepare,
      batch: async (statements: { run?(): Promise<unknown> }[]) => Promise.all(statements.map((s) => s.run?.())),
    },
    TRANSCRIPTION_CHUNK_SECONDS: configured,
  } as unknown as Env;
  return { env, writes };
}

describe("transcription chunk-length cutover", () => {
  it("starts a new job on the 28-minute default", async () => {
    const { env } = queue();
    const claim = await claimVideo(env, video);
    expect(claim.entry).toMatchObject({ chunkSeconds: 1680, totalChunks: 3, nextChunkIndex: 0 });
  });

  it("starts an older job with no stored chunks on the new boundaries", async () => {
    const { env, writes } = queue(2700, [], "1680");
    const claim = await claimVideo(env, video);
    expect(claim.entry).toMatchObject({ chunkSeconds: 1680, totalChunks: 3, nextChunkIndex: 0 });
    expect(writes).toHaveBeenCalledOnce();
  });

  it("refuses to reinterpret old cached chunk indexes and does not write", async () => {
    const { env, writes } = queue(2700, [0], "1680");
    const claim = await claimVideo(env, video);
    expect(claim).toMatchObject({ claimed: false, reason: expect.stringContaining("different segment length") });
    expect(writes).not.toHaveBeenCalled();
  });

  it("resumes from the first remaining chunk when the boundaries match", async () => {
    const { env } = queue(1680, [0], "1680");
    const claim = await claimVideo(env, video);
    expect(claim.entry).toMatchObject({ chunkSeconds: 1680, completedChunks: [0], nextChunkIndex: 1 });
  });
});
