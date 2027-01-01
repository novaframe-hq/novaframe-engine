import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

test('each manual update result gets its own full error display interval', async () => {
    const source = fs.readFileSync(new URL('../src/app.js', import.meta.url), 'utf8');
    const from = source.indexOf('// Auto-Updater Integration DOM Bindings');
    const to = source.indexOf('// Automatic background check execution', from);
    assert.ok(from >= 0 && to > from, 'settings listener source boundaries changed');
    const timers = [];
    let click;
    const status = { innerText: '', style: {} };
    const button = { addEventListener: (name, fn) => {
        assert.equal(name, 'click');
        click = fn;
    } };
    vm.runInNewContext(source.slice(from, to), {
        document: { getElementById: id => ({ updateBtn: button, updateStatus: status })[id] },
        console: { error() {} },
        checkAndInstallUpdate: async () => { throw Error('restart refused'); },
        setTimeout: (fn, ms) => { assert.equal(ms, 5000); timers.push(fn); },
    });
    await click();
    await click(); // Same message, newer action.
    assert.match(status.innerText, /restart refused/);
    timers[0]();
    assert.match(status.innerText, /restart refused/);
    timers[1]();
    assert.equal(status.innerText, '');
});
