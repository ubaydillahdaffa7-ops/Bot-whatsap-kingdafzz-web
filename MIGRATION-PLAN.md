# DAFZZ BOT — Full Bot Engine Migration

Status: planning branch only. Production code and Render services are unchanged.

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
