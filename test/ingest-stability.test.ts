import { db, QUEUE_DB } from "./queue-db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildDashboardRow, handleDashboardRequest } from "../src/dashboard";
import { retryDelaySeconds } from "../src/groq";
import { publishFinalMarkdown } from "../src/github";
import { handleResolverCallback, handleResolverTranscription, recoverFinalization, runPlaylist, runSingleVideo } from "../src/pipeline";
import { dashboardPlaylist } from "../src/playlist";
import { getResolverJob, registerResolverRun } from "../src/resolver-job";
import {
  claimVideo, completeVideo, deferVideo, ensureStateSchema, failVideo, failVideoById, getManifestEntry,
  getRuntimeMeta, loadManifest, markFinalizing, PUBLICATION_CONFLICT, resetVideo, setPlaylistQueueOrder,
} from "../src/state";
import type { Env, VideoRecord } from "../src/types";
import { listVideoEvents } from "../src/video-events";
import { cleanupVideoWork, getStoredChunk, prepareSummaryInputs, putStoredChunk, putSummaryOutput } from "../src/work-store";

const create = vi.fn(), get = vi.fn();
const env = {
  QUEUE_DB,
  FINALIZE_WORKFLOW: { create, get }, SUMMARY_ENABLED: "true", SUMMARY_MODEL: "summary",
  YOUTUBE_PLAYLIST_ID: "test", WORKER_PUBLIC_URL: "https://worker.invalid", GROQ_TRANSCRIPTION_MODEL: "model-a",
  RESOLVER_GITHUB_OWNER: "fixture", RESOLVER_GITHUB_REPO: "fixture", RESOLVER_GITHUB_WORKFLOW: "fixture",
} as unknown as Env;
const meeting = (id: string, privacyStatus = "unlisted"): VideoRecord => ({
  id, title: "Meeting " + id, privacyStatus, durationSeconds: 1680, publishedAt: "2026-09-01", description: "",
});
const video = meeting("fixture1");
const chunk = { version: 1 as const, videoId: video.id, chunkIndex: 0, offsetSeconds: 0, transcript: { text: "first", segments: [] } };
let videos: VideoRecord[], ticket: string, invalidCursor: boolean, failDispatch: boolean;
const upstream = vi.fn(async (url: string, init?: RequestInit) => {
  const { hostname, pathname, searchParams } = new URL(url);
  if (hostname === "oauth2.googleapis.com") return Response.json({ access_token: "fake" });
  if (pathname.endsWith("/playlistItems")) {
    const id = searchParams.get("videoId");
    if (id) return Response.json({ items: videos.filter((v) => v.id === id).map(() => ({ contentDetails: { videoId: id } })) });
    const offset = Number(searchParams.get("pageToken") || 0);
    if (invalidCursor && offset) return new Response("invalidPageToken", { status: 400 });
    return Response.json({
      items: videos.slice(offset, offset + 50).map(({ id }) => ({ contentDetails: { videoId: id } })),
      nextPageToken: offset + 50 < videos.length ? String(offset + 50) : undefined,
    });
  }
  if (pathname.endsWith("/videos")) {
    const ids = new Set(searchParams.get("id")!.split(","));
    return Response.json({
      items: videos.filter((v) => ids.has(v.id) && v.privacyStatus !== "inaccessible").map((v) => ({
        id: v.id, snippet: { title: v.title, publishedAt: v.publishedAt }, status: { privacyStatus: v.privacyStatus },
        contentDetails: { duration: `PT${v.durationSeconds}S` },
      })),
    });
  }
  if (hostname === "api.github.com" && pathname.endsWith("/dispatches")) {
    ticket = JSON.parse(String(init?.body)).inputs.resolver_job_token;
    return new Response(null, { status: failDispatch ? 503 : 204 });
  }
  throw new Error("unexpected upstream request");
});

beforeEach(async () => {
  await ensureStateSchema(env);
  db.exec("DELETE FROM videos; DELETE FROM runtime_meta; DELETE FROM video_events");
  vi.stubGlobal("fetch", upstream);
  upstream.mockClear();
  create.mockClear();
  videos = [video];
  ticket = "";
  invalidCursor = failDispatch = false;
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("playlist and resolver recovery", () => {
  it("waits for a known duration instead of assuming a live recording is a single chunk", async () => {
    videos = [{ ...video, durationSeconds: 0 }];
    expect((await runPlaylist(env)).skipped[0].reason).toContain("duration");
    expect(buildDashboardRow(videos[0], (await loadManifest(env)).manifest).statusKey).toBe("status.durationPending");
    expect(ticket).toBe("");
    videos = [{ ...video, durationSeconds: 2400 }];
    expect((await runPlaylist(env)).dispatched).toEqual([video.id]);
    expect(await getResolverJob(env, ticket)).toMatchObject({ expectedDurationSeconds: 2400, expectedTotalChunks: 2 });
  });

  it("reaches item 501, persists the library and only dispatches a fresh unlisted recording once", async () => {
    videos = Array.from({ length: 500 }, (_, i) => meeting(`library${i}`, "private"));
    for (const v of videos) {
      db.prepare("INSERT INTO videos (video_id,title,youtube_url,status,updated_at) VALUES (?,?,?,'completed',?)")
        .run(v.id, v.title, "", v.publishedAt);
    }
    videos.push(video, videos[0], meeting("public1", "public"), meeting("hidden1", "inaccessible"));
    expect(await runPlaylist(env)).toMatchObject({ scanned: 500, playlistPartial: true, eligible: 0, dispatched: [] });
    expect(await runPlaylist(env)).toMatchObject({ scanned: 4, playlistPartial: false, eligible: 1, dispatched: [video.id] });
    const calls = upstream.mock.calls.length;
    const library = await dashboardPlaylist(env);
    expect(library).toHaveLength(503);
    expect(library.find((v) => v.id === "hidden1")?.privacyStatus).toBe("unknown");
    expect(upstream.mock.calls.length).toBe(calls);
    expect(await getResolverJob(env, ticket)).toMatchObject({ videoId: video.id, expectedTotalChunks: 1 });
    expect((await runPlaylist(env)).dispatched).toEqual([]);
    expect(await dashboardPlaylist(env)).toHaveLength(503);
    expect((await runPlaylist(env)).dispatched).toEqual([]);
    videos = [video];
    await runPlaylist(env);
    expect(await dashboardPlaylist(env)).toHaveLength(1);
    expect((await getManifestEntry(env, "library1"))?.status).toBe("completed");
  });

  it("preserves the previous snapshot on a failed scan and restarts expired pagination", async () => {
    const small = { ...env, MAX_PLAYLIST_PAGES: "1" };
    videos = Array.from({ length: 52 }, (_, i) => meeting(`library${i}`, "private"));
    await runPlaylist(small);
    upstream.mockRejectedValueOnce(new Error("offline"));
    await expect(runPlaylist(small)).rejects.toThrow("offline");
    expect(JSON.parse((await getRuntimeMeta(env, "playlist_last_scan"))!.value).outcome).toBe("failed");
    expect(await dashboardPlaylist(env)).toHaveLength(50);
    invalidCursor = true;
    videos = [meeting("replacement", "private")];
    await runPlaylist(small);
    expect((await dashboardPlaylist(env)).map((v) => v.id)).toEqual(["replacement"]);
  });

  it("rechecks an earlier cached priority across pages when cooldowns alternate with scans", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const now = Date.now();
    const last = meeting("priority501");
    videos = [video, ...Array.from({ length: 499 }, (_, i) => meeting(`private${i}`, "private")), last];
    expect((await runPlaylist(env)).dispatched).toEqual([video.id]);
    const first = (await getManifestEntry(env, video.id))!;
    await deferVideo(env, video, 45 * 60, "[groq-retry-after=2700s]", first.startedAt!);
    vi.setSystemTime(now + 30 * 60_000);
    expect((await runPlaylist(env)).dispatched).toEqual([]);
    await setPlaylistQueueOrder(env, [last.id]);
    vi.setSystemTime(now + 60 * 60_000);
    expect((await runPlaylist(env)).dispatched).toEqual([last.id]);
    const claimed = (await getManifestEntry(env, last.id))!;
    await failVideo(env, last, "download failed", claimed.startedAt);
    await runPlaylist(env);
    last.privacyStatus = "private";
    vi.setSystemTime(now + 95 * 60_000);
    expect((await runPlaylist(env)).dispatched).not.toContain(last.id);
  });

  it("blocks changed recordings even at the same chunk count and unblocks admin review after expiry", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const owner = (await claimVideo(env, video)).entry!;
    await putStoredChunk(env, chunk, owner.startedAt!);
    videos = [{ ...video, durationSeconds: 120 }];
    vi.setSystemTime(Date.now() + 24 * 3600_000);
    const scan = await runPlaylist(env);
    expect(scan.skipped[0].reason).toContain("duration");
    expect((await getManifestEntry(env, video.id))?.status).toBe("failed");
    expect((await runSingleVideo(env, video.id, true)).claimed).toBe(0);
    await expect(recoverFinalization(env, video.id)).rejects.toThrow("duration");
    expect(create).not.toHaveBeenCalled();
    expect((await getStoredChunk(env, video.id, 0))?.transcript.text).toBe("first");
    const inactive = (await getManifestEntry(env, video.id))!;
    await claimVideo(env, video, true);
    expect(await resetVideo(env, video.id, inactive)).toBe(false);
    expect(await getStoredChunk(env, video.id, 0)).not.toBeNull();
  });

  it("requires a stopped workflow and never lets a late publisher replace a new result", async () => {
    const owner = (await claimVideo(env, video)).entry!;
    await putStoredChunk(env, chunk, owner.startedAt!);
    await markFinalizing(env, video.id, "old", owner);
    get.mockResolvedValueOnce({ status: async () => ({ status: "running" }), terminate: async () => { throw new Error("uncertain"); } });
    await expect(recoverFinalization(env, video.id)).rejects.toThrow("uncertain");
    expect(create).not.toHaveBeenCalled();
    const old = (await getManifestEntry(env, video.id))!;
    const writes: string[] = [];
    upstream.mockImplementationOnce(async () => {
      await markFinalizing(env, video.id, "new", old);
      upstream.mockResolvedValueOnce(new Response(null, { status: 404 })).mockImplementationOnce(async (url, request) => {
        expect(request?.method).toBe("PUT");
        expect(JSON.parse(String(request?.body))).not.toHaveProperty("sha");
        writes.push(url);
        return Response.json({ content: { sha: "new" } });
      });
      const path = await publishFinalMarkdown(env, "changed-title.md", "new", video.id, "new");
      expect(path).toBe("original.md");
      await completeVideo(env, video, path, "new");
      return Response.json({ sha: "new", encoding: "base64", content: btoa("new") });
    });
    await expect(publishFinalMarkdown(env, "original.md", "old", video.id, "old")).rejects.toThrow("superseded");
    expect(writes).toHaveLength(1);
    await expect(completeVideo(env, video, "original.md", "old")).rejects.toThrow("no longer owns");
    await completeVideo(env, video, "original.md", "new");
  });

  it("accepts an identical published file on retry and never overwrites manual edits", async () => {
    const owner = (await claimVideo(env, video)).entry!;
    await putStoredChunk(env, chunk, owner.startedAt!);
    await markFinalizing(env, video.id, "current", owner);
    for (const body of ["meeting", "manual edit"]) {
      upstream.mockResolvedValueOnce(Response.json({ sha: "existing", encoding: "base64", content: btoa(body) }));
      const publication = publishFinalMarkdown(env, "saved.md", "meeting", video.id, "current");
      if (body === "meeting") expect(await publication).toBe("saved.md");
      else await expect(publication).rejects.toThrow("differs");
    }
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it("scans through a quota pause, resumes summary work, and leaves a private retry untouched", async () => {
    const blocked = meeting("blocked1");
    const frozen = meeting("private1");
    const saved = (await claimVideo(env, video)).entry!;
    await putStoredChunk(env, chunk, saved.startedAt!);
    await failVideo(env, video, "summary failed", saved.startedAt);
    const old = (await claimVideo(env, frozen)).entry!;
    await failVideo(env, frozen, "download failed", old.startedAt);
    const before = await getManifestEntry(env, frozen.id);
    const waiting = (await claimVideo(env, blocked)).entry!;
    const until = await deferVideo(env, blocked, 3600, "[groq-retry-after=3600s]", waiting.startedAt!);
    videos = [blocked, { ...frozen, privacyStatus: "private" }, video, meeting("pending1")];
    expect(await runPlaylist(env)).toMatchObject({ scanned: 4, groqCooldownUntil: until, claimed: 0, dispatched: [] });
    expect((await runSingleVideo(env, frozen.id, true)).skipped[0].reason).toContain("private");
    expect(await getManifestEntry(env, frozen.id)).toEqual(before);
    expect((await runSingleVideo(env, blocked.id, true)).skipped[0].reason).toContain("waiting");
    expect((await runSingleVideo(env, video.id, true)).dispatched).toEqual([video.id]);
    expect(create).toHaveBeenCalledOnce();
    expect(ticket).toBe("");
  });

  it("does not leave a failed dispatch stuck in processing or permit stale reports", async () => {
    failDispatch = true;
    expect((await runPlaylist(env)).failed).toHaveLength(1);
    const old = (await getManifestEntry(env, video.id))!;
    expect(old.status).toBe("failed");
    expect(await getResolverJob(env, ticket)).toBeUndefined();
    const expired = "2026-01-01T00:00:00.000Z";
    db.prepare("UPDATE videos SET started_at=?").run(expired);
    const current = (await claimVideo(env, video, true)).entry!;
    await expect(handleResolverCallback(env, { videoId: video.id, claimStartedAt: expired, error: "late" })).rejects.toThrow();
    await failVideo(env, video, "late", expired);
    await expect(deferVideo(env, video, 3600, "late", expired)).rejects.toThrow();
    await expect(putStoredChunk(env, chunk, expired)).rejects.toThrow();
    expect(await getManifestEntry(env, video.id)).toMatchObject({ status: "processing", startedAt: current.startedAt, completedChunks: [] });
  });

  it("keeps the first saved transcript and permits one finalization despite duplicate callbacks", async () => {
    const claims = await Promise.all([claimVideo(env, video), claimVideo(env, video)]);
    expect(claims.filter((c) => c.claimed)).toHaveLength(1);
    const owner = claims.find((c) => c.claimed)!.entry!;
    await expect(markFinalizing(env, video.id, "early", owner)).rejects.toThrow();
    await putStoredChunk(env, chunk, owner.startedAt!);
    await putStoredChunk(env, { ...chunk, transcript: { ...chunk.transcript, text: "late" } }, owner.startedAt!);
    expect((await getStoredChunk(env, video.id, 0))?.transcript.text).toBe("first");
    const resume = () => handleResolverTranscription(env, video.id, 0, "", "unused", owner.startedAt!);
    expect((await resume()).status).toBe("finalizing");
    expect((await resume()).status).toBe("finalizing");
    expect(create).toHaveBeenCalledOnce();
    expect(upstream).not.toHaveBeenCalled();
    await expect(markFinalizing(env, video.id, "late", owner)).rejects.toThrow();
    await failVideo(env, video, "late", owner.startedAt);
    expect((await getManifestEntry(env, video.id))?.status).toBe("finalizing");
  });

  it("resumes identical partial summaries only and keeps the original transcription model", async () => {
    const owner = (await claimVideo(env, video)).entry!;
    await putStoredChunk(env, chunk, owner.startedAt!);
    await markFinalizing(env, video.id, "first", owner);
    const prepareParts = (id: string, second = "two") =>
      prepareSummaryInputs(env, video.id, id, video.title, ["one", second]);
    expect(await prepareParts("first")).toEqual([]);
    const partial = { summary: "title", decisions: [], topics: [], tags: [], actionItems: [] };
    await putSummaryOutput(env, video.id, 0, partial, "first");
    await failVideoById(env, video.id, "temporary", "first");
    const changed = { ...env, GROQ_TRANSCRIPTION_MODEL: "model-b" };
    const next = (await claimVideo(changed, video, true)).entry!;
    expect(next.transcriptionModel).toBe("model-a");
    await markFinalizing(env, video.id, "second", next);
    expect(await prepareParts("second")).toEqual([0]);
    await expect(putSummaryOutput(env, video.id, 1, partial, "first")).rejects.toThrow();
    expect(await prepareParts("second", "changed")).toEqual([]);
    await completeVideo(changed, video, "meeting.md", "second");
    expect(await getManifestEntry(env, video.id)).toMatchObject({ status: "completed", transcriptionModel: "model-a" });
    expect((await runPlaylist(env)).eligible).toBe(0);
  });

  it("recognizes hours and does not misinterpret milliseconds as minutes", () => {
    expect(retryDelaySeconds("Try again in 5h14m1.2s.")).toBe(18842);
    expect(retryDelaySeconds("try again in 320ms")).toBe(1);
    expect(retryDelaySeconds("unknown")).toBeUndefined();
  });
});

describe("video event history", () => {
  async function dashboard() {
    const response = await handleDashboardRequest(new Request("https://worker.invalid/dashboard/data", {
      headers: { authorization: "Bearer fixture" },
    }), { ...env, ADMIN_TOKEN: "fixture" });
    expect(response?.status).toBe(200);
    return response!.json<{ revision: string; sectionsHtml: string }>();
  }

  it("records one start per Actions run and keeps history accessible after a reset", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await runPlaylist(env);
    const first = await registerResolverRun(env, ticket, "1234567");
    expect(first?.videoId).toBe(video.id);
    const before = await dashboard();
    vi.setSystemTime(Date.now() + 60_000);
    expect(await registerResolverRun(env, ticket, "1234567")).toEqual(first);
    expect((await dashboard()).revision).toBe(before.revision);
    const owner = (await getManifestEntry(env, video.id))!;
    await failVideo(env, video, "yt-dlp download failed", owner.startedAt);
    expect(await registerResolverRun(env, ticket, "1234567")).toBeUndefined();
    const failed = (await getManifestEntry(env, video.id))!;
    expect(await resetVideo(env, video.id, failed)).toBe(true);
    expect(await resetVideo(env, video.id, failed)).toBe(false);
    const after = await dashboard();
    expect(after.sectionsHtml).toContain('data-group="ready"');
    expect(after.sectionsHtml).toContain('class="history"');
    const { events } = await listVideoEvents(env, video.id);
    expect(events.map(e => e.kind)).toEqual(["reset", "downloadFailed", "resolver", "claimed"]);
    expect(Date.parse(events[1].retryAt!)).toBe(Date.now() + 30 * 60_000);
  });

  it("refreshes a visible summary checkpoint even in the same millisecond and ignores replays", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const owner = (await claimVideo(env, video)).entry!;
    await putStoredChunk(env, chunk, owner.startedAt!);
    await markFinalizing(env, video.id, "primary", owner);
    await prepareSummaryInputs(env, video.id, "primary", video.title, ["one", "two"]);
    const first = await dashboard();
    expect(first.sectionsHtml).toContain("Summary: 0 / 2 saved");
    const partial = { summary: "private checkpoint", decisions: [], topics: [], actionItems: [], tags: [] };
    await putSummaryOutput(env, video.id, 0, partial, "primary");
    const second = await dashboard();
    expect(second.revision).not.toBe(first.revision);
    expect(second.sectionsHtml).toContain("Summary: 1 / 2 saved");
    expect(second.sectionsHtml).not.toContain("private checkpoint");
    vi.setSystemTime(Date.now() + 60_000);
    await putSummaryOutput(env, video.id, 0, partial, "primary");
    expect((await dashboard()).revision).toBe(second.revision);
    await putSummaryOutput(env, video.id, 1, partial, "primary");
    expect((await getManifestEntry(env, video.id))?.updatedAt).toBe(new Date().toISOString());
    expect((await dashboard()).sectionsHtml).toContain("Summary: 2 / 2 saved");
  });

  it("keeps only accepted work through a quota wait, duplicate callbacks, recovery and cleanup", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const first = (await claimVideo(env, video)).entry!;
    const until = await deferVideo(env, video, 90, "[groq-retry-after=90s] private diagnostic", first.startedAt!);
    vi.setSystemTime(Date.parse(until));
    const next = (await claimVideo(env, video)).entry!;
    expect(await failVideo(env, video, "stale failure", first.startedAt)).toBe(false);
    await putStoredChunk(env, chunk, next.startedAt!);
    await putStoredChunk(env, chunk, next.startedAt!);
    await markFinalizing(env, video.id, "primary", next);
    await prepareSummaryInputs(env, video.id, "primary", video.title, ["private input"]);
    const partial = { summary: "private summary", decisions: [], topics: [], actionItems: [], tags: [] };
    await putSummaryOutput(env, video.id, 0, partial, "primary");
    await putSummaryOutput(env, video.id, 0, partial, "primary");
    await completeVideo(env, video, "private-file.md", "primary");
    await completeVideo(env, video, "private-file.md", "primary");
    await cleanupVideoWork(env, video.id);
    const { events } = await listVideoEvents(env, video.id);
    expect(events.map((e) => e.kind)).toEqual(["completed", "summary", "finalizing", "chunk", "claimed", "groqWait", "claimed"]);
    expect(events[1]).toMatchObject({ attempt: 2, part: 1, total: 1 });
    expect(events[3]).toMatchObject({ attempt: 2, part: 1, total: 1 });
    expect(events[5]).toMatchObject({ retryAt: until, attempt: 1 });
    expect(JSON.stringify(events)).not.toMatch(/private|stale|fixture1|first/);
    expect(await getStoredChunk(env, video.id, 0)).toBeNull();
  });

  it("requires dashboard auth and paginates earlier attempts even when a new one starts", async () => {
    const read = (query = "", authorized = true) => handleDashboardRequest(
      new Request(`https://worker.invalid/dashboard/events/${video.id}${query}`, {
        headers: authorized ? { authorization: "Bearer fixture" } : {},
      }), { ...env, ADMIN_TOKEN: "fixture" },
    );
    expect((await read("", false))?.status).toBe(401);
    expect((await read("?before=2x"))?.status).toBe(400);
    expect(await (await read())?.json()).toEqual({ events: [] });
    for (let i = 0; i < 11; i++) {
      const claim = (await claimVideo(env, video, true)).entry!;
      await failVideo(env, video, "yt-dlp cannot download https://private.invalid", claim.startedAt);
    }
    const recent = await (await read())!.json<{ events: { kind: string }[]; before: number }>();
    expect(recent.events).toHaveLength(20);
    expect(recent.events[0].kind).toEqual("downloadFailed");
    await claimVideo(env, video, true);
    const earlier = await (await read(`?before=${recent.before}`))!.json<{ events: { attempt: number }[] }>();
    expect(earlier.events.map((e) => e.attempt)).toEqual([1, 1]);
    expect(earlier).not.toHaveProperty("before");
    expect(JSON.stringify([recent, earlier])).not.toContain("private.invalid");
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each([
    ["Chunk count mismatch: expected=1, actual=2", "action.checkSplit", "splitMismatch"],
    ["Audio duration mismatch: check the split timeline and recording length.", "action.checkDuration", "durationMismatch"],
  ])("pauses automatic retries on %s or a publication conflict until reviewed", async (error, action, kind) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const owner = (await claimVideo(env, video)).entry!;
    await handleResolverCallback(env, {
      videoId: video.id, claimStartedAt: owner.startedAt!, error,
    });
    vi.setSystemTime(Date.now() + 24 * 3600_000);
    expect((await runPlaylist(env)).claimed).toBe(0);
    expect(buildDashboardRow(video, (await loadManifest(env)).manifest).actionKey).toBe(action);
    expect((await listVideoEvents(env, video.id)).events[0]).toMatchObject({ kind, retryAt: null });
    const next = (await claimVideo(env, video, true)).entry!;
    await putStoredChunk(env, chunk, next.startedAt!);
    await markFinalizing(env, video.id, "attempt", next);
    await failVideoById(env, video.id, PUBLICATION_CONFLICT, "attempt");
    vi.setSystemTime(Date.now() + 24 * 3600_000);
    expect((await runPlaylist(env)).claimed).toBe(0);
    expect(buildDashboardRow(video, (await loadManifest(env)).manifest).actionKey).toBe("action.checkFile");
    expect((await listVideoEvents(env, video.id)).events[0]).toMatchObject({ kind: "publicationConflict", retryAt: null });
    expect((await runSingleVideo(env, video.id, true)).dispatched).toEqual([video.id]);
    expect(create).toHaveBeenCalledOnce();
    expect(ticket).toBe("");
  });

  it("rolls back the claim if its history cannot be stored", async () => {
    db.exec("CREATE TEMP TRIGGER block_event BEFORE INSERT ON video_events BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END");
    try {
      await expect(claimVideo(env, video)).rejects.toThrow("storage unavailable");
      expect(await getManifestEntry(env, video.id)).toBeUndefined();
    } finally {
      db.exec("DROP TRIGGER block_event");
    }
  });
});
