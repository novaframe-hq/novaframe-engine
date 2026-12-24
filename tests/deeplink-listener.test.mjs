import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

// Exercise the production listener/queue block without booting the wallpaper
// window, invoking Tauri, or using real credentials. Fail explicitly if its
// source boundaries are moved, rather than silently testing copied code.
const source = fs.readFileSync(new URL('../src/app.js', import.meta.url), 'utf8');
const start = source.indexOf('let engineApplyListenerRegistered = false;');
const end = source.indexOf("document.addEventListener('DOMContentLoaded'", start);
assert.ok(start >= 0 && end > start, 'deep-link listener source boundaries changed');
const section = source.slice(start, end);

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}
const drain = () => new Promise(resolve => setImmediate(resolve));

function harness({ failFirstListen = false, failApplyToken = null } = {}) {
  const calls = [];
  const applied = [];
  const themes = [];
  const alerts = [];
  const timers = [];
  const flush = deferred();
  let event;
  let unload;
  let listenCount = 0;
  let unlistenCount = 0;
  const context = vm.createContext({
    console: { log() {}, error() {} },
    window: { addEventListener(name, fn) { assert.equal(name, 'beforeunload'); unload = fn; } },
    async listen(name, fn) {
      assert.equal(name, 'engine-apply-theme');
      listenCount++;
      calls.push('listen');
      if (failFirstListen && listenCount === 1) throw Error('mock registration failure');
      event = fn;
      return () => { unlistenCount++; event = undefined; };
    },
    invoke(command, payload) {
      calls.push(command);
      if (command === 'flush_pending_deeplink') return flush.promise;
      if (command === 'js_listener_detached') return Promise.resolve();
      if (command === 'handle_engine_apply') {
        applied.push(payload.token);
        if (payload.token === failApplyToken) return Promise.reject(Error('simulated apply failure'));
        return Promise.resolve(payload.token);
      }
      throw Error('Unexpected mock command: ' + command);
    },
    setTimeout(fn, ms) { timers.push({ fn, ms }); },
    async scanThemes() {},
    async getThemesDir() { return '/synthetic'; },
    ConfigManager: { async setTheme(path) { themes.push(path); } },
    updateSettingsScope() {},
    async alertInPanel(message) { alerts.push(message); },
  });
  const register = vm.runInContext(section + '\nregisterEngineApplyListener;', context);
  return { calls, applied, themes, alerts, timers, flush, register,
    emit(payload) { assert.ok(event, 'listener not registered'); event({ payload }); },
    unload() { unload(); },
    get listens() { return listenCount; },
    get unlistens() { return unlistenCount; },
  };
}

test('cold token handed back only after listen and applied once', async () => {
  const h = harness();
  await h.register();
  assert.deepEqual(h.calls, ['listen','flush_pending_deeplink']);
  h.flush.resolve('synthetic-cold');
  await drain();
  assert.deepEqual(h.applied, ['synthetic-cold']);
  assert.deepEqual(h.themes, ['/synthetic/synthetic-cold']);
  h.emit('synthetic-warm');
  await drain();
  assert.deepEqual(h.applied, ['synthetic-cold','synthetic-warm']);
});

test('warm arrives before flush response: old token is dropped', async () => {
  const h = harness();
  await h.register();
  h.emit('synthetic-newer');
  h.flush.resolve('synthetic-stale');
  await drain();
  assert.deepEqual(h.applied, ['synthetic-newer']);
  assert.deepEqual(h.themes, ['/synthetic/synthetic-newer']);
});

test('listen failure does not consume pending token; retry succeeds', async () => {
  const h = harness({failFirstListen:true});
  await h.register();
  assert.deepEqual(h.calls, ['listen']);
  assert.equal(h.timers.length, 1);
  assert.equal(h.timers[0].ms, 1000);
  await h.timers[0].fn();
  assert.deepEqual(h.calls, ['listen','listen','flush_pending_deeplink']);
  h.flush.resolve('synthetic-retry');
  await drain();
  assert.deepEqual(h.applied, ['synthetic-retry']);
});

test('duplicate registration does not bind or flush again', async () => {
  const h = harness();
  await Promise.all([h.register(),h.register()]);
  assert.equal(h.listens,1);
  assert.deepEqual(h.calls,['listen','flush_pending_deeplink']);
  h.flush.resolve(null);
  await drain();
  assert.deepEqual(h.applied,[]);
});

test('beforeunload disarms backend and detaches exact listener', async () => {
  const h = harness();
  await h.register();
  h.flush.resolve(null);
  await drain();
  h.unload();
  assert.equal(h.calls.at(-1),'js_listener_detached');
  assert.equal(h.unlistens,1);
  assert.throws(() => h.emit('synthetic-not-delivered'));
});

test('serialises warm queue and ends with newest theme', async () => {
  const h = harness();
  await h.register();
  h.flush.resolve(null);
  await drain();
  h.emit('synthetic-a');
  h.emit('synthetic-b');
  h.emit('synthetic-c');
  await drain();
  assert.deepEqual(h.applied,['synthetic-a','synthetic-b','synthetic-c']);
  assert.deepEqual(h.themes,['/synthetic/synthetic-a','/synthetic/synthetic-b','/synthetic/synthetic-c']);
});


test('a failed apply does not strand later queued events', async () => {
  const h = harness({ failApplyToken: 'synthetic-fail' });
  await h.register();
  h.flush.resolve(null);
  await drain();
  h.emit('synthetic-fail');
  h.emit('synthetic-recovered');
  await drain();
  assert.deepEqual(h.applied, ['synthetic-fail', 'synthetic-recovered']);
  assert.deepEqual(h.alerts, ['simulated apply failure']);
  assert.deepEqual(h.themes, ['/synthetic/synthetic-recovered']);
});
