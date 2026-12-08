import crypto from 'node:crypto';

function stableEventId(event) {
  const messages = Array.isArray(event?.messages) ? event.messages : [];
  const messageIds = messages.map(item => String(item?.key?.id || '')).filter(Boolean);
  const value = event?.update_id ?? event?.id ?? event?.event_id
    ?? event?.updates?.[0]?.update_id
    ?? (messageIds.length ? messageIds.join(':') : '');
  if (value !== '') return String(value).slice(0, 180);
  return crypto.createHash('sha256').update(JSON.stringify(event ?? null)).digest('hex');
}

export function createInboundQueue({ listPending, savePending, deletePending, deliver, now = () => new Date().toISOString(), maxPending = 200 }) {
  if (![listPending, savePending, deletePending, deliver].every(fn => typeof fn === 'function')) {
    throw new TypeError('Adapter antrean pesan masuk tidak lengkap.');
  }
  const locks = new Map();
  async function run(input) {
    const { tenantId, platform, engine, event } = input;
    const prefix = 'inbound:' + String(platform) + ':';
    const sessionKey = prefix + stableEventId(event);
    const payload = { tenantId: String(tenantId), platform: String(platform), engine: String(engine || 'unknown'), event, receivedAt: now() };
    await savePending(tenantId, sessionKey, payload, platform);
    const pending = await listPending(tenantId, prefix, platform);
    if (pending.length > maxPending) throw new Error('Antrean pesan masuk penuh; pesan disimpan dan menunggu pengiriman ulang.');
    const ordered = pending.slice().sort((a, b) => {
      const left = Date.parse(a.payload?.receivedAt || '') || 0;
      const right = Date.parse(b.payload?.receivedAt || '') || 0;
      return left - right || a.sessionKey.localeCompare(b.sessionKey);
    });
    let delivered = 0;
    for (const record of ordered) {
      await deliver({ ...record, tenantId: String(tenantId) });
      await deletePending(tenantId, record.sessionKey, platform);
      delivered += 1;
    }
    return { accepted: true, delivered, queued: 0 };
  }
  return function enqueueAndRelay(input) {
    const lockKey = String(input.tenantId) + ':' + String(input.platform);
    const previous = locks.get(lockKey) || Promise.resolve();
    const current = previous.catch(() => {}).then(() => run(input));
    locks.set(lockKey, current);
    return current.finally(() => { if (locks.get(lockKey) === current) locks.delete(lockKey); });
  };
}
