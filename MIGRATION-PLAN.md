# DAFZZ BOT — Full Bot Engine Migration

Status: implementation staged on `migration/full-bot-engine`; production branches, Render environment and deployments remain unchanged.

## Target architecture

- Server 1 (Bot-Tiktok-KingDafzz-V2): dashboard, authentication, admin UI, API proxy, history/status presentation.
- Server 2 (Bot-whatsap-kingdafzz-web): long-running Node.js worker for WhatsApp, TikTok, and Telegram.
- Shared Supabase: tenant-scoped configuration, encrypted platform credentials/sessions, jobs, message events, and status snapshots.

## Repository audit findings

- Server 2 currently contains a WhatsApp engine manager and Baileys adapter. Its internal API currently exposes WhatsApp connect/status/logout/disconnect/send routes.
- Server 2's current Supabase store is WhatsApp-specific: it writes platform='whatsapp' and expects encrypted session payloads.
- Server 1 currently owns the application runtime: bot.js, bot-commands.js, extra-commands.js, ai.js, group-manager.js, connectors.js, tenant-store.js, store.js, and server.js.
- Server 1's connectors.js owns Telegram long-polling and its own WhatsApp connector state. Its TikTok integration is coupled to per-tenant settings, signed TikTok Bridge webhooks, and bot.js handlers.
- Therefore this is not a safe file-copy operation. The platform runtime must be extracted behind a worker interface, and dashboard/authentication code must stay on Server 1.

## Required worker API contract

All internal routes must require a strong bearer secret and validate tenant ownership. Never expose worker secrets, platform tokens, pairing credentials, or session payloads to browser code.

- POST /internal/v1/jobs — enqueue a platform action with tenantId, platform, action, requestId, and validated payload.
- GET /internal/v1/jobs/:requestId — return queued/processing/succeeded/failed state and sanitized result.
- GET /internal/v1/status?tenantId=... — return per-platform connection status and timestamps.
- POST /internal/v1/events — authenticated worker-to-dashboard webhook for inbound messages, delivery results, pairing updates, and status changes.
- GET /healthz — health only; must not expose secrets, tokens, QR contents, or tenant identifiers.

Pairing QR/text results are short-lived secrets: deliver only to the authenticated dashboard session for the matching tenant, do not persist raw QR/code in general activity logs, and expire them quickly.

## Shared database model

Reuse the existing Supabase project after inspecting its migrations and live schema. Do not create duplicate tables blindly.

Required logical records:
- tenant-scoped platform configuration;
- encrypted platform credentials/session blobs;
- worker lease/heartbeat per tenant+platform (prevents duplicate active workers);
- durable job queue with unique requestId/idempotency key;
- message/event history with delivery state;
- sanitized status snapshots.

Use server-side service credentials only. Encrypt platform credentials/session blobs at rest with a dedicated 32-byte key held only in Server 2 environment variables. Enforce tenant ownership in Server 1 before creating jobs. Keep raw session material out of logs and browser responses except one-time pairing display.

## Migration sequence

1. Preserve current production branches and Render deployments.
2. Extract the V2 runtime dependencies and map all imports before moving code.
3. Create platform-neutral worker contracts and durable queue/event tables.
4. Move WhatsApp runtime first, preserving the existing QR path and separately validating text pairing.
5. Move Telegram polling and token validation; persist update offsets and prevent duplicate pollers.
6. Move TikTok Bridge event processing and outbound messaging; preserve signature verification and per-tenant webhook isolation.
7. Move command handlers and shared business logic only after replacing their direct dependency on V2's store/tenant context.
8. Add authenticated Server 1 proxy routes and status/event ingestion.
9. Test pairing result delivery, inbound events, outbound delivery receipts, restart recovery, duplicate prevention, tenant isolation, and failure/retry behavior.
10. Switch traffic only after all tests pass; retain rollback to the previous Server 1 deployment.

## Important deployment constraints

- Do not deploy the migration branch to the existing production service until the worker is complete and tested.
- Do not delete or disable Server 1's existing connectors during migration.
- Render Free sleep/restart behavior is not solved by database persistence alone. Uptime monitoring is not a guarantee of continuous runtime or delivery.
- No migration is complete until a real authorized test verifies that pairing results and platform status return to Server 1 and that inbound/outbound events are recorded correctly.


## Implementation progress — 2026-12-10

Completed on Server 2 migration branch:
- Copied the command engine and its dependencies: `bot.js`, `bot-commands.js`, `extra-commands.js`, `ai.js`, `group-manager.js`, and `tools.json`.
- Replaced direct Server 1 store/tenant-context imports with a tenant-scoped worker runtime context.
- Added encrypted loading of `dafzz_user_configs.general_config` using the existing AES-GCM key and service-role access, with every lookup constrained by `user_id`.
- Persisted command runtime state in `dafzz_platform_sessions` under the allowed `whatsapp` platform namespace and key `bot:runtime-state`; no schema changes were made.
- Added local event dispatch for WhatsApp, Telegram and TikTok behind `BOT_ENGINE_LOCAL_ENABLED=false`.
- Added authenticated worker endpoints for command testing and remote tool-session reads/updates.
- Added Server 1 proxy support for command testing and tool sessions behind `BOT_ENGINE_REMOTE_ENABLED=false`.
- Added a per-tenant in-process lock to prevent concurrent platform events from overwriting each other's bot runtime state.

Not yet complete:
- Both feature flags remain false; no production traffic has switched.
- Telegram group admin/action metadata still needs to be matched to the existing Server 1 behavior.
- Dashboard activity/statistics synchronization needs a worker-to-dashboard read path.
- Tool-session upload/result round-trip and outbound result notifications need end-to-end verification.
- The moved engine's runtime persistence and queue recovery need tests, especially after a Render restart.
- CI will run on the updated branch; no manual integration tests have been run in this migration step.
- No Render environment variables, Supabase schema/data, production branch, or deployment were changed.


Additional implementation updates:
- Added explicit queue-drain recovery so pending WhatsApp events are drained after the WA engine reconnects, Telegram events after polling restarts, and TikTok events after worker config is refreshed.
- Added Telegram group metadata lookup and Bot API moderation adapters for the group commands already represented in the command catalogue.
- Added worker metrics endpoint and Server 1 dashboard proxy so counters/logs can come from the worker after cutover.
- Server 1 latest CI for its current migration head passed. Server 2 CI is running on the newest worker commit; the previous corrected worker commit passed CI.
