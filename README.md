# meeting-memory-ingest

把一個 **Private YouTube playlist** 當成 AI Memory Inbox。平常影片保持 `Private`；要處理時手動切成 `Unlisted`。Cloudflare Worker 定期掃描 playlist，只有真正需要 ingest 的影片才 dispatch GitHub Actions。Action 透過 WireGuard 下載 YouTube 音訊並切段，Groq Whisper 負責轉錄；Cloudflare D1 保存 runtime state，Workers AI + Workflows 負責耐久化摘要，最後只把完成的 Markdown 寫進 `wulukewu/ai-memory`。

## 日常操作

1. 錄影／錄音後上傳 YouTube，平常保持 `Private`。
2. 放進唯一的 Private playlist。
3. 要處理時把影片切成 `Unlisted`。
4. Worker cron 每 30 分鐘掃描一次；Dashboard 也可按「立即掃描」。
5. 長片會自動切成 45 分鐘 chunks；Groq quota 用完時會保存進度並在 retry window 後續跑。
6. 所有 chunks 完成後由 Cloudflare Workflow 分段摘要、合併、發布。
7. 最終只在 `ai-memory/reference/meeting-transcripts/...` 寫入一份 Markdown。
8. 完成後可把影片切回 `Private` 並移出 playlist。

## Storage boundary

這個 repo 刻意把「運行狀態」和「長期記憶」分開：

- **D1 / `QUEUE_DB`**：影片 status、attempts、lease、retry time、chunk progress、final path。
- **D1** 也保存暫時的 Whisper chunk JSON、summary inputs 與 summary outputs；完成 publish 後清除。
- **Workers AI / `AI`**：使用 `@cf/zai-org/glm-4.7-flash` 產生會議摘要。
- **Cloudflare Workflows / `FINALIZE_WORKFLOW`**：可恢復的多步摘要與 final publish。
- **GitHub `ai-memory`**：只保存完成後值得長期查閱的 meeting Markdown。

因此正常 steady state 不再為 claim、retry、chunk completion 產生 Git commits；一場新 meeting 通常只會在最後 publish 時產生一個 `feat(meetings): ingest <videoId>` commit。

## Architecture

```text
Private YouTube playlist
        │
        ▼
Cloudflare Worker
        │
        ├─ D1: queue / retry / progress
        │
        └─ Unlisted video → claim
                │
                ▼
GitHub Actions resolver
        │
        ├─ receives only an opaque resolver ticket + public Worker URL
        ├─ fetches private video metadata from Worker with WORKER_ADMIN_TOKEN
        ├─ masks the YouTube video ID before running resolver tools
        ├─ WireGuard full-tunnel egress
        ├─ yt-dlp downloads YouTube audio
        ├─ ffmpeg → 16 kHz mono Opus 24 kbps
        └─ 45-minute chunks
                │
                ▼
Worker /resolver/transcribe
        │
        ├─ stream chunk to Groq Whisper
        ├─ transcript JSON → D1
        └─ progress → D1
                │
          all chunks complete
                ▼
Cloudflare Workflow
        │
        ├─ reconstruct transcript from D1
        ├─ durable per-part Workers AI summaries
        ├─ combine final summary
        ├─ publish final Markdown to ai-memory
        ├─ D1 → completed
        └─ cleanup temporary D1 rows
```

The finalization Workflow persists successful steps, so a later model/API failure does not force the whole meeting to be downloaded or summarized again.

## Dashboard

Open:

```text
https://meeting-memory-ingest.ai-memory.workers.dev/dashboard
```

Use the existing `ADMIN_TOKEN` to log in. The Worker exchanges it for a 7-day HttpOnly / Secure / SameSite session cookie.

Dashboard queue controls:

- **Process next** moves an Unlisted pending video to the front of the persisted queue.
- **Drag to reorder** is available on desktop; the resulting order is stored in D1 `runtime_meta`.
- Cron and manual playlist scans both honor this order before claiming the next video. Existing processing/finalizing work is never preempted.

Resolver observability:

- A resolver Action registers its GitHub Actions run ID with the Worker as soon as it starts.
- The Dashboard shows a compact **View run** link for active/waiting resolver work and **Failed run** for resolver-stage failures.
- The run link is bound to the current processing claim, so retries do not accidentally show the previous attempt. Finalization-stage failures do not point at an unrelated resolver run.

Dashboard states include:

- **已完成**：final Markdown exists; video can be made Private / removed from playlist.
- **轉錄中**：resolver is producing remaining chunks.
- **整理摘要中**：all chunks are safe in D1 and the Cloudflare Workflow is finalizing.
- **等待 Groq 額度**：retry-after is stored in D1.
- **YouTube 冷卻中**：resolver egress hit a bot-verification block.
- **失敗**：cooldown then automatic retry; error details remain in D1.
- **待處理**：Unlisted but not yet claimed.
- **Private**：not queued.

## Cloudflare resources

`wrangler.jsonc` declares:

```jsonc
{
  "d1_databases": [{ "binding": "QUEUE_DB" }],
  "ai": { "binding": "AI" },
  "workflows": [
    {
      "name": "meeting-memory-finalize",
      "binding": "FINALIZE_WORKFLOW",
      "class_name": "FinalizeMeetingWorkflow"
    }
  ]
}
```

Production uses one explicit D1 binding. R2 is intentionally not used so this independent Cloudflare account does not need an R2 subscription or payment method. The D1 database ID is a non-secret resource identifier and can be committed in `wrangler.jsonc`.

The Worker also bootstraps the v1 D1 tables with `CREATE TABLE IF NOT EXISTS`; `migrations/0001_runtime_state.sql` is kept as the canonical schema for inspection and future migrations.

### Existing Dashboard variables / secrets

Dashboard-only variables remain:

```text
YOUTUBE_PLAYLIST_ID
WORKER_PUBLIC_URL
```

Secrets remain:

```text
GROQ_API_KEY
YOUTUBE_CLIENT_ID
YOUTUBE_CLIENT_SECRET
YOUTUBE_REFRESH_TOKEN
GITHUB_TOKEN
ADMIN_TOKEN
RESOLVER_GITHUB_TOKEN
```

`GITHUB_TOKEN` is still needed, but after migration its normal runtime role is only publishing the final meeting Markdown to `ai-memory`.

## Legacy migration status

The Git-backed runtime state migration is complete. Runtime state now lives exclusively in D1; `ai-memory` stores only durable meeting Markdown. Legacy `_manifest.json` / `_work/**` files have been removed from the current tree, and the one-time migration endpoint/code has been retired.

## Resolver behavior

Defaults:

```text
yt-dlp: 2026.08.19
YouTube client 1: visionos
fallback: default,web_embedded
format: 140 / bestaudio m4a / bestaudio
native HTTP chunk: 8 MB
transcript chunk: 1680 seconds (28 min)
preprocessing: 16 kHz mono Opus 24 kbps
```

Each resolver run receives only an opaque, short-lived job ticket from the Worker. The Action exchanges that ticket for the private video ID and chunk state through the authenticated Worker endpoint, masks the video ID immediately, then downloads the source once and starts uploading from the first unfinished chunk recorded in D1. Already completed chunks are read from D1 and are not sent to Whisper again.

After the last transcript chunk is stored, `/resolver/transcribe` returns `finalizing`; the GitHub Action exits successfully while Cloudflare Workflow continues independently.

The resolver captures `cf-error-type`, `cf-ray`, and `server` response headers on Worker errors to make future Cloudflare runtime failures diagnosable.

## Rate limits and recovery

If Groq Whisper transcription returns `429`, Worker records the API retry window in D1 and returns HTTP 202. Cron does not re-claim the video before that time.

Groq's December 14, 2026 Free plan change limits Whisper to 30 minutes of audio per hour and two hours per day per organization. The 28-minute default leaves two minutes of hourly headroom when that window is otherwise unused; it does not increase the cumulative quota. Verify the actual production organization's limits and the Worker's effective chunk setting before deployment.

**Changing the chunk length:** Let active resolver/finalization jobs finish and drain any partially transcribed 45-minute jobs before cutover if possible. Jobs with stored chunks and a different chunk length are skipped without altering saved progress; new jobs or jobs with no stored chunks use the new length. If an inactive `failed` or `waiting` job cannot finish on the old setting, use the authenticated `POST /admin/reset-runtime/<videoId>` only after deciding to discard that job's saved progress, then queue it again from chunk zero. Do not reset active or completed jobs. A normal retry does not change the old chunk boundaries.

The summary phase runs inside Workflows as separate durable steps using Workers AI. Each completed partial summary is checkpointed in D1; retries do not require re-downloading YouTube audio or re-running Whisper.

A lost/stuck resolver `processing` claim expires after 90 minutes. A normal non-rate-limit failure uses a 30-minute retry cooldown.

## YouTube / WireGuard model

GitHub-hosted datacenter IPs can trigger YouTube bot checks. The resolver therefore downloads audio while WireGuard is active and restores normal runner egress before uploading chunks to the Worker/Groq path.

The callback preserves `youtube_bot_blocked` and `retryAfterSeconds`, so a bot challenge becomes a recoverable global YouTube cooldown instead of a generic failure.

Playlist/privacy behavior:

- Playlist can remain **Private**.
- Worker uses `youtube.readonly` OAuth.
- `Private` videos are ignored.
- `Unlisted` means “enqueue this recording”.
- Worker never changes video privacy.

## Transcript quality

Whisper parameters:

```text
language=zh
temperature=0
response_format=verbose_json
timestamp_granularities[]=segment
```

Transcript text is normalized from Simplified Chinese to Taiwan Traditional Chinese while preserving English technical terms, product names, commands, and code identifiers. Segments with `no_speech_prob >= 0.8` are conservatively discarded.

Summary prompts run on Workers AI (`@cf/zai-org/glm-4.7-flash`) and only promote explicit decisions, commitments, or assignments into decisions/action items.

## Development

```bash
npm install
npm test
npm run typecheck
npx wrangler deploy --dry-run
```

CI runs tests, TypeScript checking, and a Wrangler dry-run bundle validation.

## GitHub Actions secrets

Repository:

```text
wulukewu/meeting-memory-ingest
→ Settings
→ Secrets and variables
→ Actions
```

Required:

```text
WORKER_ADMIN_TOKEN  # same value as Worker ADMIN_TOKEN
WG_CONF             # dedicated WireGuard peer, full-tunnel IPv4
```

Actions do not receive the Groq key, Workers AI credentials (the Worker uses a native binding), YouTube OAuth secrets, or `ai-memory` PAT.

## Endpoints

```text
GET  /health
GET  /dashboard
GET  /status
POST /run
POST /process/<videoId>
POST /retry/<videoId>
POST /dashboard/queue/order
POST /resolver/job/<opaque-ticket>
POST /resolver/run
POST /resolver/transcribe
POST /resolver/callback
```

All non-dashboard administrative/runtime endpoints require the existing bearer `ADMIN_TOKEN`.

## Security notes

- GitHub Actions are treated as a potentially public compute surface: workflow-dispatch inputs contain only an opaque resolver ticket and the public Worker origin, never the YouTube video ID.
- The Action retrieves private resolver metadata from the Worker using `WORKER_ADMIN_TOKEN`, immediately masks the video ID with GitHub's log masking command, and does not print raw yt-dlp stderr or raw Worker callback JSON.
- Detailed resolver errors, retry state, meeting titles, transcript chunks, and summaries remain in Cloudflare D1 / Worker-side observability rather than GitHub Actions logs.
- Before making the repository public, historical Actions logs from the older direct-video-id workflow still need to be deleted separately.
- YouTube OAuth is readonly.
- OAuth access tokens are used inside a Workflow step but are **not returned as durable step output**.
- D1 contains operational metadata; D1 contains both operational metadata and temporary transcript working data.
- Temporary D1 transcript/summary rows are deleted after successful durable publish.
- Signed YouTube media URLs are never stored.
- `GITHUB_TOKEN` and `RESOLVER_GITHUB_TOKEN` remain separate.
- Automatic Git commits use the unlinked identity `wulukewu <luke@ai-memory.local>`.
- AI summaries are reference material and do not automatically modify `core.md`.


## Why D1-only

This Worker intentionally avoids R2. On the Workers Free plan, D1 supports a 500 MB database, 5 GB total account storage, 5 million rows read/day, 100,000 rows written/day, and up to 2,000,000 bytes per TEXT/BLOB/row. Each 45-minute transcript chunk is stored independently and rejected before 1.9 MB, so one long meeting never becomes one giant database row.

The completed meeting transcript is not kept as duplicate runtime storage. It is reconstructed from D1 chunks during finalization, published to ai-memory, and then its temporary D1 rows are deleted.
