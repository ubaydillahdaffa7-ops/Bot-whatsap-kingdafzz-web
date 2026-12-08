import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import crypto from 'node:crypto';
import path from 'node:path';
import { createBaileysAdapter } from './baileys-adapter.js';

const waitFor = async predicate => {
  const until = Date.now() + 1500;
  while (Date.now() < until) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('Timed out waiting for adapter event');
};

test('uses the live WhatsApp Web revision before the Baileys repository fallback', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'dafzz-wa-live-version-'));
  let socketOptions;
  let socket;
  let fallbackCalled = false;
  const adapter = createBaileysAdapter({
    dataDir,
    loadDependencies: async () => ({
      useMultiFileAuthState: async () => ({ state: { creds: { registered: false } }, saveCreds: async () => {} }),
      fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 1234567890], isLatest: true }),
      fetchLatestBaileysVersion: async () => { fallbackCalled = true; return { version: [2, 3000, 1111111111], isLatest: true }; },
      QRCode: { toDataURL: async value => 'data:image/png;base64,' + value },
      makeWASocket: options => {
        socketOptions = options;
        socket = { ev: new EventEmitter(), ws: { readyState: 1 }, end: () => {} };
        setImmediate(() => socket.ev.emit('connection.update', { qr: 'live-version-qr' }));
        return socket;
      }
    })
  });
  try {
    const result = await adapter.start({ tenantId: 'tenant-live-version', saveSession: async () => {} });
    assert.equal(result.pending, true);
    assert.deepEqual(socketOptions.version, [2, 3000, 1234567890]);
    assert.equal(fallbackCalled, false);
    await adapter.stop();
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test('QR mode returns a pending state and exposes the QR after library update', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'dafzz-wa-qr-'));
  let socket;
  const adapter = createBaileysAdapter({
    dataDir,
    loadDependencies: async () => ({
      useMultiFileAuthState: async () => ({ state: { creds: { registered: false } }, saveCreds: async () => {} }),
      QRCode: { toDataURL: async value => 'data:image/png;base64,' + value },
      makeWASocket: () => {
        socket = { ev: new EventEmitter(), ws: { readyState: 1 }, end: () => {} };
        setImmediate(() => socket.ev.emit('connection.update', { qr: 'qr-payload' }));
        return socket;
      }
    })
  });
  try {
    const result = await adapter.start({ tenantId: 'tenant-qr', saveSession: async () => {} });
    assert.equal(result.pending, true);
    assert.equal(result.connected, false);
    assert.match(result.qr, /^data:image\/png;base64,/);
    await waitFor(() => adapter.getStatus().qr.startsWith('data:image/png;base64,'));
    assert.equal(adapter.getStatus().status, 'waiting-for-link');
    await adapter.stop();
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test('text pairing is requested only after the websocket is open', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'dafzz-wa-code-'));
  let requestedPhone = '';
  const adapter = createBaileysAdapter({
    dataDir,
    loadDependencies: async () => ({
      useMultiFileAuthState: async () => ({ state: { creds: { registered: false } }, saveCreds: async () => {} }),
      makeWASocket: () => ({
        ev: new EventEmitter(), ws: { readyState: 1 }, end: () => {},
        requestPairingCode: async phone => { requestedPhone = phone; return 'ABCD-1234'; }
      })
    })
  });
  try {
    const result = await adapter.start({
      tenantId: 'tenant-code', phoneNumber: '6281234567890', saveSession: async () => {}
    });
    assert.equal(requestedPhone, '6281234567890');
    assert.equal(result.pairingCode, 'ABCD1234');
    assert.equal(result.pending, true);
    await adapter.stop();
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test('text pairing proceeds when Baileys emits QR before public ws.readyState becomes open', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'dafzz-wa-code-qr-ready-'));
  let requestedPhone = '';
  const adapter = createBaileysAdapter({
    dataDir,
    pairingSocketWaitMs: 500,
    loadDependencies: async () => ({
      useMultiFileAuthState: async () => ({ state: { creds: { registered: false } }, saveCreds: async () => {} }),
      makeWASocket: () => {
        const socket = {
          ev: new EventEmitter(),
          ws: { readyState: 0 },
          end: () => {},
          requestPairingCode: async phone => { requestedPhone = phone; return 'QRREADY1234'; }
        };
        setTimeout(() => socket.ev.emit('connection.update', { qr: 'registration-qr' }), 20);
        return socket;
      }
    })
  });
  try {
    const result = await adapter.start({
      tenantId: 'tenant-code-qr-ready',
      phoneNumber: '6281234567890',
      saveSession: async () => {}
    });
    assert.equal(requestedPhone, '6281234567890');
    assert.equal(result.pairingCode, 'QRREADY1234');
    assert.equal(result.pending, true);
    await adapter.stop();
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test('text pairing timeout reports the WebSocket error without masking it with a timer scope error', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'dafzz-wa-code-timeout-'));
  const adapter = createBaileysAdapter({
    dataDir,
    pairingStartupTimeoutMs: 100,
    pairingSocketWaitMs: 15,
    loadDependencies: async () => ({
      useMultiFileAuthState: async () => ({ state: { creds: { registered: false } }, saveCreds: async () => {} }),
      makeWASocket: () => ({ ev: new EventEmitter(), ws: { readyState: 0 }, end: () => {} })
    })
  });
  try {
    await assert.rejects(
      adapter.start({ tenantId: 'tenant-code-timeout', phoneNumber: '6281234567890', saveSession: async () => {} }),
      /WebSocket Baileys belum siap untuk kode pairing/
    );
    await adapter.stop();
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test('connected and disconnected socket events update state and lifecycle callback', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'dafzz-wa-life-'));
  let socket;
  const lifecycle = [];
  const adapter = createBaileysAdapter({
    dataDir,
    loadDependencies: async () => ({
      useMultiFileAuthState: async () => ({ state: { creds: {} }, saveCreds: async () => {} }),
      QRCode: { toDataURL: async value => 'data:image/png;base64,' + value },
      makeWASocket: () => {
        socket = {
          ev: new EventEmitter(), ws: { readyState: 1 }, end: () => {},
          sendMessage: async (chatId, message) => ({ chatId, message })
        };
        setImmediate(() => socket.ev.emit('connection.update', { qr: 'life-qr' }));
        return socket;
      }
    })
  });
  try {
    await adapter.start({ tenantId: 'tenant-life', saveSession: async () => {}, onEngineEvent: event => lifecycle.push(event) });
    await assert.rejects(adapter.sendText('chat', 'test'), /belum terhubung/);
    socket.ev.emit('connection.update', { connection: 'open' });
    await waitFor(() => adapter.getStatus().connected);
    assert.equal((await adapter.sendText('chat', 'test')).message.text, 'test');
    socket.ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: new Error('closed') } });
    await waitFor(() => adapter.getStatus().status === 'disconnected');
    assert.deepEqual(lifecycle.map(x => x.type), ['connected', 'disconnected']);
    await adapter.stop();
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});


test('session snapshots include and restore JSON auth files', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'dafzz-wa-session-'));
  let socket;
  let savedSnapshot = null;
  const makeAdapter = () => createBaileysAdapter({
    dataDir,
    loadDependencies: async () => ({
      useMultiFileAuthState: async directory => ({
        state: { creds: { registered: false } },
        saveCreds: async () => writeFile(path.join(directory, 'creds.json'), '{"registered":false}', 'utf8')
      }),
      QRCode: { toDataURL: async value => 'data:image/png;base64,' + value },
      makeWASocket: () => {
        socket = { ev: new EventEmitter(), ws: { readyState: 1 }, end: () => {} };
        setImmediate(() => socket.ev.emit('connection.update', { qr: 'session-qr' }));
        return socket;
      }
    })
  });
  try {
    const first = makeAdapter();
    await first.start({
      tenantId: 'tenant-session-save',
      saveSession: async snapshot => { savedSnapshot = snapshot; }
    });
    socket.ev.emit('creds.update');
    await waitFor(() => Boolean(savedSnapshot));
    assert.equal(savedSnapshot['creds.json'], '{"registered":false}');
    await first.stop();

    const second = createBaileysAdapter({
      dataDir,
      loadDependencies: async () => ({
        useMultiFileAuthState: async directory => {
          const restored = await readFile(path.join(directory, 'creds.json'), 'utf8');
          assert.equal(restored, '{"registered":false}');
          return { state: { creds: { registered: false } }, saveCreds: async () => {} };
        },
        QRCode: { toDataURL: async value => 'data:image/png;base64,' + value },
        makeWASocket: () => {
          const restoredSocket = { ev: new EventEmitter(), ws: { readyState: 1 }, end: () => {} };
          setImmediate(() => restoredSocket.ev.emit('connection.update', { qr: 'restore-qr' }));
          return restoredSocket;
        }
      })
    });
    await second.start({
      tenantId: 'tenant-session-restore',
      session: { 'creds.json': '{"registered":false}' },
      saveSession: async () => {}
    });
    await second.stop();
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});


test('managed logout removes only its isolated auth directory, not legacy auth', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'dafzz-wa-logout-'));
  const tenantId = 'tenant-logout-isolation';
  const legacyFile = path.join(dataDir, 'whatsapp-auth', 'legacy', 'creds.json');
  const tenantHash = crypto.createHash('sha256').update(tenantId).digest('hex').slice(0, 24);
  const managedDir = path.join(dataDir, 'whatsapp-engine-sessions', 'baileys', tenantHash);
  await mkdir(path.dirname(legacyFile), { recursive: true });
  await writeFile(legacyFile, 'legacy-session', 'utf8');
  const adapter = createBaileysAdapter({
    dataDir,
    loadDependencies: async () => ({
      useMultiFileAuthState: async () => ({ state: { creds: {} }, saveCreds: async () => {} }),
      QRCode: { toDataURL: async value => 'data:image/png;base64,' + value },
      makeWASocket: () => {
        const logoutSocket = { ev: new EventEmitter(), ws: { readyState: 1 }, end: () => {} };
        setImmediate(() => logoutSocket.ev.emit('connection.update', { qr: 'logout-qr' }));
        return logoutSocket;
      }
    })
  });
  try {
    await adapter.start({ tenantId, saveSession: async () => {} });
    await access(managedDir);
    await adapter.clearSession();
    await assert.rejects(access(managedDir));
    assert.equal(await readFile(legacyFile, 'utf8'), 'legacy-session');
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test('text pairing has a longer startup window than QR while waiting for the WebSocket', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'dafzz-wa-code-delay-'));
  let socket;
  const adapter = createBaileysAdapter({
    dataDir,
    qrStartupTimeoutMs: 25,
    pairingStartupTimeoutMs: 250,
    pairingSocketWaitMs: 180,
    loadDependencies: async () => ({
      useMultiFileAuthState: async () => ({ state: { creds: { registered: false } }, saveCreds: async () => {} }),
      makeWASocket: () => {
        socket = {
          ev: new EventEmitter(),
          ws: { readyState: 0 },
          end: () => {},
          requestPairingCode: async phone => 'PAIR-' + phone.slice(-4)
        };
        setTimeout(() => { socket.ws.readyState = 1; }, 65);
        return socket;
      }
    })
  });
  try {
    const result = await adapter.start({
      tenantId: 'tenant-code-delay',
      phoneNumber: '6281234567890',
      saveSession: async () => {}
    });
    assert.equal(result.pairingCode, 'PAIR7890');
    assert.equal(result.pending, true);
    await adapter.stop();
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});



test('Baileys group actions validate group scope and route supported moderation operations', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'dafzz-wa-group-actions-'));
  let socket;
  const calls = [];
  const adapter = createBaileysAdapter({
    dataDir,
    loadDependencies: async () => ({
      useMultiFileAuthState: async () => ({ state: { creds: {} }, saveCreds: async () => {} }),
      QRCode: { toDataURL: async value => 'data:image/png;base64,' + value },
      makeWASocket: () => {
        socket = {
          ev: new EventEmitter(), ws: { readyState: 1 }, end: () => {},
          groupSettingUpdate: async (...args) => calls.push(['setting', ...args]),
          groupUpdateSubject: async (...args) => calls.push(['subject', ...args]),
          groupUpdateDescription: async (...args) => calls.push(['description', ...args]),
          groupParticipantsUpdate: async (...args) => calls.push(['participants', ...args]),
          groupMetadata: async () => ({ participants: [{ id: '6281234567890@s.whatsapp.net' }] }),
          sendMessage: async (...args) => calls.push(['send', ...args])
        };
        setImmediate(() => socket.ev.emit('connection.update', { qr: 'group-qr' }));
        return socket;
      }
    })
  });
  try {
    await adapter.start({ tenantId: 'tenant-group-actions', saveSession: async () => {} });
    socket.ev.emit('connection.update', { connection: 'open' });
    await waitFor(() => adapter.getStatus().connected);
    await assert.rejects(adapter.groupAction('123@s.whatsapp.net', 'close'), /hanya diizinkan/);
    assert.equal(await adapter.groupAction('123@g.us', 'close'), 'Grup ditutup untuk anggota.');
    assert.deepEqual(calls.find(item => item[0] === 'setting'), ['setting', '123@g.us', 'announcement']);
    assert.equal(await adapter.groupAction('123@g.us', 'kick', { target: '6281234567890' }), 'Anggota dikeluarkan dari grup.');
    assert.deepEqual(calls.find(item => item[0] === 'participants'), ['participants', '123@g.us', ['6281234567890@s.whatsapp.net'], 'remove']);
    assert.equal(await adapter.groupAction('123@g.us', 'poll', { question: 'Pilih?', options: ['A', 'B'] }), 'Polling berhasil dikirim.');
    assert.equal(calls.filter(item => item[0] === 'send').length, 1);
    await assert.rejects(adapter.groupAction('123@g.us', 'kick', { target: 'abc' }), /Target anggota tidak valid/);
    await adapter.stop();
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});
