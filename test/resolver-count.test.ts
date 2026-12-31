// @ts-expect-error Test runtime is Node; Worker tsconfig intentionally omits Node builtin types.
import { spawnSync } from "node:child_process";
// @ts-expect-error Test runtime is Node; Worker tsconfig intentionally omits Node builtin types.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { getResolverJob } from "../src/resolver-job";
import type { Env } from "../src/types";

describe("resolver job chunk count", () => {
  it.each([3, null])("returns the active D1 total (%s) without estimating it again", async (total) => {
    const token = "123e4567-e89b-42d3-a456-426614174000";
    const ticket = {
      version: 1, videoId: "test-video", claimStartedAt: "2026-12-01T00:00:00Z", expiresAt: "2026-12-01T01:00:00Z",
    };
    const prepare = (sql: string) => ({
      bind: (key: string) => ({
        first: async () => {
          if (key === `resolver_job:${token}`) return { value: JSON.stringify(ticket) };
          if (sql.includes("FROM videos") && key === ticket.videoId) return {
            status: "processing", started_at: ticket.claimStartedAt, duration_seconds: 1680,
            chunk_seconds: 1680, total_chunks: total, next_chunk_index: 1,
          };
          return null;
        },
        all: async () => ({ results: [{ chunk_index: 0 }] }),
      }),
    });
    const env = { QUEUE_DB: { prepare, batch: async () => [] } } as unknown as Env;
    const job = await getResolverJob(env, token, Date.parse(ticket.claimStartedAt));
    expect(job).toMatchObject({ expectedTotalChunks: total, expectedDurationSeconds: 1680, startChunkIndex: 1, chunkSeconds: 1680 });
  });
});

const workflow: string = readFileSync(new URL("../.github/workflows/resolve-youtube.yml", import.meta.url), "utf8");
const script = workflow.slice(workflow.indexOf("          set -uo pipefail")).replace(/^ {10}/gm, "");

// 實跑 Bash、時間軸檢查、回呼和上傳迴圈。除了 awk 之外，指令皆用替身，禁止連線。
const validation = script.slice(script.indexOf('PAYLOAD=""'), script.indexOf("BEFORE_IP="));
const split = script.match(/mapfile -t CHUNK_FILES[\s\S]*?CHUNKS_READY=1/)![0];
const upload = script.slice(script.indexOf("# YouTube access is finished."));

function runResolver(
  expected: string, start: string, actual: number, tailBytes = 1, terminal = "finalizing",
  duration = String((Number(expected) - 1) * 1680 + 1), timeline?: string,
) {
  const segments = timeline ?? Array.from({ length: actual }, (_, i) => {
    const end = i === actual - 1 ? Number(duration) + 0.02 : (i + 1) * 1680;
    return `meeting-chunk-${String(i).padStart(4, "0")}.ogg,${i * 1680}.000000,${end.toFixed(6)}`;
  }).join("\n");
  const result = spawnSync(process.platform === "darwin" ? "/opt/homebrew/bin/bash" : "/bin/bash", ["-euo", "pipefail", "-c", `
    VIDEO_ID=private-video
    WORKER_ADMIN_TOKEN=private-token
    RESOLVER_JOB_TOKEN=private-ticket
    CALLBACK_URL=https://worker.invalid/resolver/callback
    TRANSCRIPTION_MODEL=test
    CHUNK_SECONDS=1680
    FFMPEG_RC=0
    sudo() { :; }
    awk() { /usr/bin/awk "$@"; }
    find() {
      for ((i=0; i<ACTUAL; i++)); do printf '/tmp/meeting-chunk-%04d.ogg\\n' "$i"; done
    }
    sort() { while read -r line; do echo "$line"; done; }
    basename() { echo "\${1##*/}"; }
    stat() {
      if [[ "$2" == "\${CHUNK_FILES[ACTUAL-1]}" ]]; then echo "$TAIL_BYTES"; else echo 1000; fi
    }
    jq() {
      if [[ "$1" == -n ]]; then
        # Verify the callback shape, forwarding only the error to the fake transport.
        [[ "$3" == videoId && "$4" == "$VIDEO_ID" && "$6" == error && "$8" == '{videoId:$videoId,error:$error}' ]] || return 1
        echo "$7"
      elif [[ "$2" == '.status // empty' ]]; then
        if [[ -n "\${http_code:-}" ]]; then echo failed
        elif (( chunk_index + 1 == ACTUAL )); then echo "$TERMINAL"
        else echo chunk_completed; fi
      fi
    }
    curl() {
      [[ "$WG_UP" == 0 ]] || return 1
      [[ "$*" == *"X-Resolver-Job-Token: private-ticket"* ]] || return 1
      case "\${!#}" in
        */resolver/callback)
          while [[ "$1" != --data ]]; do shift; done
          echo "callback:$2" >&2 ;;
        */resolver/transcribe)
          [[ "$*" == *"X-Chunk-Index: $chunk_index"* ]] || return 1
          echo "upload:$chunk_index" >&2 ;;
        *) return 1 ;;
      esac
      echo 200
    }
    ${validation}
    WG_UP=1
    echo "splitting at $CUT_TIMES"
    ${split}
    ${upload}
  `], {
    encoding: "utf8",
    env: {
      PATH: "", EXPECTED_TOTAL_CHUNKS: expected, START_CHUNK_INDEX: start,
      EXPECTED_DURATION_SECONDS: duration, SEGMENT_MAP: segments,
      ACTUAL: String(actual), TAIL_BYTES: String(tailBytes), TERMINAL: terminal,
    },
  });
  const log = result.stdout + result.stderr;
  expect(log).not.toMatch(/private-video|private-token|private-ticket|command not found/);
  return { status: result.status, log, calls: log.match(/^(?:callback|upload):.*$/gm) };
}

describe("offline resolver workflow", () => {
  it("parses the entire Actions script as Bash", () => {
    const result = spawnSync(process.platform === "darwin" ? "/opt/homebrew/bin/bash" : "/bin/bash", ["-n"], { input: script, encoding: "utf8", env: {} });
    expect(result.status, result.stderr).toBe(0);
  });

  it.each([
    ["1", "0", 2, "expected=1, actual=2, startChunkIndex=0"],
    ["3", "1", 2, "expected=3, actual=2, startChunkIndex=1"],
    ["1", "0", 0, "expected=1, actual=0"],
    ["2", "2", 2, "startChunkIndex=2"],
    ["2", "3", 2, "startChunkIndex=3"],
  ] as const)("rejects expected=%s start=%s actual=%i before any upload", (expected, start, actual, reason) => {
    const result = runResolver(expected, start, actual);
    expect(result.status, result.log).toBe(1);
    expect(result.calls).toEqual([expect.stringContaining(reason)]);
  });

  it.each([
    ["", "0", "deploy the updated Worker first"], ["0", "0", "expectedTotalChunks"],
    ["1.5", "0", "expectedTotalChunks"], ["1", "-1", "startChunkIndex"],
    ["99999999999999999999", "0", "expectedTotalChunks"],
    ["1", "", "startChunkIndex"], ["1", "18446744073709551616", "startChunkIndex"],
  ])("reports invalid metadata (%s, %s) before download", (expected, start, reason) => {
    const result = runResolver(expected, start, 1);
    expect(result.status, result.log).toBe(1);
    expect(result.log).not.toContain("splitting");
    expect(result.calls).toEqual([expect.stringContaining(reason)]);
  });

  it("checks every file before upload, including an empty final segment", () => {
    const result = runResolver("2", "0", 2, 0);
    expect(result.status, result.log).toBe(1);
    expect(result.calls).toEqual([expect.stringContaining("empty transcript chunk")]);
  });

  it.each(["", "0", "1.5", "1680", "99999999999999999999"])("rejects a missing or inconsistent duration (%s) before download", (duration) => {
    const result = runResolver("2", "0", 2, 1, "finalizing", duration);
    expect(result.status, result.log).toBe(1);
    expect(result.log).not.toContain("splitting");
    expect(result.calls).toEqual([expect.stringContaining("expectedDurationSeconds")]);
  });

  it.each([
    "", "meeting-chunk-0000.ogg,0.000000,1680.000000",
    "meeting-chunk-0000.ogg,0.000000,1680.000000\nmeeting-chunk-0001.ogg,1680.000000,2100.000000",
    "meeting-chunk-0000.ogg,0.000000,1680.000000\nmeeting-chunk-0001.ogg,1680.000000,2405.000000",
    "meeting-chunk-0000.ogg,0.000000,1678.000000\nmeeting-chunk-0001.ogg,1680.000000,2400.000000",
    "meeting-chunk-0000.ogg,0.000000,1680.000000\nmeeting-chunk-0001.ogg,1680.000000,NaN",
  ])("stops before uploading even on resume when the count matches but the timeline is wrong: %s", (timeline) => {
    const result = runResolver("2", "1", 2, 1000, "finalizing", "2400", timeline);
    expect(result.status, result.log).toBe(1);
    expect(result.calls).toEqual([expect.stringContaining("Audio duration mismatch")]);
  });

  it("accepts an integer-second duration with a fractional last packet", () => {
    const result = runResolver("1", "0", 1, 1000, "finalizing", "1680", "meeting-chunk-0000.ogg,0.000000,1680.020000");
    expect(result.status, result.log).toBe(0);
    expect(result.calls).toEqual(["upload:0"]);
  });

  it("counts cached indexes but uploads only pending files, including a tiny tail", () => {
    const result = runResolver("3", "1", 3);
    expect(result.status, result.log).toBe(0);
    expect(result.log).toContain("splitting at 1680,3360,5040.100");
    expect(result.calls).toEqual(["upload:1", "upload:2"]);
  });

  it("reports a nonterminal response after the last upload instead of leaving the claim active", () => {
    const result = runResolver("1", "0", 1, 1000, "chunk_completed");
    expect(result.status, result.log).toBe(1);
    expect(result.calls).toEqual(["upload:0", expect.stringMatching(/^callback:.*without.*terminal response/)]);
  });
});
