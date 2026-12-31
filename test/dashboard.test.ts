import { describe, expect, it } from "vitest";
import { buildDashboardRow, renderDashboard } from "../src/dashboard";
import type { Env, Manifest, VideoRecord } from "../src/types";

function video(privacyStatus: string): VideoRecord {
  return {
    id: "O7TSkeebTNk",
    title: "Meeting",
    description: "",
    publishedAt: "2026-09-12T00:00:00Z",
    privacyStatus,
    durationSeconds: 3600,
  };
}

function manifest(status?: "processing" | "waiting" | "finalizing" | "completed" | "failed"): Manifest {
  return {
    version: 1,
    updatedAt: "2026-09-15T00:00:00Z",
    videos: status
      ? {
          O7TSkeebTNk: {
            status,
            title: "Meeting",
            youtubeUrl: "https://youtu.be/O7TSkeebTNk",
            attempts: 1,
            ...(status === "completed" ? { completedAt: "2026-09-15T00:00:00Z", path: "reference/test.md" } : {}),
          },
        }
      : {},
  };
}

describe("dashboard status mapping", () => {
  it.each(["private", "unlisted", "public"])("keeps a completed %s video in Library without cleanup", (privacy) => {
    const current = manifest("completed");
    const row = buildDashboardRow(video(privacy), current);
    expect(row.group).toBe("library");
    expect(row.actionHint).not.toContain("移出");
    const html = renderDashboard({} as Env, [row], current);
    expect(html).toContain('data-section="library" data-groups="library" hidden');
    expect(html).toContain(`data-group="library" data-privacy="${privacy}"`);
    expect(html).toContain('id="attention-title">No action needed');
    expect(html).toContain('data-filter-target="library"><b>1</b>');
    expect(html).toContain(`data-filter-target="private"><b>${privacy === "private" ? 1 : 0}</b>`);
    expect(html).toContain('reference/test.md"');
    expect(html).not.toContain("cleanup");
  });

  it("shows an untracked unlisted video as ready", () => {
    const row = buildDashboardRow(video("unlisted"), manifest());
    expect(row.group).toBe("ready");
    expect(row.statusLabel).toBe("待處理");
  });

  it("shows an untracked private video as not queued", () => {
    const row = buildDashboardRow(video("private"), manifest());
    expect(row.group).toBe("private");
  });

  it("excludes untracked public videos from the queue count and priority controls", () => {
    const current = manifest();
    const row = buildDashboardRow(video("public"), current);
    const html = renderDashboard({} as Env, [row], current);
    expect(row.group).toBe("untracked");
    expect(html).toContain('data-filter-target="ready"><b>0</b>');
    expect(html).not.toMatch(/<article\b[^>]*data-queueable="true"/);
  });

  it("pauses a private failure even when its original error was a YouTube block", () => {
    const current = manifest("failed");
    Object.assign(current.videos.O7TSkeebTNk, {
      failedAt: "2026-09-15T06:11:00Z",
      lastError: "youtube_bot_blocked: <blocked>",
    });
    const row = buildDashboardRow(video("private"), current);
    expect(row.needsManualAction).toBe(true);
    expect(row.actionHint).toContain("Unlisted");
    expect(row.actionHint).not.toContain("自動");
    const html = renderDashboard({} as Env, [row], current);
    expect(html).toContain('id="attention-title">Retries paused: 1');
    expect(html).toContain("youtube_bot_blocked: &lt;blocked&gt;");
    expect(html).not.toContain('data-retry-video="');
    expect(html).not.toContain('data-retry-at="');
    const unlisted = renderDashboard({} as Env, [buildDashboardRow(video("unlisted"), current)], current);
    expect(unlisted).toContain('data-retry-video="O7TSkeebTNk"');
    expect(unlisted).toContain('data-retry-at="2026-09-15T06:41:00.000Z"');
  });

  it("shows the actual update separately from the next retry window", () => {
    const current = manifest("waiting");
    Object.assign(current.videos.O7TSkeebTNk, {
      startedAt: "2026-09-15T01:00:00Z",
      updatedAt: "2026-09-15T06:11:00Z",
      retryAfterAt: "2026-09-15T08:30:00Z",
    });
    const html = renderDashboard({} as Env, [buildDashboardRow(video("unlisted"), current)], current);
    expect(html).toMatch(/data-i18n="card.updated">Updated<\/span><strong>[^<]*14:11<\/strong>/);
    expect(html).toContain('data-retry-at="2026-09-15T08:30:00Z"');
    expect(html).toContain("Recent video statuses");
  });

  it("renders usable queue priority controls for pending unlisted videos", () => {
    const currentManifest = manifest();
    const row = buildDashboardRow(video("unlisted"), currentManifest);
    const env = {
      YOUTUBE_PLAYLIST_ID: "playlist",
      AI_MEMORY_OWNER: "wulukewu",
      AI_MEMORY_REPO: "ai-memory",
      AI_MEMORY_BRANCH: "main",
    } as Env;

    const html = renderDashboard(env, [row], currentManifest);
    expect(html).toContain('data-queueable="true"');
    expect(html).toContain('class="queue-priority"');
    expect(html).toContain('data-queue-drag');
    expect(html).toContain('data-process-next="O7TSkeebTNk"');
    expect(html).toContain("Next up");
    expect(html).toContain("Process next");
    expect(html).toContain('class="state-cluster"');
    expect(html).not.toContain('class="queue-tools"');
    expect(html.indexOf('class="queue-priority"')).toBeLessThan(html.indexOf('class="status-grid"'));
    expect(html).toContain("@media(max-width:620px){.state-cluster");
  });

  it("renders the current GitHub Actions run as an inline diagnostic link while processing", () => {
    const currentManifest = manifest("processing");
    currentManifest.videos.O7TSkeebTNk.resolverRunId = "36522750376";
    currentManifest.videos.O7TSkeebTNk.resolverRunUrl =
      "https://github.com/wulukewu/meeting-memory-ingest/actions/runs/36522750376";
    const row = buildDashboardRow(video("unlisted"), currentManifest);
    const env = {
      YOUTUBE_PLAYLIST_ID: "playlist",
      AI_MEMORY_OWNER: "wulukewu",
      AI_MEMORY_REPO: "ai-memory",
      AI_MEMORY_BRANCH: "main",
    } as Env;

    const html = renderDashboard(env, [row], currentManifest);
    expect(html).toContain('class="run-link"');
    expect(html).toContain("https://github.com/wulukewu/meeting-memory-ingest/actions/runs/36522750376");
    expect(html).toContain("View run");
  });

  it("shows a failed resolver run but does not mislabel a finalization-stage failure", () => {
    const env = {
      YOUTUBE_PLAYLIST_ID: "playlist",
      AI_MEMORY_OWNER: "wulukewu",
      AI_MEMORY_REPO: "ai-memory",
      AI_MEMORY_BRANCH: "main",
    } as Env;
    const resolverFailure = manifest("failed");
    Object.assign(resolverFailure.videos.O7TSkeebTNk, {
      totalChunks: 2,
      completedChunks: [],
      resolverRunId: "36522750376",
      resolverRunUrl: "https://github.com/wulukewu/meeting-memory-ingest/actions/runs/36522750376",
    });
    const resolverHtml = renderDashboard(env, [buildDashboardRow(video("unlisted"), resolverFailure)], resolverFailure);
    expect(resolverHtml).toContain('class="run-link failed"');
    expect(resolverHtml).toContain("Failed run");

    const finalizationFailure = manifest("failed");
    Object.assign(finalizationFailure.videos.O7TSkeebTNk, {
      totalChunks: 1,
      completedChunks: [0],
      resolverRunId: "36522750376",
      resolverRunUrl: "https://github.com/wulukewu/meeting-memory-ingest/actions/runs/36522750376",
    });
    const finalizationHtml = renderDashboard(env, [buildDashboardRow(video("unlisted"), finalizationFailure)], finalizationFailure);
    expect(finalizationHtml).not.toContain('class="run-link');
  });

  it("shows durable finalization as active without asking for a retry", () => {
    const row = buildDashboardRow(video("unlisted"), manifest("finalizing"));
    expect(row.group).toBe("processing");
    expect(row.statusLabel).toBe("整理摘要中");
  });

  it("preserves manifest waiting state even if video remains unlisted", () => {
    const row = buildDashboardRow(video("unlisted"), manifest("waiting"));
    expect(row.group).toBe("waiting");
    expect(row.actionHint).toContain("自動續跑");
  });
});
