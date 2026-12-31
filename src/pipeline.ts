import type {
  Env,
  ManifestEntry,
  RunResult,
  StoredTranscriptChunk,
  TriggerKind,
  VideoRecord,
} from "./types";
import { DEFAULT_TRANSCRIPTION_CHUNK_SECONDS, normalizedCompletedChunks } from "./chunks";
import { GroqRateLimitError, transcribeAudioUpload } from "./groq";
import { dashboardPlaylist, syncPlaylistWindow } from "./playlist";
import {
  claimBlockReason,
  claimVideo,
  changedDuration,
  deferVideo,
  expireProcessingClaims,
  failVideo,
  failVideoById,
  getManifestEntry,
  getPlaylistQueueOrder,
  queueCooldowns,
  setRuntimeMeta,
  loadManifest,
  markFinalizing,
  orderVideosByQueuePreference,
  recordChunkCompleted,
  reviewReason,
  SOURCE_CHANGED,
  YOUTUBE_BOT_BLOCK_MARKER,
} from "./state";
import { dispatchYouTubeResolver } from "./resolver-dispatch";
import { errorMessage, parsePositiveInt } from "./util";
import { getVideo, getYouTubeAccessToken, recheckPlaylistVideo } from "./youtube";
import { getStoredChunk, putStoredChunk } from "./work-store";

async function createFinalizationWorkflow(
  env: Env,
  videoId: string,
  owner: ManifestEntry,
): Promise<string> {
  const workflowId = `finalize-${videoId}-${crypto.randomUUID()}`;
  await markFinalizing(env, videoId, workflowId, owner);
  return startFinalizationWorkflow(env, videoId, workflowId);
}

export async function startFinalizationWorkflow(env: Env, videoId: string, workflowId: string): Promise<string> {
  try {
    await env.FINALIZE_WORKFLOW.create({
      id: workflowId,
      params: { videoId, workflowId },
    });
    return workflowId;
  } catch (error) {
    await failVideoById(env, videoId, error, workflowId);
    throw error;
  }
}

export async function recoverFinalization(
  env: Env,
  videoId: string,
): Promise<{ videoId: string; status: "completed" | "finalizing"; path?: string; workflowId?: string }> {
  const existing = await getManifestEntry(env, videoId);
  if (!existing) throw new Error(`video ${videoId} has no D1 state`);
  if (existing.status === "completed") {
    return { videoId, status: "completed", path: existing.path };
  }

  const totalChunks = existing.totalChunks || 1;
  const completed = normalizedCompletedChunks(totalChunks, existing.completedChunks);
  if (completed.length !== totalChunks || existing.completedChunks?.length !== totalChunks) {
    throw new Error(
      `cannot recover finalization for ${videoId}: only ${completed.length}/${totalChunks} transcript chunks are stored`,
    );
  }

  const current = await getVideo(env, await getYouTubeAccessToken(env), videoId);
  if (changedDuration(current, existing)) throw new Error(`${SOURCE_CHANGED} recording duration changed before recovery`);
  if (existing.finalizationId) {
    const instance = await env.FINALIZE_WORKFLOW.get(existing.finalizationId);
    const stopped = new Set(["terminated", "errored", "complete"]);
    if (!stopped.has((await instance.status()).status)) {
      await instance.terminate();
      if (!stopped.has((await instance.status()).status)) throw new Error("prior workflow termination not confirmed");
    }
  }

  const workflowId = await createFinalizationWorkflow(env, videoId, existing);
  return { videoId, status: "finalizing", workflowId };
}

async function claimAndDispatch(env: Env, video: VideoRecord, result: RunResult, retryFailed = false): Promise<void> {
  const claim = await claimVideo(env, video, retryFailed);
  if (!claim.entry) {
    if (claim.groqCooldownUntil) result.groqCooldownUntil = claim.groqCooldownUntil;
    if (claim.youtubeCooldownUntil) result.youtubeCooldownUntil = claim.youtubeCooldownUntil;
    result.skipped.push({ videoId: video.id, reason: claim.reason || "not claimable" });
    return;
  }
  const entry = claim.entry;
  result.claimed += 1;
  try {
    const total = entry.totalChunks || 1;
    if (normalizedCompletedChunks(total, entry.completedChunks).length === total) {
      await createFinalizationWorkflow(env, video.id, entry);
    } else {
      await dispatchYouTubeResolver(env, video.id, entry);
    }
    result.dispatched.push(video.id);
  } catch (error) {
    await failVideo(env, video, error, entry.startedAt);
    result.failed.push({ videoId: video.id, error: errorMessage(error) });
  }
}

function baseResult(trigger: TriggerKind): RunResult {
  return { trigger, scanned: 0, eligible: 0, claimed: 0, dispatched: [], completed: [], skipped: [], failed: [] };
}

export async function runPlaylist(env: Env, trigger: TriggerKind = "cron"): Promise<RunResult> {
  const result = baseResult(trigger);
  const scanStartedAt = new Date().toISOString();
  await setRuntimeMeta(env, "playlist_last_scan", JSON.stringify({ at: scanStartedAt, trigger, outcome: "started" }));
  try {
    const { videos, nextPageToken } = await syncPlaylistWindow(env);
    result.scanned = videos.length;
    result.playlistPartial = Boolean(nextPageToken);
    await expireProcessingClaims(env);
    const [{ manifest }, queueOrder, library] = await Promise.all([
      loadManifest(env), getPlaylistQueueOrder(env), dashboardPlaylist(env),
    ]);
    const fresh = new Set(videos.map((v) => v.id));
    const cooldowns = queueCooldowns(manifest);
    Object.assign(result, cooldowns);
    const maxItems = parsePositiveInt(env.MAX_ITEMS_PER_RUN, 1);
    let accessToken: string | undefined;
    let rechecks = 0;
    for (const video of orderVideosByQueuePreference(library, queueOrder)) {
      const existing = manifest.videos[video.id];
      // Mac 末段已入庫但建立或執行 Workflow 失敗：用最新一頁的資料重試收尾，不重派音訊。
      if (existing?.mac && existing.status === "failed" && existing.totalChunks
        && existing.completedChunks?.length === existing.totalChunks) {
        if (!fresh.has(video.id) || !["private", "unlisted"].includes(video.privacyStatus)
          || changedDuration(video, existing) || existing.lastError?.includes(SOURCE_CHANGED) || reviewReason(existing.lastError)
          || Date.parse(existing.failedAt || "") + parsePositiveInt(env.RETRY_FAILED_AFTER_MINUTES, 30) * 60_000 > Date.now()) continue;
        result.eligible++;
        if (result.claimed >= maxItems) continue;
        result.claimed++;
        try {
          await createFinalizationWorkflow(env, video.id, existing);
          result.dispatched.push(video.id);
        } catch (error) {
          result.failed.push({ videoId: video.id, error: errorMessage(error) });
        }
        continue;
      }
      if (video.privacyStatus !== "unlisted" || existing?.status === "completed") continue;
      const reason = claimBlockReason(env, video, existing, cooldowns);
      if (reason) {
        result.skipped.push({ videoId: video.id, reason });
        continue;
      }
      result.eligible += 1;
      if (result.claimed >= maxItems) {
        result.skipped.push({ videoId: video.id, reason: "per-run processing limit reached" });
        continue;
      }
      if (fresh.has(video.id)) {
        await claimAndDispatch(env, video, result);
        continue;
      }
      // 其他頁的置頂影片也能於冷卻結束時排到；派工前必須重驗清單成員與當前權限。
      if (rechecks >= 3) {
        result.skipped.push({ videoId: video.id, reason: "playlist recheck budget exhausted" });
        continue;
      }
      rechecks += 1;
      accessToken ??= await getYouTubeAccessToken(env);
      const current = await recheckPlaylistVideo(env, accessToken, video.id);
      if (!current) {
        result.skipped.push({ videoId: video.id, reason: "no longer in playlist" });
        continue;
      }
      await claimAndDispatch(env, current, result);
    }
  } catch (error) {
    await setRuntimeMeta(env, "playlist_last_scan", JSON.stringify({ at: scanStartedAt, trigger, outcome: "failed", scanned: result.scanned }));
    throw error;
  }

  await setRuntimeMeta(env, "playlist_last_scan", JSON.stringify({
    at: scanStartedAt,
    trigger,
    outcome: result.failed.length ? "completed_with_errors" : result.playlistPartial ? "partial"
      : result.groqCooldownUntil || result.youtubeCooldownUntil ? "cooldown" : "completed",
    groqCooldownUntil: result.groqCooldownUntil,
    youtubeCooldownUntil: result.youtubeCooldownUntil,
    playlistPartial: result.playlistPartial,
    scanned: result.scanned,
    eligible: result.eligible,
    claimed: result.claimed,
    dispatched: result.dispatched.length,
    skipped: result.skipped.length,
    failed: result.failed.length,
  }));
  return result;
}

export async function runSingleVideo(env: Env, videoId: string, retryFailed = false): Promise<RunResult> {
  const result = baseResult("single");
  const accessToken = await getYouTubeAccessToken(env);
  const video = await getVideo(env, accessToken, videoId);
  result.scanned = 1;
  await claimAndDispatch(env, video, result, retryFailed);
  result.eligible = result.claimed;
  return result;
}

export type ChunkTranscriptionResult = {
  videoId: string;
  status: "chunk_completed" | "finalizing" | "completed" | "deferred" | "failed";
  chunkIndex?: number;
  nextChunkIndex?: number;
  completedChunks?: number;
  totalChunks?: number;
  retryAfterAt?: string;
  workflowId?: string;
  path?: string;
};

export async function handleResolverTranscription(
  env: Env,
  videoId: string,
  chunkIndex: number,
  body: BodyInit,
  contentType: string,
  startedAt: string,
): Promise<ChunkTranscriptionResult> {
  const entry = await getManifestEntry(env, videoId);
  if (entry?.status === "completed") {
    return { videoId, status: "completed", chunkIndex, path: entry.path };
  }
  if (entry?.status === "finalizing") {
    return { videoId, status: "finalizing", chunkIndex, workflowId: entry.finalizationId };
  }
  if (entry?.status !== "processing" || entry.mac || entry.startedAt !== startedAt) throw new Error("resolver claim superseded");
  const totalChunks = entry.totalChunks || 1;
  const chunkSeconds = entry.chunkSeconds || parsePositiveInt(env.TRANSCRIPTION_CHUNK_SECONDS, DEFAULT_TRANSCRIPTION_CHUNK_SECONDS);
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= totalChunks) {
    throw new Error(`invalid chunk index ${chunkIndex}/${totalChunks}`);
  }

  const cached = await getStoredChunk(env, videoId, chunkIndex);
  let updatedEntry = entry;

  if (cached) {
    // 上次可能已寫入逐字稿，但尚未更新下一段索引就斷線。
    updatedEntry = await recordChunkCompleted(env, videoId, chunkIndex, startedAt);
  } else {
    const expected = entry.nextChunkIndex || 0;
    if (chunkIndex !== expected) throw new Error(`unexpected chunk ${chunkIndex}; next expected chunk is ${expected}`);

    const video = await getVideo(env, await getYouTubeAccessToken(env), videoId);
    try {
      if (video.privacyStatus !== "unlisted") throw new Error("video is no longer unlisted");
      if (changedDuration(video, entry)) throw new Error(`${SOURCE_CHANGED} recording duration changed before transcription`);
      const transcript = await transcribeAudioUpload(env, body, contentType);
      const chunk: StoredTranscriptChunk = {
        version: 1,
        videoId,
        chunkIndex,
        offsetSeconds: chunkIndex * chunkSeconds,
        transcript,
      };
      await putStoredChunk(env, chunk, startedAt);
      updatedEntry = await recordChunkCompleted(env, videoId, chunkIndex, startedAt);
    } catch (error) {
      if (error instanceof GroqRateLimitError) {
        const retryAfterAt = await deferVideo(env, video, error.retryAfterSeconds, error, startedAt);
        return {
          videoId,
          status: "deferred",
          chunkIndex,
          retryAfterAt,
        };
      }
      await failVideo(env, video, error, startedAt);
      return { videoId, status: "failed", chunkIndex };
    }
  }

  const completedChunks = normalizedCompletedChunks(totalChunks, updatedEntry.completedChunks);
  if (completedChunks.length >= totalChunks) {
    try {
      const workflowId = await createFinalizationWorkflow(env, videoId, updatedEntry);
      return { videoId, status: "finalizing", chunkIndex, workflowId, completedChunks: completedChunks.length, totalChunks };
    } catch (error) {
      return { videoId, status: "failed", chunkIndex };
    }
  }

  return {
    videoId,
    status: "chunk_completed",
    chunkIndex,
    nextChunkIndex: updatedEntry.nextChunkIndex,
    completedChunks: completedChunks.length,
    totalChunks,
  };
}

export type ResolverCallbackPayload = {
  videoId: string;
  claimStartedAt: string;
  audioUrl?: string;
  error?: string;
  errorCode?: string;
  retryAfterSeconds?: number;
};

export type ResolverCallbackResult = {
  videoId: string;
  status: "completed" | "failed" | "deferred" | "ignored";
  path?: string;
  retryAfterAt?: string;
};

export async function handleResolverCallback(
  env: Env,
  payload: ResolverCallbackPayload,
): Promise<ResolverCallbackResult> {
  if (!/^[A-Za-z0-9_-]{6,20}$/.test(payload.videoId)) throw new Error("invalid video id");

  const entry = await getManifestEntry(env, payload.videoId);
  if (entry?.status === "completed") {
    return { videoId: payload.videoId, status: "ignored", path: entry.path };
  }
  if (entry?.status === "finalizing") {
    return { videoId: payload.videoId, status: "ignored" };
  }
  if (entry?.status !== "processing" || entry.mac || entry.startedAt !== payload.claimStartedAt) {
    throw new Error(`video ${payload.videoId} is not currently claimed for processing`);
  }

  // 上游失敗也要能記下原因，錯誤回呼不能再次依賴 YouTube。
  const video = { id: payload.videoId, title: entry.title };

  if (payload.error) {
    if (payload.errorCode === "youtube_bot_blocked") {
      const requestedRetry = Number(payload.retryAfterSeconds);
      const retryAfterSeconds = Number.isFinite(requestedRetry)
        ? Math.min(24 * 60 * 60, Math.max(5 * 60, Math.ceil(requestedRetry)))
        : 2 * 60 * 60;
      const retryAfterAt = await deferVideo(
        env,
        video,
        retryAfterSeconds,
        new Error(`${YOUTUBE_BOT_BLOCK_MARKER} YouTube requested bot verification: ${payload.error}`),
        payload.claimStartedAt,
      );
      return { videoId: payload.videoId, status: "deferred", retryAfterAt };
    }

    const recorded = await failVideo(env, video, new Error(`resolver failed: ${payload.error}`), payload.claimStartedAt);
    return { videoId: payload.videoId, status: recorded ? "failed" : "ignored" };
  }

  if (payload.audioUrl) {
    const recorded = await failVideo(env, video, new Error("legacy direct-audio resolver callbacks are no longer supported"), payload.claimStartedAt);
    return { videoId: payload.videoId, status: recorded ? "failed" : "ignored" };
  }
  throw new Error("resolver callback did not include an error diagnostic");
}
