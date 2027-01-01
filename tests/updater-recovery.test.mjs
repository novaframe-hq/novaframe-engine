import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

// Run the real updater function with only synthetic DOM and Tauri adapters.
// No package, native process, installed state or network is opened.
const source = fs.readFileSync(new URL('../src/modules/updater.js', import.meta.url), 'utf8');
const start = source.indexOf('let updateInProgress = false;');
const end = source.indexOf('export async function showOnboardingOnce', start);
assert.ok(start >= 0 && end > start, 'updater source boundaries changed');
const section = source.slice(start, end).replace(/^export /gm, '');
const home = 'Check & Install Updates';
const pending = 'Restart to Apply Update';

function harness({ check, relaunch = async () => {} }) {
    const button = { innerText: home, disabled: false, style: {} };
    const status = { innerText: '', style: {} };
    const run = vm.runInNewContext(section + '\ncheckAndInstallUpdate;', {
        document: { getElementById: id => id === 'updateBtn' ? button : status },
        updaterCheck: check,
        relaunch,
    });
    return { button, status, call: (silent = false) => run({ silent }) };
}

test('unavailable automatic update is not reported as latest', async () => {
    const h = harness({ check: async () => { throw Error('unsupported AppImage'); } });
    await h.call();
    assert.match(h.status.innerText, /Could not check automatically.*download page/);
    assert.doesNotMatch(h.status.innerText, /latest version/);
    assert.equal(h.button.innerText, home);
    assert.equal(h.button.disabled, false);
});

test('genuine no-update success remains distinct from inability to check', async () => {
    const h = harness({ check: async () => null });
    await h.call();
    assert.match(h.status.innerText, /latest version/);
    assert.equal(h.button.innerText, home);
});

test('manual retry after network failure still works', async () => {
    let calls = 0;
    const h = harness({ check: async () => {
        if (++calls === 1) throw Error('offline');
        return null;
    } });
    await assert.rejects(h.call(), /offline/);
    assert.equal(h.button.disabled, false);
    await h.call();
    assert.equal(calls, 2);
});

test('failed download can be retried, without a duplicate install', async () => {
    let installs = 0;
    const h = harness({ check: async () => ({
        version: '9.9.9',
        downloadAndInstall: async () => {
            if (++installs === 1) throw Error('interrupted');
        }
    }) });
    await assert.rejects(h.call(), /interrupted/);
    assert.equal(h.button.innerText, home);
    assert.equal(h.button.disabled, false);
    await h.call();
    assert.equal(h.button.innerText, pending);
    assert.equal(installs, 2);
});

test('background install policy unchanged but subsequent silent check never relaunches', async () => {
    let installs = 0, restarts = 0;
    const h = harness({
        check: async () => ({ version: '9.9.9', downloadAndInstall: async () => { installs++; } }),
        relaunch: async () => { restarts++; },
    });
    await h.call(true);
    assert.equal(installs, 1);
    assert.equal(h.button.innerText, pending);
    await h.call(true);
    assert.equal(installs, 1);
    assert.equal(restarts, 0);
    await h.call();
    assert.equal(restarts, 1);
});

test('failed manual relaunch restores enabled retry button and retains installed state', async () => {
    let restarts = 0, installs = 0;
    const h = harness({
        check: async () => ({ version: '9.9.9', downloadAndInstall: async () => { installs++; } }),
        relaunch: async () => { if (++restarts === 1) throw Error('restart failed'); },
    });
    await h.call();
    await assert.rejects(h.call(), /restart failed/);
    assert.equal(h.button.innerText, pending);
    assert.equal(h.button.disabled, false);
    await h.call();
    assert.equal(restarts, 2);
    assert.equal(installs, 1);
});

test('manual restart rejects overlapping check or restart attempts', async () => {
    let resolve, restarts = 0;
    const h = harness({
        check: async () => ({ version: '9.9.9', downloadAndInstall: async () => {} }),
        relaunch: async () => { restarts++; await new Promise(done => { resolve = done; }); },
    });
    await h.call();
    const first = h.call();
    assert.equal(h.button.disabled, true);
    await h.call();
    await h.call(true);
    assert.equal(restarts, 1);
    resolve();
    await first;
    assert.equal(h.button.disabled, false);
    assert.equal(h.button.innerText, pending);
    await h.call(true);
    assert.equal(restarts, 1);
});

test('settings button describes install and actual background behavior', () => {
    const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
    assert.match(html, /id="updateBtn"[^>]*aria-describedby="updateHelp"[^>]*>\s*Check &amp; Install Updates/);
    assert.match(html, /id="updateHelp"[^>]*>[^<]*install automatically[^<]*Windows[^<]*manual update/);
});
