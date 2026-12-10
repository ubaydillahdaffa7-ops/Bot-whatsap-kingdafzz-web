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
  function withLock(lockKey, callback) {
    const previous = locks.get(lockKey) || Promise.resolve();
    const current = previous.catch(() => {}).then(callback);
    locks.set(lockKey, current);
    return current.finally(() => { if (locks.get(lockKey) === current) locks.delete(lockKey); });
  }
  async function drainPending(tenantId, platform) {
    const prefix = 'inbound:' + String(platform) + ':';
    const pending = await listPending(tenantId, prefix, platform);
    const ordered = pending.slice().sort((a, b) => {
      const left = Date.parse(a.payload?.receivedAt || '') || 0;
      const right = Date.parse(b.payload?.receivedAt || '') || 0;
      return left - right || a.sessionKey.localeCompare(b.sessionKey);
    });
    let delivered = 0;
    for (const record of ordered.slice(0, maxPending)) {
      await deliver({ ...record, tenantId: String(tenantId) });
      await deletePending(tenantId, record.sessionKey, platform);
      delivered += 1;
    }
    return { accepted: true, delivered, queued: Math.max(0, pending.length - delivered) };
  }
  function enqueueAndRelay(input) {
    const lockKey = String(input.tenantId) + ':' + String(input.platform);
    return withLock(lockKey, async () => {
      const prefix = 'inbound:' + String(input.platform) + ':';
      const sessionKey = prefix + stableEventId(input.event);
      const payload = {
        tenantId: String(input.tenantId), platform: String(input.platform),
        engine: String(input.engine || 'unknown'), event: input.event, receivedAt: now()
      };
      await savePending(input.tenantId, sessionKey, payload, input.platform);
      return drainPending(input.tenantId, input.platform);
    });
  }
  enqueueAndRelay.drain = (tenantId, platform) => withLock(String(tenantId) + ':' + String(platform), () => drainPending(tenantId, platform));
  return enqueueAndRelay;
}
