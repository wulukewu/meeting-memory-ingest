import { describe, expect, it, vi } from "vitest";
import {
  combineMeetingSummaries,
  fallbackMeetingSummary,
  summarizeMeeting,
  summarizeTranscriptChunk,
  summaryInputChunks,
} from "../src/groq";
import { renderMeetingMarkdown } from "../src/markdown";
import type { Env, TranscriptResult, VideoRecord } from "../src/types";
import { formatTimestamp } from "../src/util";

const video: VideoRecord = {
  id: "fictional-test-video",
  title: "虛構的紙飛機工作坊",
  description: "",
  publishedAt: "2026-01-01T00:00:00Z",
  privacyStatus: "unlisted",
};
const stock = "請不吝點贊訂閱轉發打賞支持明鏡與點點欄目";
const repeated = "這一架紙飛機的機翼要再往內折一次。";
const empty = { summary: "", decisions: [], actionItems: [], topics: [], tags: [] };

function transcript(lines: string[]): TranscriptResult {
  return {
    text: lines.join(" "),
    segments: lines.map((text, i) => ({ text, start: i * 3, end: i * 3 + 3 })),
  };
}

function fixture() {
  const run = vi.fn(async (_model: string, _input: { messages: { content: string }[] }) => ({
    response: JSON.stringify({ summary: "討論紙張尺寸。" }),
  }));
  const env = { AI: { run }, SUMMARY_ENABLED: "true", SUMMARY_MODEL: "mock" } as unknown as Env;
  return { env, run };
}

describe("摘要用逐字稿", () => {
  it("只遮罩完整固定句，合併標點、空白與連續拼接的變體，不把檢核提示送成發言", async () => {
    const { env, run } = fixture();
    const input = transcript([
      "先看紙張尺寸。",
      ` ${stock}。${stock}`,
      "請不吝 點讚、訂閱，轉發！打賞　支援 明鏡與點點欄目。",
      "接著試飛。",
    ]);
    const [chunk] = summaryInputChunks(input);
    expect(chunk).toContain("異常遮罩：2 段");
    expect(chunk).toContain("00:00:03–00:00:09");
    expect(chunk).not.toContain("明鏡");
    await summarizeTranscriptChunk(env, video, chunk, 0, 1);
    const sent = run.mock.calls[0][1].messages[0].content;
    expect(sent).not.toMatch(/明鏡|異常遮罩|重複折疊/);
    expect(sent).toContain("[00:00:00] 先看紙張尺寸。");
    expect(sent).toContain("[00:00:09] 接著試飛。");
  });

  it("保留自然引用、討論、句首或句尾才出現固定句的正常發言", () => {
    const lines = [
      `字幕顯示「${stock}」，這是什麼意思？`,
      `${stock}不是本次的結論。`,
      `今天要分析的文案是${stock}`,
      "明鏡與點點欄目使用的字型需要授權嗎？",
      "請記得訂閱測試環境的通知。",
    ];
    const [chunk] = summaryInputChunks(transcript(lines));
    for (const line of lines) expect(chunk).toContain(line);
    expect(chunk).not.toContain("遮罩");
  });

  it("模型照抄檢核標記時，保留有明確依據的決議，排除標記及其樣本", async () => {
    const { env, run } = fixture();
    const [chunk] = summaryInputChunks(transcript(["決定改用藍紙。", ...Array(10).fill(repeated)]));
    const echo = `[?×10][00:00:03–00:00:33] ${repeated}`;
    run.mockResolvedValueOnce({
      response: JSON.stringify({
        decisions: ["改用藍紙。", echo],
        actionItems: [{ task: echo }],
        topics: [{ topic: echo }],
      }),
    });
    const partial = await summarizeTranscriptChunk(env, video, chunk, 0, 1);
    expect(run.mock.calls[0][1].messages[0].content).toContain(echo);
    expect(partial).toEqual({ ...empty, decisions: ["改用藍紙。"] });
  });

  it("連續十段同文只留一份樣本、起訖與段數，保留原文及可回聽位置", () => {
    const { env } = fixture();
    const input = transcript(["開始。", ...Array(10).fill(repeated), "結束。"]);
    const [chunk] = summaryInputChunks(input);
    expect(chunk.split(repeated)).toHaveLength(2);
    expect(chunk).toContain("重複折疊：10 段");
    expect(chunk).toContain("00:00:03–00:00:33");
    expect(chunk).toContain("[00:00:33] 結束。");
    const md = renderMeetingMarkdown(env, video, input, fallbackMeetingSummary(video));
    const [header, raw] = md.split("## Transcript");
    expect(header).toContain(`[回聽](https://youtu.be/${video.id}?t=3)`);
    expect(header).toContain("重複折疊：10 段");
    expect(raw.split(repeated)).toHaveLength(11);
    expect(raw).not.toContain("折疊");
  });

  it("保留短應答、技術名詞及被其他發言隔開的短串重複", () => {
    const lines = [
      ...Array(12).fill("是。"),
      ...Array(12).fill("PostgreSQL"),
      ...Array(12).fill("Kubernetes 叢集"),
      ...Array(12).fill("Cloudflare Workers AI"),
      ...Array(9).fill(repeated),
      "換人了。",
      ...Array(9).fill(repeated),
    ];
    const [chunk] = summaryInputChunks(transcript(lines));
    expect(chunk.split("\n").map((line) => line.slice(11))).toEqual(lines);
  });

  it("全為可疑段或空白時，整稿、分段與合併皆不呼叫模型，成品完整保留原始逐字稿", async () => {
    const { env, run } = fixture();
    const input = transcript([stock, ...Array(12).fill(repeated)]);
    const original = structuredClone(input);
    const fallback = fallbackMeetingSummary(video);
    expect(summaryInputChunks(input)).toEqual([]);
    expect(summaryInputChunks({ segments: [], text: ` \n${stock.repeat(2)}\n ` })).toEqual([]);
    expect(await summarizeMeeting(env, video, input)).toEqual(fallback);
    expect(await summarizeTranscriptChunk(env, video, " \n ", 0, 1)).toEqual(empty);
    expect(await summarizeTranscriptChunk(env, video, "[00:00:00]  ", 0, 1)).toEqual(empty);
    expect(await combineMeetingSummaries(env, video, [])).toEqual(fallback);
    expect(run).not.toHaveBeenCalled();
    const md = renderMeetingMarkdown(env, video, input, fallback);
    expect(md).toContain("無可靠段落");
    expect(md).toContain("異常遮罩：1 段");
    const raw = original.segments.map((s) => `[${formatTimestamp(s.start)}] ${s.text}`).join("\n\n");
    expect(md.split("## Transcript")[1].trim()).toBe(raw);
    expect(input).toEqual(original);
  });

  it("無時間戳時用原文行號，避免虛構回聽時間", () => {
    const input = { segments: [], text: `開始。\n${stock}\n${stock}\n結束。` };
    const [chunk] = summaryInputChunks(input);
    expect(chunk).toContain("第 2–3 行");
    expect(chunk).not.toMatch(/明鏡|00:00:00/);
    const md = renderMeetingMarkdown(fixture().env, video, input, fallbackMeetingSummary(video));
    expect(md).not.toContain("?t=");
    expect(md).toContain(input.text);
  });

  it("大量拼接與長重複仍只產生一個標記；正常長行分段有界且保留字元", () => {
    const input = transcript(["開始。", stock.repeat(10000), ...Array(10000).fill(stock), "結束。"]);
    expect(summaryInputChunks(input)).toEqual([expect.stringContaining("異常遮罩：10001 段")]);
    const text = `字${"𠮷".repeat(10000)}`;
    const chunks = summaryInputChunks({ segments: [], text });
    expect(chunks.every((chunk) => chunk.length <= 5200 && !/[\uD800-\uDBFF]$/.test(chunk))).toBe(true);
    expect(chunks.join("")).toBe(text);
  });

  it("超過分段界線的可疑區間不會單獨送出，片尾正常段落仍可摘要", () => {
    const lines = Array.from({ length: 150 }, (_, i) => Array(10).fill(`${repeated}${i}`)).flat();
    expect(summaryInputChunks(transcript(lines))).toEqual([]);
    const chunks = summaryInputChunks(transcript([...lines, "今天試飛結束。"]));
    expect(chunks).toEqual([expect.stringContaining("[01:15:00] 今天試飛結束。")]);
  });
});

it("長片跨段去重後，八十個主題依時間排列，涵蓋片首、中段及片尾", async () => {
  const topics = Array.from({ length: 159 }, (_, i) => ({
    timestamp: formatTimestamp(i * 180),
    topic: `試飛紀錄 ${i}`,
  }));
  const { env, run } = fixture();
  const result = await combineMeetingSummaries(env, video, [
    { ...empty, topics: topics.slice(0, 90) },
    { ...empty, topics: topics.slice(89) },
  ]);
  expect(result.topics).toHaveLength(80);
  expect(result.topics[0]).toEqual(topics[0]);
  expect(result.topics.at(-1)).toEqual(topics.at(-1));
  expect(result.topics).toContainEqual(topics[80]);
  const times = result.topics.map((item) => item.timestamp);
  expect(times).toEqual([...new Set(times)].sort());
  expect(run).not.toHaveBeenCalled();
});
