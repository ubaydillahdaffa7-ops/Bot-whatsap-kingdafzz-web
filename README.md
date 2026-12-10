# Bot-whatsap-kingdafzz-web

Dedicated multi-platform worker host for the DAFZZ bot platform.

## Current implementation

- The Server 1 command-engine modules have been staged here: `bot.js`, `bot-commands.js`, `extra-commands.js`, `ai.js`, `group-manager.js`, and `tools.json`.
- `bot-runtime-context.js` and `bot-runtime-store.js` load encrypted tenant configuration and persist isolated bot runtime state in Supabase.
- `bot-engine.js` dispatches WhatsApp, Telegram, and TikTok events to the moved command handlers.
- Server 1 has gated proxy endpoints for command testing and remote tool-session status. These remain disabled until integration tests pass.
- Local processing is controlled by `BOT_ENGINE_LOCAL_ENABLED=false`; Server 1 proxy mode is controlled by `BOT_ENGINE_REMOTE_ENABLED=false`.

- Isolated engine manager with serialized connect/disconnect and automatic failover lifecycle.
- Baileys adapter enabled by default.
- Independent adapter modules are included for `whatsapp-web.js`, WPPConnect, and open-wa.
- Browser engines are intentionally disabled by default until their packages, Chromium runtime, persistent session storage, and sufficient host resources have been verified.
- Per-account sessions are encrypted with AES-256-GCM before storage in the existing Supabase `dafzz_platform_sessions` table.
- Internal API is protected by a server-only bearer secret and validates tenant UUIDs.

## Required environment variables

| Variable | Purpose |
| --- | --- |
| `PORT` | Render port; Render supplies this automatically |
| `WHATSAPP_WORKER_SECRET` | Long random secret shared only with the main DAFZZ server |
| `SUPABASE_URL` | Existing Supabase project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | Server-only Supabase service role key |
| `DAFZZ_ENCRYPTION_KEY` | Same 32-byte hex encryption key used by the main server |
| `APP_DATA_DIR` | Optional local temporary auth directory; defaults to `.data` |
| `WHATSAPP_BROWSER_ENGINES_ENABLED` | Keep `false` until browser packages/runtime and host capacity pass tests |
| `WHATSAPP_MAIN_WEBHOOK_URL` | Optional signed inbound relay target |
| `WHATSAPP_MAIN_WEBHOOK_SECRET` | Secret for the inbound relay signature |

Never commit secrets to this repository. Do not expose the Supabase service-role key to a browser or public client.

## Internal API

All routes except `GET /healthz` require:

```http
Authorization: Bearer <WHATSAPP_WORKER_SECRET>
```

- `GET /internal/status?tenantId=<uuid>`
- `POST /internal/connect` with `{ "tenantId": "<uuid>", "method": "qr" }`
- `POST /internal/connect` with `{ "tenantId": "<uuid>", "method": "text", "phoneNumber": "<country-code-number>" }`
- `POST /internal/disconnect` with `{ "tenantId": "<uuid>" }`
- `POST /internal/send` with `{ "tenantId": "<uuid>", "chatId": "<chat-id>", "message": "..." }`

## Important deployment boundary

The command-engine code is now staged on the migration branch, but it is not active by default. Keep both `BOT_ENGINE_LOCAL_ENABLED` and `BOT_ENGINE_REMOTE_ENABLED` false until CI and end-to-end tenant-isolation, message, tool-session, and recovery tests pass. Do not disable Server 1's legacy handlers until cutover is explicitly approved. Do not enable browser engines on a 512 MB Free instance.

The main bot service and its existing Baileys connection must not be removed as part of this staged rollout.
