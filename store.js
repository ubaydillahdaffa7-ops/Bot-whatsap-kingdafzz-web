import crypto from 'node:crypto';

const SUPABASE_URL = String(process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SERVICE_KEY = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '');
const ENCRYPTION_KEY = String(process.env.DAFZZ_ENCRYPTION_KEY || '');

function keyBytes() {
  if (!/^[a-f0-9]{64}$/i.test(ENCRYPTION_KEY)) throw new Error('DAFZZ_ENCRYPTION_KEY harus berupa 64 karakter heksadesimal.');
  return Buffer.from(ENCRYPTION_KEY, 'hex');
}
function encrypt(payload) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBytes(), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  return { version: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
}
function decrypt(envelope) {
  if (typeof envelope === 'string') envelope = JSON.parse(envelope);
  if (!envelope || envelope.version !== 1) throw new Error('Format sesi terenkripsi tidak dikenal.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyBytes(), Buffer.from(envelope.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
  const clear = Buffer.concat([decipher.update(Buffer.from(envelope.data, 'base64')), decipher.final()]);
  return JSON.parse(clear.toString('utf8'));
}
function assertConfig() {
  if (!SUPABASE_URL || !SERVICE_KEY) throw new Error('Supabase worker belum dikonfigurasi.');
}
async function request(path, options = {}) {
  assertConfig();
  const response = await fetch(SUPABASE_URL + path, {
    ...options,
    headers: {
      apikey: SERVICE_KEY,
      Authorization: 'Bearer ' + SERVICE_KEY,
      'Content-Type': 'application/json',
      ...(options.headers || {})
    },
    signal: AbortSignal.timeout(12000)
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error('Penyimpanan sesi gagal (HTTP ' + response.status + '): ' + detail.slice(0, 160));
  }
  if (response.status === 204) return null;
  return response.json().catch(() => null);
}
export async function loadSession(tenantId, sessionKey, platform = 'whatsapp') {
  const q = new URLSearchParams({
    select: 'encrypted_payload,metadata',
    user_id: 'eq.' + tenantId,
    platform: 'eq.' + platform,
    session_key: 'eq.' + sessionKey,
    limit: '1'
  });
  const rows = await request('/rest/v1/dafzz_platform_sessions?' + q.toString());
  if (!rows?.[0]?.encrypted_payload) return null;
  return decrypt(rows[0].encrypted_payload);
}
export async function saveSession(tenantId, sessionKey, payload, platform = 'whatsapp') {
  const q = new URLSearchParams({ on_conflict: 'user_id,platform,session_key' });
  if (payload == null) {
    const del = new URLSearchParams({
      user_id: 'eq.' + tenantId,
      platform: 'eq.' + platform,
      session_key: 'eq.' + sessionKey
    });
    await request('/rest/v1/dafzz_platform_sessions?' + del.toString(), {
      method: 'DELETE',
      headers: { Prefer: 'return=minimal' }
    });
    return;
  }
  await request('/rest/v1/dafzz_platform_sessions?' + q.toString(), {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify({
      user_id: tenantId,
      platform,
      session_key: sessionKey,
      encrypted_payload: JSON.stringify(encrypt(payload)),
      metadata: { engine: sessionKey.split(':')[1], storage: 'encrypted-supabase' },
      updated_at: new Date().toISOString()
    })
  });
}
export async function listSessions(tenantId, prefix, platform = 'whatsapp') {
  const q = new URLSearchParams({
    select: 'session_key,encrypted_payload,metadata,updated_at',
    user_id: 'eq.' + tenantId,
    platform: 'eq.' + platform,
    session_key: 'like.' + String(prefix || '') + '%',
    order: 'updated_at.asc',
    limit: '201'
  });
  const rows = await request('/rest/v1/dafzz_platform_sessions?' + q.toString());
  return (Array.isArray(rows) ? rows : []).map(row => {
    let envelope = row.encrypted_payload;
    if (typeof envelope === 'string') envelope = JSON.parse(envelope);
    return { sessionKey: String(row.session_key || ''), payload: decrypt(envelope), updatedAt: row.updated_at || null };
  });
}

export function storageReady() {
  return Boolean(SUPABASE_URL && SERVICE_KEY && /^[a-f0-9]{64}$/i.test(ENCRYPTION_KEY));
}


// Load the encrypted per-tenant application config written by Server 1.
// The service-role key is server-only; every read is scoped to one user_id.
export async function loadUserConfig(tenantId) {
  const q = new URLSearchParams({ select: 'general_config', user_id: 'eq.' + String(tenantId), limit: '1' });
  const rows = await request('/rest/v1/dafzz_user_configs?' + q.toString());
  if (!rows?.[0]?.general_config) return null;
  return decrypt(rows[0].general_config);
}
