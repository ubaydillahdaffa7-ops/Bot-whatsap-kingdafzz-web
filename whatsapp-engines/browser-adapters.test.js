import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createWhatsAppWebJsAdapter } from './whatsapp-webjs-adapter.js';
import { createWppConnectAdapter } from './wppconnect-adapter.js';
import { createOpenWaAdapter } from './open-wa-adapter.js';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const qrEncoder = { toDataURL: async value => 'data:image/png;base64,' + value };

test('whatsapp-web.js adapter reports QR as pending and cancels cleanly', async () => {
  let instance;
  class FakeRemoteAuth { constructor(options) { Object.assign(this, options); } }
  class FakeClient extends EventEmitter {
    constructor(options) { super(); this.options = options; instance = this; }
    initialize() { setImmediate(() => this.emit('qr', 'webjs-qr')); return Promise.resolve(); }
    async destroy() { this.destroyed = true; }
    async sendMessage(chatId, body) { return { chatId, body }; }
  }
  let persisted;
  const adapter = createWhatsAppWebJsAdapter({
    dataDir: '/tmp/dafzz-webjs-test',
    loadDependencies: async () => ({ Client: FakeClient, RemoteAuth: FakeRemoteAuth, QRCode: qrEncoder })
  });
  const savedArchive = Buffer.from('previous-remote-auth-archive').toString('base64');
  const result = await adapter.start({ tenantId: 'webjs-test', session: { zipBase64: savedArchive }, saveSession: async value => { persisted = value; } });
  assert.equal(result.pending, true);
  assert.match(result.qr, /^data:image\/png;base64,/);
  const remote = instance.options.authStrategy;
  assert.equal(await remote.store.sessionExists({ session: 'RemoteAuth-' + remote.clientId }), true);
  const restorePath = path.join(remote.dataPath, 'restore.zip');
  await remote.store.extract({ session: 'RemoteAuth-' + remote.clientId, path: restorePath });
  assert.equal((await fs.readFile(restorePath)).toString(), 'previous-remote-auth-archive');
  const archivePath = path.join(remote.dataPath, 'RemoteAuth-' + remote.clientId + '.zip');
  await fs.writeFile(archivePath, Buffer.from('mock-remote-auth-archive'));
  await remote.store.save({ session: 'RemoteAuth-' + remote.clientId });
  assert.match(persisted.zipBase64, /^[A-Za-z0-9+/]+=*$/);
  await adapter.clearSession();
  assert.equal(instance.destroyed, true);
  assert.equal(persisted, null);
  assert.equal(adapter.getStatus().status, 'logged-out');
});

test('WPPConnect adapter returns QR while client.start is pending and never reports connected early', async () => {
  let createOptions;
  let finishStart;
  let startCalled = false;
  const fakeClient = {
    start: () => {
      startCalled = true;
      setImmediate(() => createOptions.catchQR('data:image/png;base64,dummy'));
      return new Promise(resolve => { finishStart = () => resolve(fakeClient); });
    },
    close: async () => {},
    onMessage: () => {},
    sendText: async () => ({ ok: true })
  };
  const adapter = createWppConnectAdapter({
    dataDir: '/tmp/dafzz-wpp-test',
    loadDependencies: async () => ({
      create: options => { createOptions = options; return Promise.resolve(fakeClient); }
    })
  });
  let persisted = null;
  const starting = adapter.start({
    tenantId: 'wpp-test',
    session: { WABrowserId: 'restored-token' },
    saveSession: async value => { persisted = value; }
  });
  const result = await starting;
  assert.equal(startCalled, true);
  assert.equal(result.pending, true);
  assert.match(result.qr, /^data:image\/png;base64,/);
  assert.equal(adapter.getStatus().connected, false);
  const tokenName = (await createOptions.tokenStore.listTokens())[0];
  assert.equal((await createOptions.tokenStore.getToken(tokenName)).WABrowserId, 'restored-token');
  assert.equal(await createOptions.tokenStore.setToken(tokenName, { WABrowserId: 'fresh-token' }), true);
  assert.equal(persisted.WABrowserId, 'fresh-token');
  finishStart();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(adapter.getStatus().connected, true);
  assert.equal(typeof createOptions.statusFind, 'function');
  await adapter.stop();
});

test('WPPConnect adapter refuses readiness when client.start is missing', async () => {
  const adapter = createWppConnectAdapter({
    dataDir: '/tmp/dafzz-wpp-no-start',
    loadDependencies: async () => ({ create: async () => ({ sendText: async () => {} }) })
  });
  await assert.rejects(() => adapter.start({ tenantId: 'wpp-no-start' }), /tanpa start/);
  assert.equal(adapter.getStatus().connected, false);
});

test('open-wa v5 adapter restores encrypted session data and persists updates per tenant', async () => {
  const ev = new EventEmitter();
  let createOptions;
  const saved = [];
  const key = Buffer.alloc(32, 7).toString('base64');
  const adapter = createOpenWaAdapter({
    dataDir: '/tmp/dafzz-openwa-test',
    sessionDataEncryptionKey: key,
    loadDependencies: async () => ({
      ev,
      QRCode: qrEncoder,
      create: options => {
        createOptions = options;
        setImmediate(() => ev.emit('launch.auth.qr.generated', { details: { qr: 'openwa-qr' } }, options.sessionId));
        return new Promise(() => {});
      }
    })
  });
  const previousSession = { auth: 'encrypted-auth', data: 'encrypted-data' };
  const starting = adapter.start({
    tenantId: 'openwa-test',
    session: previousSession,
    saveSession: async value => { saved.push(value); }
  });
  const result = await starting;
  assert.equal(result.pending, true);
  assert.equal(createOptions.sessionData, previousSession);
  assert.equal(createOptions.sessionDataEncryptionKey, key);
  ev.emit('sessionData.**', { auth: 'new-auth', data: 'new-data' }, createOptions.sessionId, 'sessionData');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(saved, [{ auth: 'new-auth', data: 'new-data' }]);
  await adapter.stop();
  assert.equal(ev.listenerCount('launch.auth.qr.generated'), 0);
  await adapter.clearSession();
  assert.deepEqual(saved, [{ auth: 'new-auth', data: 'new-data' }, null]);
});
test('browser adapters reuse an existing pending link attempt instead of opening a second session', async () => {
  let webClients = 0;
  class FakeRemoteAuth { constructor(options) { Object.assign(this, options); } }
  class FakeWebClient extends EventEmitter {
    constructor() { super(); webClients += 1; }
    initialize() { setImmediate(() => this.emit('qr', 'single-webjs-qr')); return Promise.resolve(); }
    async destroy() {}
  }
  const web = createWhatsAppWebJsAdapter({
    dataDir: '/tmp/dafzz-webjs-single',
    loadDependencies: async () => ({ Client: FakeWebClient, RemoteAuth: FakeRemoteAuth, QRCode: qrEncoder })
  });
  const webFirst = await web.start({ tenantId: 'webjs-single' });
  const webSecond = await web.start({ tenantId: 'webjs-single' });
  assert.equal(webFirst.pending, true);
  assert.equal(webSecond.reused, true);
  assert.equal(webClients, 1);
  await web.stop();

  let wppCreates = 0;
  let wppOptions;
  const wpp = createWppConnectAdapter({
    dataDir: '/tmp/dafzz-wpp-single',
    loadDependencies: async () => ({
      create: options => {
        wppCreates += 1; wppOptions = options;
        return Promise.resolve({ start: async () => new Promise(() => {}), close: async () => {} });
      }
    })
  });
  const wppFirstPromise = wpp.start({ tenantId: 'wpp-single' });
  const wppDeadline = Date.now() + 1500;
  while (!wppOptions && Date.now() < wppDeadline) await wait(5);
  assert.ok(wppOptions, 'WPPConnect create() should be invoked');
  await wppOptions.catchQR('data:image/png;base64,dummy');
  const wppFirst = await wppFirstPromise;
  const wppSecond = await wpp.start({ tenantId: 'wpp-single' });
  assert.equal(wppFirst.pending, true);
  assert.equal(wppSecond.reused, true);
  assert.equal(wppCreates, 1);
  await wpp.stop();

  const openEvents = new EventEmitter();
  let openCreates = 0;
  const open = createOpenWaAdapter({
    dataDir: '/tmp/dafzz-openwa-single',
    sessionDataEncryptionKey: Buffer.alloc(32, 9).toString('base64'),
    loadDependencies: async () => ({
      ev: openEvents,
      QRCode: qrEncoder,
      create: options => {
        openCreates += 1;
        setImmediate(() => openEvents.emit('launch.auth.qr.generated', { details: { qr: 'open-single' } }, options.sessionId));
        return new Promise(() => {});
      }
    })
  });
  const openFirst = await open.start({ tenantId: 'open-single' });
  const openSecond = await open.start({ tenantId: 'open-single' });
  assert.equal(openFirst.pending, true);
  assert.equal(openSecond.reused, true);
  assert.equal(openCreates, 1);
  await open.stop();
});

test('Open-WA closes a browser client that finishes launching after cancellation', async () => {
  const ev = new EventEmitter();
  let releaseCreate;
  let stopCount = 0;
  const adapter = createOpenWaAdapter({
    dataDir: '/tmp/dafzz-openwa-late-cleanup',
    sessionDataEncryptionKey: Buffer.alloc(32, 11).toString('base64'),
    loadDependencies: async () => ({
      ev,
      QRCode: qrEncoder,
      create: options => {
        setImmediate(() => ev.emit('launch.auth.qr.generated', { details: { qr: 'late-cleanup-qr' } }, options.sessionId));
        return new Promise(resolve => { releaseCreate = resolve; });
      }
    })
  });
  const starting = adapter.start({ tenantId: 'openwa-late-cleanup' });
  const deadline = Date.now() + 1500;
  while (!releaseCreate && Date.now() < deadline) await wait(5);
  assert.equal(typeof releaseCreate, 'function');
  const result = await starting;
  assert.equal(result.pending, true);
  await adapter.stop();
  releaseCreate({ stop: async () => { stopCount += 1; } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopCount, 1);
});
