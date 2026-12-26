import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

const read = path => fs.readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const load = path => JSON.parse(read(path));

// A release must not publish an updater or installer whose version differs
// from the engine's package version. Check the lockfiles too, without installing.
test('release metadata versions and URL handler agree', () => {
  const { version } = load('package.json');
  assert.match(version, /^\d+\.\d+\.\d+$/);
  const npmLock = load('package-lock.json');
  const tauriConfig = load('src-tauri/tauri.conf.json');
  const cargo = read('src-tauri/Cargo.toml');
  const cargoLock = read('src-tauri/Cargo.lock');
  assert.equal(npmLock.version, version);
  assert.equal(npmLock.packages[''].version, version);
  assert.equal(tauriConfig.version, version);
  assert.equal(cargo.match(/^\[package\]\s*\nname = "novaframe_engine"\s*\nversion = "([^"]+)"/m)?.[1], version);
  assert.equal(cargoLock.match(/^name = "novaframe_engine"\s*\nversion = "([^"]+)"/m)?.[1], version);
  assert.deepEqual(tauriConfig.plugins['deep-link'].schemes, ['novaframe']);
  assert.match(read('src-tauri/Info.plist'), /<key>CFBundleURLSchemes<\/key>\s*<array>\s*<string>novaframe<\/string>/);
});
