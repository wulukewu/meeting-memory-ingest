import type { Env } from "./types";
import { getManifestEntry, PUBLICATION_CONFLICT } from "./state";
import { base64ToUtf8, truncate, utf8ToBase64 } from "./util";

const API_ROOT = "https://api.github.com";
const AI_MEMORY_AUTOMATION_IDENTITY = {
  name: "wulukewu",
  email: "luke@ai-memory.local",
};

interface ContentFile {
  sha: string;
  content?: string;
  encoding?: string;
}

function repoPath(env: Env, path: string): string {
  return `/repos/${encodeURIComponent(env.AI_MEMORY_OWNER)}/${encodeURIComponent(env.AI_MEMORY_REPO)}/contents/${path
    .split("/")
    .map(encodeURIComponent)
    .join("/")}`;
}

async function githubFetch(env: Env, path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${API_ROOT}${path}`, {
    ...init,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${env.GITHUB_TOKEN}`,
      "x-github-api-version": "2022-11-28",
      "user-agent": "meeting-memory-ingest",
      ...(init.headers || {}),
    },
  });
}

async function readBlobBySha(env: Env, sha: string): Promise<string> {
  const owner = encodeURIComponent(env.AI_MEMORY_OWNER);
  const repo = encodeURIComponent(env.AI_MEMORY_REPO);
  const response = await githubFetch(env, `/repos/${owner}/${repo}/git/blobs/${encodeURIComponent(sha)}`);
  if (!response.ok) throw new Error(`GitHub blob read failed (${response.status}): ${truncate(await response.text(), 600)}`);
  const payload = (await response.json()) as { content?: string; encoding?: string };
  if (payload.encoding !== "base64" || !payload.content) {
    throw new Error("GitHub blob returned unsupported content payload");
  }
  return base64ToUtf8(payload.content);
}

export async function getTextFile(env: Env, path: string): Promise<{ text: string; sha: string } | null> {
  const url = `${repoPath(env, path)}?ref=${encodeURIComponent(env.AI_MEMORY_BRANCH)}`;
  const response = await githubFetch(env, url);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`GitHub read ${path} failed (${response.status}): ${truncate(await response.text(), 600)}`);
  const payload = (await response.json()) as ContentFile;
  if (!payload.sha) throw new Error(`GitHub read ${path} returned no blob SHA`);

  if (payload.encoding === "base64" && payload.content) {
    return { text: base64ToUtf8(payload.content), sha: payload.sha };
  }

  // GitHub Contents API stops returning inline base64 content for files >1 MiB.
  // Fall back to the Git Data API so large durable Markdown remains readable.
  return { text: await readBlobBySha(env, payload.sha), sha: payload.sha };
}

async function createTextFile(
  env: Env,
  path: string,
  text: string,
  message: string,
): Promise<string> {
  const response = await githubFetch(env, repoPath(env, path), {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      message,
      content: utf8ToBase64(text),
      branch: env.AI_MEMORY_BRANCH,
      author: AI_MEMORY_AUTOMATION_IDENTITY,
      committer: AI_MEMORY_AUTOMATION_IDENTITY,
    }),
  });
  if (!response.ok) throw new Error(`GitHub write ${path} failed (${response.status}): ${truncate(await response.text(), 600)}`);
  const payload = (await response.json()) as { content?: { sha?: string } };
  return payload.content?.sha || "";
}

export async function publishFinalMarkdown(
  env: Env, proposedPath: string, markdown: string, videoId: string, workflowId: string,
): Promise<string> {
  // 重試產生的摘要標題可能不同。第一次發布前先固定位置，避免一部影片有兩份成品。
  const reservation = await env.QUEUE_DB.prepare(
    `UPDATE videos SET path=COALESCE(path, ?)
     WHERE video_id=? AND status='finalizing' AND finalization_id=? RETURNING path`,
  ).bind(proposedPath, videoId, workflowId).first<{ path: string }>();
  if (!reservation?.path) throw new Error("publication superseded");
  const { path } = reservation;
  const current = await getTextFile(env, path);
  const owner = await getManifestEntry(env, videoId);
  if (owner?.status !== "finalizing" || owner.finalizationId !== workflowId || owner.path !== path) {
    throw new Error("publication superseded");
  }
  if (current) {
    if (current.text !== markdown) throw new Error(`${PUBLICATION_CONFLICT} existing meeting differs; review before publishing`);
    return path;
  }
  // 不提供 sha：即使別的工作在讀取後先建立檔案，GitHub 也不會覆寫。
  const sha = await createTextFile(env, path, markdown, `feat(meetings): ingest ${videoId}`);
  if (!sha) throw new Error("GitHub did not confirm the published file");
  return path;
}
