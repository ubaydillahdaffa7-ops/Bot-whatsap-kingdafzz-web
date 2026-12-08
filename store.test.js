import test from 'node:test';
import assert from 'node:assert/strict';

process.env.SUPABASE_URL = 'https://dafzz-test.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
process.env.DAFZZ_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const { loadSession, saveSession, listSessions } = await import('./store.js');
const tenantId = '123e4567-e89b-42d3-a456-426614174000';

test('encrypted WhatsApp session is serialized as text and can be read back', async () => {
  const originalFetch = globalThis.fetch;
  let storedRow = null;
  try {
    globalThis.fetch = async (url, options = {}) => {
      const method = options.method || 'GET';
      if (method === 'POST') {
        const body = JSON.parse(options.body);
        storedRow = body;
        return new Response(null, { status: 204 });
      }
      assert.match(String(url), new RegExp('user_id=eq\\.' + tenantId));
      assert.ok(String(url).includes('platform=eq.whatsapp'));
      return new Response(JSON.stringify(storedRow ? [storedRow] : []), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    };

    const session = { creds: { registered: true }, keys: { sample: 'encrypted-session-data' } };
    await saveSession(tenantId, 'whatsapp:baileys:auth', session);

    assert.ok(storedRow);
    assert.equal(typeof storedRow.encrypted_payload, 'string');
    assert.equal(storedRow.user_id, tenantId);
    assert.equal(storedRow.platform, 'whatsapp');
    assert.equal(storedRow.session_key, 'whatsapp:baileys:auth');
    assert.equal(storedRow.encrypted_payload.includes('encrypted-session-data'), false);

    const restored = await loadSession(tenantId, 'whatsapp:baileys:auth');
    assert.deepEqual(restored, session);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('Telegram bot credentials and polling offsets use the Telegram platform namespace', async () => {
  const originalFetch = globalThis.fetch;
  let storedRow = null;
  try {
    globalThis.fetch = async (url, options = {}) => {
      const method = options.method || 'GET';
      if (method === 'POST') {
        storedRow = JSON.parse(options.body);
        return new Response(null, { status: 204 });
      }
      assert.match(String(url), new RegExp('user_id=eq\\.' + tenantId));
      assert.ok(String(url).includes('platform=eq.telegram'));
      return new Response(JSON.stringify(storedRow ? [storedRow] : []), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    const value = { token: '123456:telegram-test-token' };
    await saveSession(tenantId, 'telegram:bot-token', value, 'telegram');
    assert.equal(storedRow.platform, 'telegram');
    assert.equal(storedRow.session_key, 'telegram:bot-token');
    assert.equal(typeof storedRow.encrypted_payload, 'string');
    assert.deepEqual(await loadSession(tenantId, 'telegram:bot-token', 'telegram'), value);
  } finally { globalThis.fetch = originalFetch; }
});


test('TikTok Bridge credentials are encrypted in the TikTok platform namespace', async () => {
  const originalFetch = globalThis.fetch;
  let storedRow = null;
  try {
    globalThis.fetch = async (_url, options = {}) => {
      if ((options.method || 'GET') === 'POST') {
        storedRow = JSON.parse(options.body);
        return new Response(null, { status: 204 });
      }
      return new Response(JSON.stringify(storedRow ? [storedRow] : []), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    const config = { bridgeBaseUrl: 'https://bridge.example', bridgeApiToken: 'secret-token', webhookSecret: 'webhook-secret', enabled: true };
    await saveSession(tenantId, 'tiktok:bridge-config', config, 'tiktok');
    assert.equal(storedRow.platform, 'tiktok');
    assert.equal(storedRow.session_key, 'tiktok:bridge-config');
    assert.equal(typeof storedRow.encrypted_payload, 'string');
    assert.equal(storedRow.encrypted_payload.includes('secret-token'), false);
    assert.deepEqual(await loadSession(tenantId, 'tiktok:bridge-config', 'tiktok'), config);
  } finally { globalThis.fetch = originalFetch; }
});


test('inbound queue listing uses a PostgREST SQL LIKE wildcard and tenant scope', async () => {
  const originalFetch = globalThis.fetch;
  let captured;
  try {
    globalThis.fetch = async (url, options = {}) => {
      captured = { url: String(url), method: options.method || 'GET' };
      return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    const rows = await listSessions(tenantId, 'inbound:telegram:', 'telegram');
    assert.deepEqual(rows, []);
    const params = new URL(captured.url).searchParams;
    assert.equal(params.get('user_id'), 'eq.' + tenantId);
    assert.equal(params.get('platform'), 'eq.telegram');
    assert.equal(params.get('session_key'), 'like.inbound:telegram:%');
  } finally { globalThis.fetch = originalFetch; }
});

test('saving a null session deletes only the exact tenant platform session', async () => {
  const originalFetch = globalThis.fetch;
  let captured;
  try {
    globalThis.fetch = async (url, options = {}) => {
      captured = { url: String(url), method: options.method || 'GET', headers: options.headers || {} };
      return new Response(null, { status: 204 });
    };
    await saveSession(tenantId, 'inbound:telegram:evt-1', null, 'telegram');
    assert.equal(captured.method, 'DELETE');
    const params = new URL(captured.url).searchParams;
    assert.equal(params.get('user_id'), 'eq.' + tenantId);
    assert.equal(params.get('platform'), 'eq.telegram');
    assert.equal(params.get('session_key'), 'eq.inbound:telegram:evt-1');
  } finally { globalThis.fetch = originalFetch; }
});
