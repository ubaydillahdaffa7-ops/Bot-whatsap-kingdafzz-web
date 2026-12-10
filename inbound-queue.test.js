import test from 'node:test';
import assert from 'node:assert/strict';
import { createInboundQueue } from './inbound-queue.js';

test('inbound relay persists before delivery and retries queued events in order', async () => {
  const rows = new Map();
  const delivered = [];
  let failFirst = true;
  const queue = createInboundQueue({
    listPending: async (_tenant, prefix) => [...rows.entries()].filter(([key]) => key.startsWith(prefix)).map(([sessionKey, payload]) => ({ sessionKey, payload })),
    savePending: async (_tenant, key, payload) => rows.set(key, structuredClone(payload)),
    deletePending: async (_tenant, key) => rows.delete(key),
    deliver: async record => {
      if (failFirst) { failFirst = false; throw new Error('main server unavailable'); }
      delivered.push(record.payload.event.id);
    },
    now: (() => { let i = 0; return () => new Date(1700000000000 + i++ * 1000).toISOString(); })()
  });
  const tenant = '123e4567-e89b-42d3-a456-426614174000';
  await assert.rejects(queue({ tenantId: tenant, platform: 'tiktok', engine: 'bridge', event: { id: 'evt-1' } }), /unavailable/);
  assert.equal(rows.size, 1);
  await queue({ tenantId: tenant, platform: 'tiktok', engine: 'bridge', event: { id: 'evt-2' } });
  assert.deepEqual(delivered, ['evt-1', 'evt-2']);
  assert.equal(rows.size, 0);
});

test('provider event IDs produce stable queue keys and are safe to retry', async () => {
  const rows = new Map();
  let delivered = 0;
  const queue = createInboundQueue({
    listPending: async (_tenant, prefix) => [...rows.entries()].filter(([key]) => key.startsWith(prefix)).map(([sessionKey, payload]) => ({ sessionKey, payload })),
    savePending: async (_tenant, key, payload) => rows.set(key, payload),
    deletePending: async (_tenant, key) => rows.delete(key),
    deliver: async () => { delivered += 1; },
    now: () => new Date().toISOString()
  });
  const input = { tenantId: 'tenant-a', platform: 'telegram', engine: 'telegram-bot-api', event: { update_id: 77 } };
  await queue(input);
  await queue(input);
  assert.equal(delivered, 2);
  assert.equal(rows.size, 0);
});

test('concurrent inbound events for one tenant are serialized', async () => {
  const rows = new Map();
  const order = [];
  const queue = createInboundQueue({
    listPending: async (_tenant, prefix) => [...rows.entries()].filter(([key]) => key.startsWith(prefix)).map(([sessionKey, payload]) => ({ sessionKey, payload })),
    savePending: async (_tenant, key, payload) => { await new Promise(resolve => setTimeout(resolve, 2)); rows.set(key, payload); },
    deletePending: async (_tenant, key) => rows.delete(key),
    deliver: async record => { order.push(record.payload.event.id); await new Promise(resolve => setTimeout(resolve, 2)); }
  });
  await Promise.all([
    queue({ tenantId: 'tenant-b', platform: 'whatsapp', engine: 'baileys', event: { id: 'one' } }),
    queue({ tenantId: 'tenant-b', platform: 'whatsapp', engine: 'baileys', event: { id: 'two' } })
  ]);
  assert.deepEqual(order, ['one', 'two']);
});
