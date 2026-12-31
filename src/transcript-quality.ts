import type { TranscriptResult } from "./types";
import { formatTimestamp } from "./util";

const MIN_REPEATS = 10;

function isStockPhrase(text: string): boolean {
  if (!text.includes("鏡")) return false;
  const compact = text.replace(/[\s\p{P}]+/gu, "");
  // 每次都必須從上次結束處匹配完整句，前後有其他發言就保留整段。
  const phrase = /(?:請(?:不吝)?)?[點按][讚贊]訂閱轉發打賞支[持援]明鏡與點點欄目/uy;
  while (phrase.lastIndex < compact.length) {
    if (!phrase.test(compact)) return false;
  }
  return true;
}

function isSubstantial(text: string): boolean {
  // 保留簡短應答、獨立識別字與短術語，即使講者連續重述。
  if (text.replace(/[^\p{L}\p{N}]/gu, "").length < 8) return false;
  return text.replace(/[^\p{Script=Han}]/gu, "").length >= 4 || text.split(/\s+/, 4).length === 4;
}

interface SummaryLine {
  text: string;
  start?: number;
  note?: string;
}

// 同一份判定供摘要輸入與成品回聽索引使用，不回寫逐字稿。
export function* summaryLines(transcript: TranscriptResult): Generator<SummaryLine> {
  const { segments } = transcript;
  const plain = segments.length ? [] : transcript.text.split(/\r?\n/);
  const length = segments.length || plain.length;
  const textAt = (i: number) => (segments[i]?.text ?? plain[i]).trim();
  for (let i = 0; i < length;) {
    const first = i;
    const text = textAt(i++);
    if (!/[\p{L}\p{N}]/u.test(text)) continue;
    const masked = isStockPhrase(text);
    while (i < length && (masked ? isStockPhrase(textAt(i)) : textAt(i) === text)) i++;

    const count = i - first;
    if (masked || (count >= MIN_REPEATS && isSubstantial(text))) {
      const start = segments[first]?.start;
      const range = start == null
        ? `第 ${first + 1}–${i} 行`
        : `${formatTimestamp(start)}–${formatTimestamp(segments[i - 1].end)}`;
      const note = `【${masked ? "異常遮罩" : "重複折疊"}：${count} 段】[${range}]`;
      yield { start, note, text: masked ? "" : text };
    } else {
      for (let j = first; j < i; j++) yield { start: segments[j]?.start, text };
    }
  }
}

// 品質註記不作為會議發言送出，僅以符號區隔缺口、標示重複樣本。
export function summaryEvidence(chunk: string): string {
  let hasSpeech = false;
  const lines = chunk.split("\n").map((line) => {
    const marked = line.replace(/^【(?:異常遮罩|重複折疊)：(\d+) 段】/, "[?×$1]");
    if (marked === line && /[\p{L}\p{N}]/u.test(line.replace(/^\[\d+:\d\d:\d\d\]/, ""))) hasSpeech = true;
    return marked;
  });
  return hasSpeech ? lines.join("\n") : "";
}
