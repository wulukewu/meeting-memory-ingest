import type { Env, ScheduledController, WaitUntilContext } from "./types";
import { handleDashboardRequest } from "./dashboard";
import { faviconResponse } from "./favicon";
import { handleMacRequest } from "./mac";
import { getManifestEntry, loadManifest, resetVideo } from "./state";
import {
  handleResolverCallback,
  handleResolverTranscription,
  recoverFinalization,
  runPlaylist,
  runSingleVideo,
} from "./pipeline";
import { jsonResponse } from "./util";
import { getFinalizationProgress } from "./work-store";
import { getResolverJob, isGitHubRunId, isResolverJobToken, registerResolverRun } from "./resolver-job";

export { FinalizeMeetingWorkflow } from "./finalize-workflow";

const PIPELINE_VERSION = "d1-workers-ai-v1.8+dashboard-v1.5+favicon-v1+mac-v1";

function isAdmin(request: Request, env: Env): boolean {
  const auth = request.headers.get("authorization");
  return Boolean(env.ADMIN_TOKEN && auth === `Bearer ${env.ADMIN_TOKEN}`);
}

function configStatus(env: Env) {
  const requiredSecrets = [
    "GROQ_API_KEY",
    "YOUTUBE_CLIENT_ID",
    "YOUTUBE_CLIENT_SECRET",
    "YOUTUBE_REFRESH_TOKEN",
    "GITHUB_TOKEN",
    "ADMIN_TOKEN",
    "RESOLVER_GITHUB_TOKEN",
  ] as const;
  const missingSecrets = requiredSecrets.filter((key) => !env[key]);
  const missingVars = [
    ...(env.YOUTUBE_PLAYLIST_ID ? [] : ["YOUTUBE_PLAYLIST_ID"]),
    ...(env.WORKER_PUBLIC_URL ? [] : ["WORKER_PUBLIC_URL"]),
  ];
  const missingBindings = [
    ...(env.QUEUE_DB ? [] : ["QUEUE_DB"]),
    ...(env.FINALIZE_WORKFLOW ? [] : ["FINALIZE_WORKFLOW"]),
    ...(env.AI ? [] : ["AI"]),
  ];
  return {
    configured: missingSecrets.length === 0 && missingVars.length === 0 && missingBindings.length === 0,
    missingSecrets,
    missingVars,
    missingBindings,
  };
}

function configError(env: Env): Response | null {
  const status = configStatus(env);
  return status.configured ? null : jsonResponse({ error: "service is not fully configured", ...status }, 503);
}

async function handleFetch(request: Request, env: Env, ctx: WaitUntilContext): Promise<Response> {
  const url = new URL(request.url);

  if (url.pathname.startsWith("/mac/v1/")) {
    const response = handleMacRequest(request, env, url.pathname);
    // 即使客戶端在末段入庫後斷線，也讓建立 Workflow 的請求跑完。
    if (url.pathname === "/mac/v1/chunk") ctx.waitUntil(response);
    return response;
  }

  if (request.method === "GET" && (url.pathname === "/favicon.svg" || url.pathname === "/favicon.ico")) {
    return faviconResponse();
  }

  if (request.method === "GET" && url.pathname === "/health") {
    return jsonResponse({ ok: true, service: "meeting-memory-ingest", pipelineVersion: PIPELINE_VERSION, ...configStatus(env) });
  }

  const dashboard = await handleDashboardRequest(request, env);
  if (dashboard) return dashboard;

  if (!isAdmin(request, env)) return jsonResponse({ error: "unauthorized" }, 401);

  if (request.method === "GET" && url.pathname === "/status") {
    const { manifest } = await loadManifest(env);
    const baseEntries = Object.entries(manifest.videos)
      .sort(([, a], [, b]) => Date.parse(b.completedAt || b.failedAt || b.startedAt || "1970-01-01") - Date.parse(a.completedAt || a.failedAt || a.startedAt || "1970-01-01"))
      .slice(0, 25)
      .map(([videoId, value]) => ({ videoId, ...value }));

    const entries = await Promise.all(
      baseEntries.map(async (entry) => {
        if (entry.status !== "finalizing" || !entry.finalizationId) return entry;
        try {
          const [instance, finalizationProgress] = await Promise.all([
            env.FINALIZE_WORKFLOW.get(entry.finalizationId),
            getFinalizationProgress(env, entry.videoId),
          ]);
          return { ...entry, finalizationProgress, workflowStatus: await instance.status() };
        } catch (error) {
          return {
            ...entry,
            workflowStatus: {
              status: "unknown",
              error: { message: error instanceof Error ? error.message : String(error) },
            },
          };
        }
      }),
    );

    return jsonResponse({ pipelineVersion: PIPELINE_VERSION, ...configStatus(env), manifestUpdatedAt: manifest.updatedAt, recent: entries });
  }

  const notConfigured = configError(env);
  if (notConfigured) return notConfigured;

  if (request.method === "POST" && url.pathname.startsWith("/admin/reset-runtime/")) {
    const videoId = url.pathname.slice("/admin/reset-runtime/".length).trim();
    if (!/^[A-Za-z0-9_-]{6,20}$/.test(videoId)) {
      return jsonResponse({ error: "invalid video id" }, 400);
    }

    const existing = await getManifestEntry(env, videoId);
    if (!existing) return jsonResponse({ videoId, reset: false, reason: "not tracked" });
    if (existing.status === "completed" || existing.status === "processing" || existing.status === "finalizing") {
      return jsonResponse(
        {
          error: "runtime reset only applies to inactive failed/waiting entries",
          videoId,
          status: existing.status,
        },
        409,
      );
    }

    return jsonResponse({ videoId, reset: await resetVideo(env, videoId, existing) });
  }

  if (request.method === "POST" && url.pathname === "/admin/workers-ai-smoke") {
    const model = env.SUMMARY_MODEL || "@cf/zai-org/glm-4.7-flash";
    const startedAt = Date.now();
    const result = await env.AI.run(model, {
      messages: [
        {
          role: "user",
          content: '只輸出有效 JSON：{"ok":true,"provider":"workers-ai"}',
        },
      ],
      temperature: 0,
      max_completion_tokens: 80,
      response_format: { type: "json_object" },
      chat_template_kwargs: { enable_thinking: false },
    });
    return jsonResponse({
      ok: true,
      model,
      elapsedMs: Date.now() - startedAt,
      result,
    });
  }

  if (request.method === "POST" && url.pathname.startsWith("/admin/recover-finalization/")) {
    const videoId = url.pathname.slice("/admin/recover-finalization/".length).trim();
    if (!/^[A-Za-z0-9_-]{6,20}$/.test(videoId)) {
      return jsonResponse({ error: "invalid video id" }, 400);
    }
    return jsonResponse(await recoverFinalization(env, videoId));
  }

  if (request.method === "POST" && url.pathname.startsWith("/resolver/job/")) {
    const token = url.pathname.slice("/resolver/job/".length).trim();
    if (!isResolverJobToken(token)) return jsonResponse({ error: "invalid resolver job token" }, 400);
    const job = await getResolverJob(env, token);
    if (!job) return jsonResponse({ error: "resolver job is expired or no longer active" }, 410);
    return jsonResponse(job);
  }

  if (request.method === "POST" && url.pathname === "/resolver/run") {
    let payload: { resolverJobToken?: unknown; runId?: unknown };
    try {
      payload = (await request.json()) as { resolverJobToken?: unknown; runId?: unknown };
    } catch {
      return jsonResponse({ error: "invalid JSON body" }, 400);
    }

    const token = typeof payload.resolverJobToken === "string" ? payload.resolverJobToken.trim() : "";
    const runId = typeof payload.runId === "string" ? payload.runId.trim() : "";
    if (!isResolverJobToken(token)) return jsonResponse({ error: "invalid resolver job token" }, 400);
    if (!isGitHubRunId(runId)) return jsonResponse({ error: "invalid GitHub Actions run id" }, 400);

    const registered = await registerResolverRun(env, token, runId);
    if (!registered) return jsonResponse({ error: "resolver job is expired or no longer active" }, 410);
    return jsonResponse({ registered: true, runId: registered.runId, runUrl: registered.runUrl });
  }

  if (request.method === "POST" && url.pathname === "/resolver/transcribe") {
    const videoId = request.headers.get("x-video-id")?.trim() || "";
    if (!/^[A-Za-z0-9_-]{6,20}$/.test(videoId)) return jsonResponse({ error: "invalid or missing x-video-id" }, 400);
    const job = await getResolverJob(env, request.headers.get("x-resolver-job-token") || "");
    if (!job || job.videoId !== videoId) return jsonResponse({ error: "resolver job is expired or no longer active" }, 410);
    const index = request.headers.get("x-chunk-index") || "";
    if (!/^(0|[1-9]\d*)$/.test(index)) return jsonResponse({ error: "invalid x-chunk-index" }, 400);
    const chunkIndex = Number(index);
    const contentType = request.headers.get("content-type") || "";
    if (!contentType.toLowerCase().startsWith("multipart/form-data;")) {
      return jsonResponse({ error: "resolver transcription upload must use multipart/form-data" }, 415);
    }
    if (!request.body) return jsonResponse({ error: "missing transcription upload body" }, 400);

    const result = await handleResolverTranscription(env, videoId, chunkIndex, request.body, contentType, job.claimStartedAt);
    const status = result.status === "failed" ? 500 : result.status === "deferred" ? 202 : 200;
    return jsonResponse(result, status);
  }

  if (request.method === "POST" && url.pathname === "/resolver/callback") {
    const payload = (await request.json()) as {
      videoId?: string;
      audioUrl?: string;
      error?: string;
      errorCode?: string;
      retryAfterSeconds?: number;
    };
    if (!payload.videoId) return jsonResponse({ error: "missing videoId" }, 400);
    const job = await getResolverJob(env, request.headers.get("x-resolver-job-token") || "");
    if (!job || job.videoId !== payload.videoId) return jsonResponse({ error: "resolver job is expired or no longer active" }, 410);
    const result = await handleResolverCallback(env, {
      videoId: payload.videoId,
      claimStartedAt: job.claimStartedAt,
      ...(payload.audioUrl ? { audioUrl: payload.audioUrl } : {}),
      ...(payload.error ? { error: payload.error } : {}),
      ...(payload.errorCode ? { errorCode: payload.errorCode } : {}),
      ...(Number.isFinite(payload.retryAfterSeconds) ? { retryAfterSeconds: payload.retryAfterSeconds } : {}),
    });
    return jsonResponse(result);
  }

  if (request.method === "POST" && url.pathname === "/run") {
    if (url.searchParams.get("wait") === "1") return jsonResponse(await runPlaylist(env, "manual"));
    ctx.waitUntil(runPlaylist(env, "manual").then(console.log).catch(console.error));
    return jsonResponse({ accepted: true }, 202);
  }

  if (request.method === "POST" && url.pathname.startsWith("/retry/")) {
    const videoId = url.pathname.slice("/retry/".length).trim();
    if (!/^[A-Za-z0-9_-]{6,20}$/.test(videoId)) return jsonResponse({ error: "invalid video id" }, 400);

    const existing = await getManifestEntry(env, videoId);
    if (existing?.status === "processing" || existing?.status === "finalizing") {
      return jsonResponse(
        { error: "video is already active; retry did not reset the active claim", videoId, status: existing.status },
        409,
      );
    }
    if (existing?.status === "completed") {
      return jsonResponse(
        { error: "video is already completed; retry only applies to failed, waiting, or untracked videos", videoId, status: existing.status, path: existing.path },
        409,
      );
    }
    if (url.searchParams.get("wait") === "1") return jsonResponse(await runSingleVideo(env, videoId, true));
    ctx.waitUntil(runSingleVideo(env, videoId, true).then(console.log).catch(console.error));
    return jsonResponse({ accepted: true, videoId }, 202);
  }

  if (request.method === "POST" && url.pathname.startsWith("/process/")) {
    const videoId = url.pathname.slice("/process/".length).trim();
    if (!/^[A-Za-z0-9_-]{6,20}$/.test(videoId)) return jsonResponse({ error: "invalid video id" }, 400);
    if (url.searchParams.get("wait") === "1") return jsonResponse(await runSingleVideo(env, videoId));
    ctx.waitUntil(runSingleVideo(env, videoId).then(console.log).catch(console.error));
    return jsonResponse({ accepted: true, videoId }, 202);
  }

  return jsonResponse({ error: "not found" }, 404);
}

export default {
  fetch(request: Request, env: Env, ctx: WaitUntilContext): Promise<Response> {
    return handleFetch(request, env, ctx).catch((error) => {
      console.error(error);
      return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 500);
    });
  },

  scheduled(_controller: ScheduledController, env: Env, ctx: WaitUntilContext): void {
    const status = configStatus(env);
    if (!status.configured) {
      console.warn("scheduled ingest skipped: service is not fully configured", JSON.stringify(status));
      return;
    }
    ctx.waitUntil(
      runPlaylist(env, "cron")
        .then((result) => console.log("scheduled ingest", JSON.stringify(result)))
        .catch((error) => console.error("scheduled ingest failed", error)),
    );
  },
};
