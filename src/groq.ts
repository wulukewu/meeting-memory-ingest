import type { Env, MeetingSummary, TranscriptResult, TranscriptSegment, VideoRecord } from "./types";
import { toTaiwanTraditional } from "./traditional";
import { summaryEvidence, summaryLines } from "./transcript-quality";
import {
  errorMessage,
  formatTimestamp,
  inferCategoryFromTitle,
  parseBoolean,
  sleep,
  truncate,
} from "./util";

const GROQ_ROOT = "https://api.groq.com/openai/v1";

export class GroqRateLimitError extends Error {
  readonly retryAfterSeconds: number;

  constructor(message: string, retryAfterSeconds: number) {
    super(`[groq-retry-after=${Math.max(1, Math.ceil(retryAfterSeconds))}s] ${message}`);
    this.name = "GroqRateLimitError";
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export function retryDelaySeconds(body: string): number | undefined {
  const match = body.match(/try again in\s+(?:(\d+(?:\.\d+)?)h)?\s*(?:(\d+(?:\.\d+)?)m(?!s))?\s*(?:(\d+(?:\.\d+)?)s)?\s*(?:(\d+(?:\.\d+)?)ms)?/i);
  if (!match) return;
  const total = Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60
    + Number(match[3] || 0) + Number(match[4] || 0) / 1000;
  if (Number.isFinite(total) && total > 0) return Math.ceil(total);
}

function parseRetryAfterSeconds(response: Response, body: string): number {
  const raw = response.headers.get("retry-after");
  if (raw) {
    const seconds = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : (Date.parse(raw) - Date.now()) / 1000;
    if (Number.isFinite(seconds) && seconds > 0) return Math.ceil(seconds);
  }
  const delay = retryDelaySeconds(body);
  if (delay) return delay;
  return 30 * 60;
}

async function groqFetch(env: Env, path: string, init: RequestInit, maxAttempts = 4): Promise<Response> {
  let lastError = "unknown Groq error";
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const response = await fetch(`${GROQ_ROOT}/${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${env.GROQ_API_KEY}`,
        ...(init.headers || {}),
      },
    });
    if (response.ok) return response;

    const body = await response.text();
    lastError = `Groq ${path} failed (${response.status}): ${truncate(body, 1200)}`;
    if (response.status !== 429) throw new Error(lastError);

    const retrySeconds = parseRetryAfterSeconds(response, body);
    if (attempt === maxAttempts) throw new GroqRateLimitError(lastError, retrySeconds);
    await sleep(Math.min(Math.max(retrySeconds, 1), 75) * 1000);
  }
  throw new Error(lastError);
}

function normalizeTranscript(raw: {
  text?: string;
  language?: string;
  duration?: number;
  segments?: Array<{
    id?: number;
    start?: number;
    end?: number;
    text?: string;
    avg_logprob?: number;
    no_speech_prob?: number;
    compression_ratio?: number;
  }>;
}): TranscriptResult {
  const rawSegments = raw.segments || [];
  const segments: TranscriptSegment[] = rawSegments
    .filter((segment) => typeof segment.start === "number" && typeof segment.end === "number" && segment.text)
    .map((segment) => ({
      id: segment.id,
      start: segment.start || 0,
      end: segment.end || 0,
      text: toTaiwanTraditional((segment.text || "").trim()),
      avgLogprob: segment.avg_logprob,
      noSpeechProb: segment.no_speech_prob,
      compressionRatio: segment.compression_ratio,
    }))
    .filter((segment) => segment.noSpeechProb == null || segment.noSpeechProb < 0.8);

  if (!raw.text && rawSegments.length === 0) throw new Error("Groq returned an empty transcript");
  return {
    text:
      rawSegments.length > 0
        ? segments.map((segment) => segment.text).join(" ")
        : toTaiwanTraditional(raw.text || ""),
    language: raw.language,
    duration: raw.duration,
    segments,
  };
}

export async function transcribeAudioUrl(
  env: Env,
  audioUrl: string,
  _video: VideoRecord,
): Promise<TranscriptResult> {
  const form = new FormData();
  form.set("url", audioUrl);
  form.set("model", env.GROQ_TRANSCRIPTION_MODEL || "whisper-large-v3");
  form.set("response_format", "verbose_json");
  form.append("timestamp_granularities[]", "segment");
  form.set("language", "zh");
  form.set("temperature", "0");

  const response = await groqFetch(env, "audio/transcriptions", { method: "POST", body: form }, 3);
  return normalizeTranscript(await response.json());
}

export async function transcribeAudioUpload(
  env: Env,
  body: BodyInit,
  contentType: string,
): Promise<TranscriptResult> {
  if (!contentType.toLowerCase().startsWith("multipart/form-data;")) {
    throw new Error("resolver transcription upload must use multipart/form-data");
  }

  const response = await groqFetch(
    env,
    "audio/transcriptions",
    {
      method: "POST",
      headers: { "content-type": contentType },
      body,
    },
    1,
  );
  return normalizeTranscript(await response.json());
}

export interface PartialSummary {
  summary: string;
  decisions: string[];
  actionItems: Array<{ owner?: string; task: string }>;
  topics: Array<{ timestamp?: string; topic: string }>;
  tags: string[];
}

async function chatJson<T>(
  env: Env,
  instructions: string,
  user: string,
  maxTokens = 1600,
): Promise<T> {
  const model = env.SUMMARY_MODEL || "@cf/zai-org/glm-4.7-flash";
  const payload = (await env.AI.run(model, {
    temperature: 0.1,
    max_completion_tokens: maxTokens,
    response_format: { type: "json_object" },
    chat_template_kwargs: { enable_thinking: false },
    messages: [
      {
        role: "user",
        content: `${instructions}\n\n${user}`,
      },
    ],
  })) as {
    choices?: Array<{
      finish_reason?: string | null;
      message?: { content?: string | null };
    }>;
    response?: string;
  };

  const choice = payload.choices?.[0];
  const content = choice?.message?.content || payload.response;
  if (!content) throw new Error(`Workers AI summary model ${model} returned no content`);
  if (choice?.finish_reason === "length") {
    throw new Error(
      `Workers AI summary model ${model} hit the completion token limit (${maxTokens})`,
    );
  }
  try {
    return JSON.parse(content) as T;
  } catch (error) {
    throw new Error(
      `Workers AI summary JSON parse failed: ${errorMessage(error)}; output=${truncate(content, 800)}`,
    );
  }
}

function normalizePartial(value: Partial<PartialSummary>): PartialSummary {
  // 模型若照抄檢核標記，不讓它變成決議、待辦或主題。
  const unmarked = (x: unknown): x is string => typeof x === "string" && !/\[\?×(?:\d+|次數)\]/.test(x);
  return {
    summary: typeof value.summary === "string" ? toTaiwanTraditional(value.summary) : "",
    decisions: Array.isArray(value.decisions)
      ? value.decisions.filter(unmarked).map(toTaiwanTraditional)
      : [],
    actionItems: Array.isArray(value.actionItems)
      ? value.actionItems
          .filter((x): x is { owner?: string; task: string } => Boolean(x && unmarked(x.task)))
          .map((x) => ({
            owner: typeof x.owner === "string" ? toTaiwanTraditional(x.owner) : undefined,
            task: toTaiwanTraditional(x.task),
          }))
      : [],
    topics: Array.isArray(value.topics)
      ? value.topics
          .filter((x): x is { timestamp?: string; topic: string } => Boolean(x && unmarked(x.topic)))
          .map((x) => ({ timestamp: typeof x.timestamp === "string" ? x.timestamp : undefined, topic: toTaiwanTraditional(x.topic) }))
      : [],
    tags: Array.isArray(value.tags)
      ? value.tags.filter((x): x is string => typeof x === "string").map(toTaiwanTraditional)
      : [],
  };
}

export function summaryInputChunks(transcript: TranscriptResult): string[] {
  const maxChars = 5200;
  const chunks: string[] = [];
  let chunk = "";
  let hasSpeech = false;
  function flush() {
    if (hasSpeech) chunks.push(chunk);
    chunk = "";
    hasSpeech = false;
  }

  for (const { text, start, note } of summaryLines(transcript)) {
    const prefix = note ? `${note} ` : start == null ? "" : `[${formatTimestamp(start)}] `;
    const body = text.replace(/[\r\n]+/g, " ");
    const size = maxChars - prefix.length;
    let offset = 0;
    do {
      let end = Math.min(offset + size, body.length);
      if (end < body.length && /[\uD800-\uDBFF]/.test(body[end - 1])) end--;
      const part = body.slice(offset, end);
      offset = end;
      if (!note && !/[\p{L}\p{N}]/u.test(part)) continue;
      const line = `${prefix}${part}`.trimEnd();
      if (chunk.length + 1 + line.length > maxChars) flush();
      chunk = chunk ? `${chunk}\n${line}` : line;
      if (!note) hasSpeech = true;
    } while (offset < body.length);
  }
  flush();
  return chunks;
}

export function fallbackMeetingSummary(video: VideoRecord): MeetingSummary {
  const category = inferCategoryFromTitle(video.title);
  return {
    title: toTaiwanTraditional(video.title),
    category,
    summary: "",
    decisions: [],
    actionItems: [],
    topics: [],
    tags: ["meeting", category],
  };
}

export async function summarizeTranscriptChunk(
  env: Env,
  video: VideoRecord,
  chunk: string,
  index: number,
  total: number,
): Promise<PartialSummary> {
  const evidence = summaryEvidence(chunk);
  if (!evidence) return normalizePartial({});
  const partial = await chatJson<PartialSummary>(
    env,
    [
      "你正在整理會議逐字稿。只輸出有效 JSON，不要 Markdown。",
      "請以繁體中文為主；原本就是英文的技術名詞、人名、產品名、程式名稱可保留英文，不要強制翻譯。",
      "不要把不確定的內容補猜成事實。保留技術名詞、人名與時間戳。",
      "以 [?×次數] 開頭的行只標示轉錄缺口或重複樣本，整行都不是可靠發言。不要引用、列入決議或待辦，也不要跨缺口推測。",
      "topics 請依逐字稿出現順序列出。",
      "只有逐字稿中明確表達為決定或待辦的內容，才能列入 decisions/actionItems；討論中的可能性、建議與探索不要升格成待辦。",
      "JSON keys 必須是 summary, decisions, actionItems, topics, tags。",
      "actionItems 元素格式 {owner?: string, task: string}；topics 元素格式 {timestamp?: string, topic: string}。",
    ].join("\n"),
    `影片標題：${video.title}\n這是第 ${index + 1}/${total} 段逐字稿：\n\n${evidence}`,
    1400,
  );
  return normalizePartial(partial);
}

function uniqueStrings(values: string[], limit: number): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of values) {
    const value = toTaiwanTraditional(raw || "").trim();
    if (!value) continue;
    const key = value.replace(/\s+/g, " ").toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(value);
    if (result.length >= limit) break;
  }
  return result;
}

function uniqueActionItems(
  values: Array<{ owner?: string; task: string }>,
  limit: number,
): Array<{ owner?: string; task: string }> {
  const seen = new Set<string>();
  const result: Array<{ owner?: string; task: string }> = [];
  for (const item of values) {
    if (!item || typeof item.task !== "string") continue;
    const owner = typeof item.owner === "string" ? toTaiwanTraditional(item.owner).trim() : undefined;
    const task = toTaiwanTraditional(item.task).trim();
    if (!task) continue;
    const key = `${owner || ""}\u0000${task}`.replace(/\s+/g, " ").toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ ...(owner ? { owner } : {}), task });
    if (result.length >= limit) break;
  }
  return result;
}

function uniqueTopics(
  values: Array<{ timestamp?: string; topic: string }>,
  limit: number,
): Array<{ timestamp?: string; topic: string }> {
  const seen = new Set<string>();
  const result: Array<{ timestamp?: string; topic: string }> = [];
  for (const item of values) {
    if (!item || typeof item.topic !== "string") continue;
    const timestamp = typeof item.timestamp === "string" ? item.timestamp.trim() : undefined;
    const topic = toTaiwanTraditional(item.topic).trim();
    if (!topic) continue;
    const key = `${timestamp || ""}\u0000${topic}`.replace(/\s+/g, " ").toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ ...(timestamp ? { timestamp } : {}), topic });
  }
  if (result.length <= limit) return result;
  // 各分段已按影片順序傳入；去重後等距取樣，固定保留首尾。
  const stride = (result.length - 1) / (limit - 1);
  return Array.from({ length: limit }, (_, i) => result[Math.round(i * stride)]);
}

export async function combineMeetingSummaries(
  env: Env,
  video: VideoRecord,
  partials: PartialSummary[],
): Promise<MeetingSummary> {
  if (!partials.length) return fallbackMeetingSummary(video);
  const fallbackCategory = inferCategoryFromTitle(video.title);
  const partialSummaryText = partials
    .map((partial, index) => {
      const summary = typeof partial.summary === "string" ? partial.summary.trim() : "";
      return summary ? `[Part ${index + 1}] ${summary}` : "";
    })
    .filter(Boolean)
    .join("\n\n");

  let summary = toTaiwanTraditional(
    partials.map((partial) => partial.summary).filter(Boolean).join("\n\n"),
  ).trim();

  if (partialSummaryText) {
    try {
      const compressed = await chatJson<{ summary?: string }>(
        env,
        [
          "你在把多段會議摘要壓縮成一段可長期查閱的總結。只輸出有效 JSON，不要 Markdown。",
          "JSON 只能有 summary 這個 key。",
          "summary 使用繁體中文為主，英文技術名詞、人名、產品名可保留英文。",
          "summary 最多約 1200 個中文字，聚焦主題、明確決定與真正的下一步。",
          "不要創造輸入中沒有的事實、姓名、決定或待辦。",
        ].join("\n"),
        `影片標題：${video.title}\n\n分段摘要：\n${partialSummaryText}`,
        1800,
      );
      if (typeof compressed.summary === "string" && compressed.summary.trim()) {
        summary = toTaiwanTraditional(compressed.summary.trim());
      }
    } catch (error) {
      console.error(
        "Final summary compression failed; publishing deterministic partial-summary fallback",
        video.id,
        errorMessage(error),
      );
    }
  }

  return {
    title: toTaiwanTraditional(video.title),
    category: fallbackCategory,
    summary,
    decisions: uniqueStrings(partials.flatMap((partial) => partial.decisions || []), 30),
    actionItems: uniqueActionItems(
      partials.flatMap((partial) => partial.actionItems || []),
      40,
    ),
    topics: uniqueTopics(
      partials.flatMap((partial) => partial.topics || []),
      80,
    ),
    tags: uniqueStrings(
      ["meeting", fallbackCategory, ...partials.flatMap((partial) => partial.tags || [])],
      30,
    ),
  };
}

export async function summarizeMeeting(
  env: Env,
  video: VideoRecord,
  transcript: TranscriptResult,
): Promise<MeetingSummary> {
  if (!parseBoolean(env.SUMMARY_ENABLED, true)) return fallbackMeetingSummary(video);
  const chunks = summaryInputChunks(transcript);
  const partials: PartialSummary[] = [];
  for (let i = 0; i < chunks.length; i += 1) {
    partials.push(await summarizeTranscriptChunk(env, video, chunks[i], i, chunks.length));
  }
  return combineMeetingSummaries(env, video, partials);
}
