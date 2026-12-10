import test from 'node:test';
import assert from 'node:assert/strict';

process.env.SUPABASE_URL = 'https://telegram-worker-test.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
process.env.DAFZZ_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
process.env.WHATSAPP_MAIN_WEBHOOK_URL = 'https://main.example/internal/whatsapp/events';
process.env.WHATSAPP_MAIN_WEBHOOK_SECRET = 'test-relay-secret';

const { startTelegramWorker, stopTelegramWorker } = await import('./telegram-worker.js');
const tenantId = '123e4567-e89b-42d3-a456-426614174000';

test('Telegram worker stores its token encrypted, relays updates, and persists offset per tenant', async () => {
  const originalFetch = globalThis.fetch;
  const rows = new Map();
  let updates = 0;
  let relayed = 0;
  const keyFor = (url, body) => body.user_id + ':' + body.platform + ':' + body.session_key;
  try {
    globalThis.fetch = async (input, options = {}) => {
      const url = String(input);
      if (url.startsWith('https://telegram-worker-test.supabase.co/')) {
        const method = options.method || 'GET';
        if (method === 'POST') {
          const body = JSON.parse(options.body);
          rows.set(keyFor(url, body), body);
          return new Response(null, { status: 204 });
        }
        if (method === 'DELETE') {
          const params = new URL(url).searchParams;
          const key = params.get('user_id').replace('eq.', '') + ':' + params.get('platform').replace('eq.', '') + ':' + params.get('session_key').replace('eq.', '');
          rows.delete(key);
          return new Response(null, { status: 204 });
        }
        const params = new URL(url).searchParams;
        const user = params.get('user_id').replace('eq.', '');
        const platform = params.get('platform').replace('eq.', '');
        const sessionFilter = params.get('session_key') || '';
        if (sessionFilter.startsWith('like.')) {
          const prefix = sessionFilter.slice(5).replace(/%$/, '');
          const matches = [...rows.entries()].filter(([key]) => key.startsWith(user + ':' + platform + ':' + prefix)).map(([, row]) => row);
          return new Response(JSON.stringify(matches), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        const key = user + ':' + platform + ':' + sessionFilter.replace('eq.', '');
        const row = rows.get(key);
        return new Response(JSON.stringify(row ? [row] : []), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('api.telegram.org') && url.endsWith('/getMe')) {
        return Response.json({ ok: true, result: { id: 12345, username: 'dafzz_test_bot', first_name: 'DAFZZ' } });
      }
      if (url.includes('api.telegram.org') && url.endsWith('/getWebhookInfo')) {
        return Response.json({ ok: true, result: { url: '' } });
      }
      if (url.includes('api.telegram.org') && url.includes('/getUpdates?')) {
        await new Promise(resolve => setTimeout(resolve, 15));
        updates += 1;
        const result = updates === 1 ? [{ update_id: 77, message: { text: 'hello' } }] : [];
        return Response.json({ ok: true, result });
      }
      if (url === process.env.WHATSAPP_MAIN_WEBHOOK_URL) {
        relayed += 1;
        const body = JSON.parse(options.body);
        assert.equal(body.platform, 'telegram');
        assert.equal(body.tenantId, tenantId);
        assert.equal(body.event.updates[0].update_id, 77);
        return Response.json({ ok: true });
      }
      throw new Error('Unexpected fetch URL: ' + url);
    };

    const status = await startTelegramWorker(tenantId, '123456:abcdefghijklmnopqrstuvwxyz0123456789');
    assert.equal(status.username, 'dafzz_test_bot');
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && !rows.has(tenantId + ':telegram:telegram:update-offset')) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(relayed, 1);
    const tokenRow = rows.get(tenantId + ':telegram:telegram:bot-token');
    const offsetRow = rows.get(tenantId + ':telegram:telegram:update-offset');
    assert.ok(tokenRow);
    assert.equal(typeof tokenRow.encrypted_payload, 'string');
    assert.equal(tokenRow.encrypted_payload.includes('abcdefghijklmnopqrstuvwxyz'), false);
    assert.ok(offsetRow);
    await stopTelegramWorker(tenantId);
  } finally {
    await stopTelegramWorker(tenantId);
    globalThis.fetch = originalFetch;
  }
});
