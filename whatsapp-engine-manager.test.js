import test from 'node:test';
import assert from 'node:assert/strict';
import { createWhatsAppEngineManager } from './whatsapp-engine-manager.js';

test('pending Baileys link owns the slot and failover stops it before starting next engine', async () => {
  const calls = [];
  let notify;
  let emit;
  const manager = createWhatsAppEngineManager({
    tenantId: 'tenant-1',
    loadSession: async (_tenant, key) => { calls.push('load:' + key); return null; },
    saveSession: async (_tenant, key) => calls.push('save:' + key),
    notifyOwner: async event => { notify = event; }
  });
  manager.register('baileys', {
    start: async options => {
      emit = options.onEngineEvent;
      return { pending: true, connected: false, status: 'waiting-for-link' };
    },
    stop: async () => calls.push('stop:baileys')
  });
  manager.register('whatsapp-web.js', {
    start: async () => { calls.push('start:webjs'); return { connected: true }; },
    stop: async () => calls.push('stop:webjs')
  });

  const result = await manager.connect();
  assert.equal(result.pending, true);
  assert.equal(manager.getStatus().status, 'waiting-for-link');
  emit({ type: 'disconnected', reason: 'test-disconnect' });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(manager.getStatus().activeEngine, 'whatsapp-web.js');
  assert.equal(manager.getStatus().status, 'connected');
  assert.ok(calls.indexOf('stop:baileys') < calls.indexOf('start:webjs'));
  assert.equal(notify.from, 'baileys');
  assert.equal(notify.to, 'whatsapp-web.js');
});

test('failed adapter is stopped before the next adapter starts', async () => {
  const calls = [];
  const manager = createWhatsAppEngineManager({
    tenantId: 'tenant-2',
    loadSession: async () => null,
    saveSession: async () => {}
  });
  manager.register('baileys', {
    start: async () => { calls.push('start:baileys'); throw new Error('startup failed'); },
    stop: async () => calls.push('stop:baileys')
  });
  manager.register('whatsapp-web.js', {
    start: async () => { calls.push('start:webjs'); return { connected: true }; },
    stop: async () => calls.push('stop:webjs')
  });
  await manager.connect();
  assert.deepEqual(calls, ['start:baileys', 'stop:baileys', 'start:webjs']);
});

test('manual disconnect stops the only active engine and clears manager state', async () => {
  const calls = [];
  const manager = createWhatsAppEngineManager({
    tenantId: 'tenant-3', loadSession: async () => null, saveSession: async () => {}
  });
  manager.register('baileys', {
    start: async () => ({ connected: true }),
    stop: async ({ reason }) => calls.push(reason)
  });
  await manager.connect();
  await manager.disconnect('user-request');
  assert.deepEqual(calls, ['user-request']);
  assert.equal(manager.getStatus().status, 'idle');
  assert.equal(manager.getStatus().activeEngine, null);
});


test('Owner is notified only after the replacement engine confirms connection', async () => {
  let notifyCount = 0;
  let backupEvent;
  const manager = createWhatsAppEngineManager({
    tenantId: 'tenant-notify',
    loadSession: async () => null,
    saveSession: async () => {},
    notifyOwner: async () => { notifyCount += 1; }
  });
  manager.register('baileys', {
    start: async options => { options.onEngineEvent({ type: 'disconnected', reason: 'test' }); return { pending: true }; },
    stop: async () => {}
  });
  manager.register('whatsapp-web.js', {
    start: async options => { backupEvent = options.onEngineEvent; return { pending: true, connected: false }; },
    stop: async () => {}
  });
  await manager.connect();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(manager.getStatus().status, 'waiting-for-link');
  assert.equal(notifyCount, 0);
  backupEvent({ type: 'connected' });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(manager.getStatus().status, 'connected');
  assert.equal(notifyCount, 1);
});


test('adapter null session payload deletes only its own tenant-scoped session slot', async () => {
  const calls = [];
  const manager = createWhatsAppEngineManager({
    tenantId: 'tenant-delete-test',
    loadSession: async () => null,
    saveSession: async (tenant, key, payload) => calls.push(['save', tenant, key, payload]),
    deleteSession: async (tenant, key) => calls.push(['delete', tenant, key])
  });
  manager.register('whatsapp-web.js', {
    start: async options => {
      await options.saveSession({ archive: 'encrypted-by-tenant-store' });
      await options.saveSession(null);
      return { pending: true, connected: false };
    },
    stop: async () => {}
  });

  await manager.connect();
  assert.deepEqual(calls, [
    ['save', 'tenant-delete-test', 'whatsapp:whatsapp-web.js:auth', { archive: 'encrypted-by-tenant-store' }],
    ['delete', 'tenant-delete-test', 'whatsapp:whatsapp-web.js:auth']
  ]);
});


test('duplicate disconnect events trigger only one failover and never start two engines together', async () => {
  const calls = [];
  let emitPrimary;
  let releaseBackup;
  let backupStarted = 0;
  let primaryStopped = false;
  let backupFinished = false;
  const manager = createWhatsAppEngineManager({
    tenantId: 'tenant-dedupe',
    loadSession: async (_tenant, key) => ({ key }),
    saveSession: async () => {}
  });
  manager.register('baileys', {
    start: async options => { emitPrimary = options.onEngineEvent; return { pending: true }; },
    stop: async () => { primaryStopped = true; calls.push('stop:baileys'); }
  });
  manager.register('whatsapp-web.js', {
    start: async () => {
      assert.equal(primaryStopped, true);
      backupStarted += 1;
      calls.push('start:webjs');
      await new Promise(resolve => { releaseBackup = resolve; });
      backupFinished = true;
      return { pending: true };
    },
    stop: async () => calls.push('stop:webjs')
  });

  await manager.connect();
  emitPrimary({ type: 'disconnected', reason: 'network-lost' });
  emitPrimary({ type: 'disconnected', reason: 'duplicate-network-lost' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(backupStarted, 1);
  assert.equal(backupFinished, false);
  releaseBackup();
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(backupStarted, 1);
  assert.equal(manager.getStatus().activeEngine, 'whatsapp-web.js');
  assert.deepEqual(calls, ['stop:baileys', 'start:webjs']);
});


test('duplicate connect while Baileys is waiting for QR reuses the active pending attempt', async () => {
  let starts = 0;
  const manager = createWhatsAppEngineManager({
    tenantId: 'tenant-duplicate-connect',
    loadSession: async () => null,
    saveSession: async () => {}
  });
  manager.register('baileys', {
    start: async () => {
      starts += 1;
      return { pending: true, connected: false, status: 'waiting-for-link' };
    },
    stop: async () => {}
  });
  const first = await manager.connect();
  const second = await manager.connect();
  assert.equal(first.pending, true);
  assert.equal(second.pending, true);
  assert.equal(second.reused, true);
  assert.equal(starts, 1);
  assert.equal(manager.getStatus().status, 'waiting-for-link');
});

test('a pending QR socket can be stopped and restarted with a phone number for text pairing without clearing auth', async () => {
  const calls = [];
  const manager = createWhatsAppEngineManager({
    tenantId: 'tenant-qr-to-text',
    loadSession: async () => ({ existingAuth: true }),
    saveSession: async () => { calls.push('save-session'); },
    deleteSession: async () => { calls.push('delete-session'); }
  });
  manager.register('baileys', {
    start: async options => {
      calls.push(options.phoneNumber ? 'start:text:' + options.phoneNumber : 'start:qr');
      return options.phoneNumber
        ? { pending: true, connected: false, pairingCode: 'ABCD1234' }
        : { pending: true, connected: false, qr: 'qr-data' };
    },
    stop: async ({ reason }) => calls.push('stop:' + reason)
  });

  const qr = await manager.connect();
  assert.equal(qr.pending, true);
  assert.equal(manager.getStatus().status, 'waiting-for-link');
  await manager.disconnect('switch-to-text-pairing');
  const textPair = await manager.connect({ phoneNumber: '628123456789' });

  assert.equal(textPair.pending, true);
  assert.deepEqual(calls, [
    'start:qr',
    'stop:switch-to-text-pairing',
    'start:text:628123456789'
  ]);
  assert.equal(calls.includes('delete-session'), false);
});

test('Baileys text pairing receives a longer startup timeout than normal QR startup', async () => {
  const manager = createWhatsAppEngineManager({
    tenantId: 'tenant-pairing-timeout',
    loadSession: async () => null,
    saveSession: async () => {},
    startupTimeoutMs: 20,
    pairingTimeoutMs: 140
  });
  manager.register('baileys', {
    start: async options => {
      if (options.phoneNumber) await new Promise(resolve => setTimeout(resolve, 65));
      return { pending: true, connected: false, pairingCode: options.phoneNumber ? 'ABCD1234' : '' };
    },
    stop: async () => {}
  });
  const result = await manager.connect({ phoneNumber: '628123456789' });
  assert.equal(result.pending, true);
  assert.equal(result.pairingCode, 'ABCD1234');
});



test('an in-flight engine startup can be cancelled before restarting with text pairing', async () => {
  let releaseStart; let started = false; let stopped = false;
  const manager = createWhatsAppEngineManager({ tenantId: 'tenant-cancel-startup', loadSession: async () => null, saveSession: async () => {} });
  manager.register('baileys', {
    start: async () => { started = true; await new Promise(resolve => { releaseStart = resolve; }); return { pending: true, connected: false }; },
    stop: async () => { stopped = true; releaseStart?.(); }
  });
  const inFlight = manager.connect();
  while (!started) await new Promise(resolve => setTimeout(resolve, 1));
  assert.equal(await manager.cancelPendingConnect('switch-to-text-pairing'), true);
  await assert.rejects(inFlight);
  assert.equal(stopped, true);
  assert.equal(manager.getStatus().activeEngine, null);
});


test('cancellation during session loading prevents a stale adapter startup', async () => {
  let releaseSession; let sessionLoading = false; let adapterStarts = 0; let adapterStops = 0;
  const manager = createWhatsAppEngineManager({
    tenantId: 'tenant-cancel-session-load',
    loadSession: async () => { sessionLoading = true; await new Promise(resolve => { releaseSession = resolve; }); return null; },
    saveSession: async () => {}
  });
  manager.register('baileys', {
    start: async () => { adapterStarts += 1; return { pending: true }; },
    stop: async () => { adapterStops += 1; }
  });
  const inFlight = manager.connect();
  while (!sessionLoading) await new Promise(resolve => setTimeout(resolve, 1));
  const cancellation = manager.cancelPendingConnect('switch-to-text-pairing');
  await new Promise(resolve => setTimeout(resolve, 1));
  releaseSession();
  await cancellation;
  await assert.rejects(inFlight);
  assert.equal(adapterStarts, 0);
  assert.equal(adapterStops, 1);
});
