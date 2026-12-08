import test from 'node:test';
import assert from 'node:assert/strict';

process.env.SUPABASE_URL = 'https://dafzz-test.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
process.env.DAFZZ_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const { loadSession, saveSession } = await import('./store.js');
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
