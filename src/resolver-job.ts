import { DEFAULT_TRANSCRIPTION_CHUNK_SECONDS } from "./chunks";
import type { Env, ManifestEntry } from "./types";
import { ensureStateSchema, getManifestEntry, setResolverRunMetadata } from "./state";
import { parsePositiveInt } from "./util";

const RESOLVER_JOB_PREFIX = "resolver_job:";
const RESOLVER_JOB_VERSION = 1;

type StoredResolverJob = {
  version: typeof RESOLVER_JOB_VERSION;
  videoId: string;
  claimStartedAt: string;
  expiresAt: string;
};

export type ResolverJob = {
  videoId: string;
  claimStartedAt: string;
  transcriptionModel: string;
  startChunkIndex: number;
  expectedTotalChunks: number | null;
  expectedDurationSeconds: number | null;
  chunkSeconds: number;
  expiresAt: string;
};

export function isResolverJobToken(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

export function isGitHubRunId(value: string): boolean {
  return /^[1-9][0-9]{5,20}$/.test(value);
}

export function resolverRunUrl(env: Pick<Env, "RESOLVER_GITHUB_OWNER" | "RESOLVER_GITHUB_REPO">, runId: string): string {
  if (!isGitHubRunId(runId)) throw new Error("invalid GitHub Actions run id");
  const owner = env.RESOLVER_GITHUB_OWNER.trim();
  const repo = env.RESOLVER_GITHUB_REPO.trim();
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error("invalid resolver GitHub repository");
  }
  return `https://github.com/${owner}/${repo}/actions/runs/${runId}`;
}

export async function registerResolverRun(
  env: Env,
  token: string,
  runId: string,
): Promise<{ videoId: string; runId: string; runUrl: string } | undefined> {
  if (!isResolverJobToken(token) || !isGitHubRunId(runId)) return undefined;
  const job = await getResolverJob(env, token);
  if (!job) return undefined;
  const runUrl = resolverRunUrl(env, runId);
  await setResolverRunMetadata(env, job.videoId, job.claimStartedAt, runId, runUrl);
  return { videoId: job.videoId, runId, runUrl };
}

function resolverJobKey(token: string): string {
  return `${RESOLVER_JOB_PREFIX}${token}`;
}

function publicWorkerUrl(env: Env): string {
  return env.WORKER_PUBLIC_URL.replace(/\/$/, "");
}

export function resolverWorkerUrl(env: Env): string {
  return publicWorkerUrl(env);
}

export async function createResolverJobTicket(
  env: Env,
  videoId: string,
  entry: ManifestEntry,
): Promise<{ token: string; expiresAt: string }> {
  if (!entry.startedAt) throw new Error(`resolver claim for ${videoId} has no startedAt`);

  await ensureStateSchema(env);

  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const leaseMinutes = parsePositiveInt(env.PROCESSING_LEASE_MINUTES, 90);
  const ttlMinutes = Math.max(30, leaseMinutes + 15);
  const expiresAt = new Date(now + ttlMinutes * 60_000).toISOString();
  const token = crypto.randomUUID();

  const stored: StoredResolverJob = {
    version: RESOLVER_JOB_VERSION,
    videoId,
    claimStartedAt: entry.startedAt,
    expiresAt,
  };

  const staleCutoff = new Date(now - 24 * 60 * 60_000).toISOString();
  await env.QUEUE_DB.batch([
    env.QUEUE_DB.prepare(
      "DELETE FROM runtime_meta WHERE key LIKE 'resolver_job:%' AND updated_at < ?",
    ).bind(staleCutoff),
    env.QUEUE_DB.prepare(
      "INSERT OR REPLACE INTO runtime_meta (key,value,updated_at) VALUES (?,?,?)",
    ).bind(resolverJobKey(token), JSON.stringify(stored), nowIso),
  ]);

  return { token, expiresAt };
}

export async function deleteResolverJobTicket(env: Env, token: string): Promise<void> {
  if (!isResolverJobToken(token)) return;
  await ensureStateSchema(env);
  await env.QUEUE_DB.prepare("DELETE FROM runtime_meta WHERE key = ?")
    .bind(resolverJobKey(token))
    .run();
}

export async function getResolverJob(
  env: Env,
  token: string,
  now = Date.now(),
): Promise<ResolverJob | undefined> {
  if (!isResolverJobToken(token)) return undefined;

  await ensureStateSchema(env);
  const row = await env.QUEUE_DB.prepare(
    "SELECT value FROM runtime_meta WHERE key = ?",
  ).bind(resolverJobKey(token)).first<{ value: string }>();
  if (!row) return undefined;

  let stored: StoredResolverJob;
  try {
    stored = JSON.parse(row.value) as StoredResolverJob;
  } catch {
    return undefined;
  }

  if (
    stored.version !== RESOLVER_JOB_VERSION ||
    !stored.videoId ||
    !stored.claimStartedAt ||
    !stored.expiresAt ||
    !(Date.parse(stored.expiresAt) > now) ||
    !(Date.parse(stored.claimStartedAt) + parsePositiveInt(env.PROCESSING_LEASE_MINUTES, 90) * 60_000 > now)
  ) {
    return undefined;
  }

  const entry = await getManifestEntry(env, stored.videoId);
  if (
    !entry ||
    entry.mac ||
    entry.status !== "processing" ||
    entry.startedAt !== stored.claimStartedAt
  ) {
    return undefined;
  }

  return {
    videoId: stored.videoId,
    claimStartedAt: stored.claimStartedAt,
    transcriptionModel: entry.transcriptionModel || env.GROQ_TRANSCRIPTION_MODEL || "whisper-large-v3",
    startChunkIndex: entry.nextChunkIndex ?? 0,
    // 不從下載到的音訊反推預期長度，缺欄位時由 Actions 回報並停止。
    expectedTotalChunks: entry.totalChunks ?? null,
    expectedDurationSeconds: entry.durationSeconds ?? null,
    chunkSeconds: entry.chunkSeconds || parsePositiveInt(env.TRANSCRIPTION_CHUNK_SECONDS, DEFAULT_TRANSCRIPTION_CHUNK_SECONDS),
    expiresAt: stored.expiresAt,
  };
}
