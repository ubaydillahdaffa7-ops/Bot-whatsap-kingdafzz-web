# AUDIT REPORT — DAFZZ BOT FULL ENGINE MIGRATION

Tanggal audit: 2026-12-07
Scope: repository main branches, active Supabase project, Render service metadata/events/metrics/deploys, GitHub Actions summaries.
Target branch for follow-up work: migration/full-bot-engine
Safety boundary: this report does not change production code, production database, Render environment variables, or deployments.

## 1. Repository and deployment identity

### Server 1 — dashboard + current bot runtime
- Repository: ubaydillahdaffa7-ops/Bot-Tiktok-KingDafzz-V2
- Audited main commit: 2938eaf52db98c6b89e7056560ee508662beff7c
- Render service: srv-dc4loqnf3r2c73bs86lg
- URL: https://bot-tiktok-kingdafzz-v2.onrender.com
- Render plan: Free; Docker runtime; auto deploy from main.
- Main tree includes UI/static assets, server.js, bot.js, bot-commands.js, extra-commands.js, ai.js, connectors.js, group-manager.js, tenant-store.js, store.js, security.js, and two Supabase migrations.

### Server 2 — current WhatsApp worker
- Repository: ubaydillahdaffa7-ops/Bot-whatsap-kingdafzz-web
- Audited main commit: 2a21bf43dc1e08851d4b21278b205454c0780b7d
- Render service: srv-dcaca6gu01pc73cks2i0
- URL: https://bot-whatsap-kingdafzz-web.onrender.com
- Render plan: Free; Node runtime; auto deploy from main.
- Main tree includes server.js, store.js, whatsapp-engine-manager.js, Baileys adapter, optional browser adapters and tests.
- Migration branch exists at commit 7fa1df9fafce762ec23f74a864866ee93abd6117 and currently contains the migration plan only.

## 2. Current division of work — verified from source

Server 1 currently owns:
- Dashboard, login/session/CSRF, account and tenant context.
- Command processing: bot.js, bot-commands.js, extra-commands.js, ai.js, group-manager.js.
- Telegram Bot API polling and Telegram outbound messages in connectors.js.
- TikTok Bridge webhook verification and event handling in server.js/bot.js; outbound TikTok messages call the configured bridge.
- A WhatsApp direct Baileys fallback path.
- A conditional WhatsApp worker proxy already exists in connectors.js, controlled by WHATSAPP_WORKER_ENABLED and WHATSAPP_WORKER_URL, with WHATSAPP_WORKER_SECRET for the bearer credential.

Server 2 currently owns:
- WhatsApp engine lifecycle, Baileys connection/pairing, optional browser engine adapters, send, logout and disconnect.
- Internal endpoints GET /internal/status, POST /internal/connect, /internal/logout, /internal/disconnect, /internal/send.
- HMAC-signed inbound WhatsApp relay to Server 1.
- Encrypted WhatsApp session persistence in Supabase.

Important correction to the earlier high-level plan: WhatsApp is not starting from zero. The Server 1 -> Server 2 WhatsApp proxy and Server 2 -> Server 1 signed inbound webhook receiver already exist in source. They are only conditionally active and their Render environment-variable state could not be inspected through the available service metadata.

## 3. Existing WhatsApp handoff and gaps

Verified handoff:
1. Server 1 can call Server 2 internal routes using Authorization: Bearer WHATSAPP_WORKER_SECRET.
2. Server 2 validates the tenant UUID.
3. Server 2 returns QR/pairing/status through /internal/status; Server 1 maps and caches that status for dashboard use.
4. Server 2 relays inbound WhatsApp events to Server 1 using HMAC-SHA256; Server 1 verifies X-DAFZZ-Signature at /internal/whatsapp/events.
5. Server 1 processes direct WhatsApp messages in the existing bot handler and sends replies back through Server 2 /internal/send.

Gaps/risks:
- Server 1 .env.example does not document WHATSAPP_WORKER_ENABLED, WHATSAPP_WORKER_URL, WHATSAPP_WORKER_SECRET, or WHATSAPP_MAIN_WEBHOOK_SECRET. Server 2 .env.example does document its worker/webhook settings. Actual Render env values remain unverified.
- handleWhatsAppWorkerEvent in Server 1 explicitly skips group JIDs. Therefore WhatsApp group commands/welcome/moderation currently do not pass through this worker relay path, even though the old direct connector has group handling.
- Worker status/pairing is retrieved by polling the internal status endpoint; it is not persisted as a durable event stream.
- Server 2 runtime objects and connectionJob are held in an in-memory Map. Supabase stores auth session blobs, but the active runtime/status/QR is not durable. After a process restart or Render sleep/restart, the worker must reconstruct runtime from saved auth and the dashboard must re-check status. Do not treat a health ping as session persistence.
- There is no durable job queue, idempotency table, retry counter, dead-letter handling, or worker lease table in the current public schema.
- Server 2 session storage writes an object envelope to encrypted_payload, whose database type is text. Server 1 stores the same AES-GCM envelope as JSON text and its reader parses that text. This is a serialization compatibility risk and must be normalized/tested before relying on worker session saves. Do not assume cross-server persistence is proven yet.
- The WhatsApp worker inbound event handler processes only direct messages; group JIDs are skipped before Server 1's group handler can run.

## 4. TikTok and Telegram migration requirements

Telegram:
- Telegram polling is implemented inside Server 1 connectors.js using direct fetch to api.telegram.org.
- Bot token and update offset are read from the tenant's getDb().settings; the token is currently part of Server 1's encrypted tenant config.
- Server 2 has no Telegram adapter, polling loop, token/config loader, send API, or Telegram event relay.
- Migration requires a tenant-scoped secure config handoff (or dedicated encrypted session/config record), exclusive polling ownership, update-offset persistence, duplicate update handling, and delivery/status events back to Server 1.

TikTok:
- Server 1 currently verifies signed per-user TikTok Bridge webhooks and calls handleTikTokEvent in bot.js.
- Outbound sendTikTokText calls the configured Bridge.
- Server 2 has no TikTok Bridge adapter, webhook endpoint, event signature handling, outbound Bridge client, or TikTok runtime.
- Migration requires a verified bridge contract, per-tenant secret isolation, replay/idempotency handling, and a secure inbound/outbound relay. TikTok Bridge capability limits (DM text only in current report) must remain explicit; do not promise unsupported group/media features.

Command handlers:
- bot.js imports bot-commands.js, extra-commands.js, group-manager.js, ai.js, tenant-aware store functions, and uses getDb()/persist()/getTenantContext().
- Copying these files into Server 2 unchanged will not work safely: the handler depends on Server 1's AsyncLocalStorage tenant context and its state/config persistence.
- Extract a platform-neutral handler interface and inject tenant-scoped state, persistence, outbound send, and AI/provider services. Keep dashboard tester in Server 1 as a proxy to Server 2 after migration.

## 5. Supabase audit — live project verified

Two projects were returned:
- tltzmkbssgzhtmnenayv — ACTIVE_HEALTHY, name matches the Server 1 Render URL; treated as the active project for this audit.
- vgarfvygliwylqbrhcmp — INACTIVE, older Bot-Tools project; not selected for this migration.

Active project public schema currently contains only:
- dafzz_user_configs (3 rows; RLS enabled)
- dafzz_platform_sessions (0 rows; RLS enabled)
- dafzz_activity_logs (0 rows; RLS enabled)

Observed columns:
- dafzz_user_configs: user_id PK/FK auth.users, general_config, tiktok_config, telegram_config, whatsapp_config, timestamps.
- dafzz_platform_sessions: user_id FK, platform constrained to whatsapp/telegram/tiktok, session_key, encrypted_payload TEXT, metadata, timestamps, unique(user_id, platform, session_key).
- dafzz_activity_logs: user_id FK, platform, event_type, message, created_at.

Observed RLS policies:
- dafzz_user_configs: authenticated users may manage rows only where user_id = auth.uid().
- dafzz_platform_sessions: authenticated users may manage rows only where user_id = auth.uid().
- dafzz_activity_logs: authenticated users may read only rows where user_id = auth.uid().
All three tables have RLS enabled. The current policies provide user-level isolation for authenticated clients. Server 2 uses the service-role key, which bypasses ordinary RLS; therefore every worker query must enforce tenant_id/user_id in its WHERE clause and the internal API must only accept tenant identity from authenticated Server 1 requests. Never expose the service-role key to browsers.

Encryption:
- Both apps expect DAFZZ_ENCRYPTION_KEY as 64 hexadecimal characters (32 bytes) and use AES-256-GCM envelope fields version, iv, tag, data.
- Server 1 encrypts tenant config and platform session payloads.
- Server 2 encrypts its WhatsApp auth snapshots.
- The shared key must remain server-only and identical on both services if Server 1 is expected to decrypt the same payload. Key rotation needs a versioned migration plan; changing it casually makes existing records unreadable.

No current queue/jobs/leases/events tables exist in the inspected public schema. The session table has zero rows at audit time, so this audit cannot prove that a real WhatsApp auth snapshot has successfully round-tripped between both services.

## 6. Render health and OOM evidence

Both Render services are Free plan services in Singapore.

Server 2:
- Render event at 2026-12-06 04:49:47 UTC records server_failed with oomKilled memoryLimit 512Mi.
- Logs immediately before the crash show Baileys failing to produce a QR, followed by a WPPConnect browser fallback reporting `WPP.isReady not reached after 120000ms`; Render then records `oomKilled` with a 512 MiB limit at 04:49:47 UTC. The sequence strongly implicates the browser-based failover path as the memory spike trigger, although the platform event does not identify a process-level allocation trace.
- The memory metric at 2026-12-06 04:00 UTC was 533,356,540 bytes (about 508.7 MiB), consistent with the 512 MiB OOM event.
- This is confirmed OOM evidence, not speculation. A later main deployment added a low-memory browser-engine guard; keep browser engines disabled on this Free instance and verify the guard under load before considering any browser fallback.
- Latest five main-branch Render deployments are reported live/deploy succeeded. Latest five main-branch GitHub Actions runs returned success.

Server 1:
- Render event at 2026-12-06 05:03:06 UTC records server_failed with nonZeroExit 1. Logs immediately before it show repeated `[whatsapp-start] ... HTTP 502` from the worker; the fatal stack points to `whatsappWorkerRequest` called by `stopWhatsAppWorker` during the WhatsApp logout route. This is evidence of an unhandled worker-unavailable error taking down Server 1, not evidence of an S1 OOM.
- Service is Free and Docker-based.
- No current main-branch GitHub Actions run was returned for the S1 workflow query. The workflow is scoped to a feature branch push and PRs targeting main; a current green check for audited main was not verified.

Uptime:
- /healthz exists on Server 2 and can be used by UptimeRobot for monitoring.
- A 5-minute health check may reduce idle sleep if it creates inbound traffic, but cannot prevent Render restarts, evictions, resource kills, or monthly free-hour limits. It is not 24/7 availability.

## 7. Test evidence and what is not proven

Verified from GitHub Actions:
- Server 2 latest five main-branch CI runs are successful, including the current main commit.
- A separate PR branch (fix/baileys-text-pairing-safe) had a failed CI run; it is not the audited main branch. Investigate it if that branch is later selected.
- Server 1's repository QA-REPORT.txt documents 34/34 tests and a 1,613-case command simulation from an earlier patch, but this audit did not execute those tests against the current main commit.
- No end-to-end integration test has proven Server 1 -> Server 2 -> Supabase -> Server 1 with a real tenant, real pairing QR, inbound message, and outbound reply.
- Render environment variable values were not visible in the service metadata; their presence and correctness remain unverified.
- UptimeRobot monitor configuration was not inspected or changed.

## 8. Recommended migration sequence

0. Preserve both production main branches and current working behavior. Keep all changes on migration/full-bot-engine.
1. Fix and test the WhatsApp session text serialization contract; verify one encrypted auth round-trip using a non-production test tenant.
2. Complete WhatsApp proxy wiring and add safe status synchronization, bounded QR/code lifetime, tenant authorization, rate limits, idempotency and retry behavior. Restore group-event handling only after verifying event parsing and group permissions.
3. Add durable job/event/lease schema with RLS policies and indexes after checking migration history; use idempotent migrations and no destructive table rewrites.
4. Move Telegram polling to Server 2 with one active poller per tenant, persistent update offset, dedupe and signed event relay.
5. Move TikTok Bridge ingress/egress to Server 2 after verifying the Bridge's exact contract and per-tenant signature model.
6. Extract command handling into Server 2 with dependency injection for tenant state, persistence, send adapters and AI. Keep Server 1 UI/auth and tester routes as authenticated proxy endpoints.
7. Add integration tests: cross-tenant denial, bad signature, duplicate webhook, duplicate job, worker restart/recovery, QR/code not leaked across tenants, WA DM + group path, Telegram duplicate updates, TikTok replay, send retry and dashboard status.
8. Run CI, deploy to a separate preview/test service if available, and perform owner-approved real-account smoke tests. Do not disable Server 1 legacy connectors until all platform tests pass.
9. Switch traffic by per-platform feature flags, monitor memory/error rates, and keep a one-click rollback to Server 1's existing runtime.

## 9. Explicit current status

Completed:
- Read both main repository trees and the key server/runtime/storage/handler files.
- Read both Supabase migrations and verified live table metadata, RLS policies, indexes and migration history.
- Inspected both Render services, recent events, metrics, deployments and GitHub Actions summaries.
- Identified an existing conditional WhatsApp proxy, confirmed Server 2 OOM at 512 MiB, and identified current cross-server persistence and group-message gaps.

Not done:
- No production source files moved.
- No Supabase schema changed.
- No Render environment variables changed.
- No UptimeRobot monitor created or edited.
- No production deploy triggered.
- No live pairing/message integration test performed.

This report is an audit artifact only. It is not a declaration that the full migration is complete.


## 10. First corrective patch on migration branch (2026-12-07)

Changes now committed on `migration/full-bot-engine` only:
- Server 2 `store.js`: serialize the AES-GCM envelope with `JSON.stringify` before writing to the Supabase `encrypted_payload TEXT` column. The existing reader already accepts both JSON text and object envelopes.
- Server 2 `server.js`: browser/Chromium adapters now require BOTH `WHATSAPP_BROWSER_ENGINES_ENABLED=true` and the explicit `WHATSAPP_BROWSER_ENGINES_CONFIRM=I_UNDERSTAND_BROWSER_MEMORY_RISK` acknowledgement. This prevents an old single env flag from silently re-enabling the high-memory fallback. Health output now lists only enabled adapters.
- Server 2 `store.test.js`: added a mocked-fetch encrypted session save/load round-trip test, including the text-column contract and tenant-scoped query.
- Server 1 `server.js`: WhatsApp stop/logout routes now catch worker-unavailable/502 errors and return a controlled 502 response. They only mark the connector disabled after the worker confirms stop/logout, avoiding an unhandled async route rejection and avoiding false dashboard state.
- Both `.env.example` files now document the worker settings and browser safety acknowledgement.

Validation status:
- Changes are committed to migration branches only.
- GitHub Actions CI PASSED for both migration branches: Server 1 syntax check + tenant isolation test; Server 2 syntax check + full Node test suite including the new encrypted-session round-trip test.
- No Render environment variables were changed, no Supabase data/schema was modified, and no production deploy was triggered.
- This patch does not yet migrate Telegram, TikTok, or command handlers, and does not solve the existing WhatsApp group-event relay gap.

- Draft review PRs created for review without merging:
  - Server 1: https://github.com/ubaydillahdaffa7-ops/Bot-Tiktok-KingDafzz-V2/pull/11
  - Server 2: https://github.com/ubaydillahdaffa7-ops/Bot-whatsap-kingdafzz-web/pull/11
