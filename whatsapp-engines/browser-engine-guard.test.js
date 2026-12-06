import test from 'node:test';
import assert from 'node:assert/strict';
import { createBrowserEngineGuard } from './browser-engine-guard.js';

test('only one Chromium-backed engine can hold the worker browser slot', async () => {
  const guard = createBrowserEngineGuard();
  let started = 0;
  const make = name => guard.wrap(name, {
    start: async () => { started += 1; return { pending: true, connected: false }; },
    stop: async () => {},
    sendText: async () => 'ok'
  });
  const first = make('whatsapp-web.js');
  const second = make('wppconnect');
  await first.start({});
  await assert.rejects(second.start({}), /masih aktif/);
  assert.equal(started, 1);
  assert.deepEqual(guard.getStatus(), { activeEngine: 'whatsapp-web.js', occupied: true });
  await first.stop({});
  await second.start({});
  assert.equal(started, 2);
  assert.deepEqual(guard.getStatus(), { activeEngine: 'wppconnect', occupied: true });
  await second.stop({});
  assert.deepEqual(guard.getStatus(), { activeEngine: null, occupied: false });
});

test('a browser slot is released when adapter startup fails', async () => {
  const guard = createBrowserEngineGuard();
  const broken = guard.wrap('open-wa', {
    start: async () => { throw new Error('launch failed'); },
    stop: async () => {}
  });
  const working = guard.wrap('wppconnect', {
    start: async () => ({ pending: true }),
    stop: async () => {}
  });
  await assert.rejects(broken.start({}), /launch failed/);
  await working.start({});
  assert.equal(guard.getStatus().activeEngine, 'wppconnect');
  await working.stop({});
});

test('Chromium engines are skipped when the container memory limit is below the safe threshold', async () => {
  const guard = createBrowserEngineGuard({
    getMemoryLimitBytes: async () => 512 * 1024 * 1024
  });
  let started = false;
  const browser = guard.wrap('wppconnect', {
    start: async () => { started = true; return { connected: true }; },
    stop: async () => {}
  });
  await assert.rejects(browser.start({}), /batas RAM container 512 MiB terlalu kecil/);
  assert.equal(started, false);
  assert.deepEqual(guard.getStatus(), { activeEngine: null, occupied: false });
});

test('Chromium engines remain available when the container has sufficient memory', async () => {
  const guard = createBrowserEngineGuard({
    getMemoryLimitBytes: async () => 1024 * 1024 * 1024
  });
  const browser = guard.wrap('wppconnect', {
    start: async () => ({ connected: true }),
    stop: async () => {}
  });
  await browser.start({});
  assert.equal(guard.getStatus().activeEngine, 'wppconnect');
  await browser.stop({});
});
