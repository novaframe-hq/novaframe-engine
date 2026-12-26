# Release Checkpoint — `1eb362a` Fix cold-start deep-link delivery race

**Date:** 2026-12-20 · **HEAD:** `1eb362a` (on top of `f2c8ec7`, release 0.4.17) · **Tree:** clean at save time
**Scope:** 4 files, +619/−34 — `src-tauri/src/deeplink.rs`, `src-tauri/src/state.rs`, `src-tauri/src/main.rs`, `src/app.js`
**Status:** local commit only — no push, tag, version bump, install or deploy performed.

## What the fix does
- Single mutex `DeliveryState { listener_ready, pending }` (`state.rs`) replaces `PENDING_DEEPLINK_TOKEN`;
  invariant `listener_ready ⇒ pending.is_none()` (debug_assert on every route).
- `deeplink.rs`: `route_token` buffers when the JS listener isn't armed, emits when armed, and on emit
  failure disarms + buffers (latest-token-wins; an older in-flight emit can never overwrite a newer token).
  `flush_pending_deeplink -> Option<String>` returns the buffered token directly after registration —
  **both all-window `app.emit` broadcast fallbacks removed**. New `js_listener_detached` command (from JS `beforeunload`).
- `app.js`: flush only after `listen()` succeeds (retry at 1 s on failure); `applyEventsSeen` counter guard drops
  the flush token if any newer event arrived in the flush-response window (prevents older-wallpaper-applied-last).

## Offline test evidence (all green, no network)
| Check | Result |
|---|---|
| `cargo test` | **29/29** — 19 pre-existing + 10 new (cold/warm paths, both barrier-ordered arrival↔flush interleavings, flush-first, emit-failure → reattach, latest-wins, detach/reattach, 1.5 s dedup with injected `Instant`, 2 thread-concurrency tests, ordering-hazard + JS-guard mirror) |
| `cargo clippy --all-targets -- -D warnings` | clean (CI parity) |
| `cargo check` | clean, zero warnings (`src-tauri` rule) |
| `npm run build` (esbuild) | bundle builds, 135.2kb |
| `cargo fmt --check` | dirty **at baseline** (pre-existing, CI-advisory); new code rustfmt-style; fmt not run repo-wide to keep diff at 4 files |

### Sandboxed offline smoke (disposable debug binary, per-process `sandbox-exec`)
- **Isolation proven by canary before the run:** local loopback TCP connect allowed outside / **denied** inside
  the sandbox; unix socket allowed with the refined profile `(allow default)(deny network-outbound)(allow network-outbound (remote unix-socket))`.
- Deep link delivered in-sandbox via single-instance argv (no `open`/LaunchServices, installed app untouched,
  firewall/hosts untouched). `HTTPS_PROXY/HTTP_PROXY/ALL_PROXY=http://127.0.0.1:1` ⇒ target hostname never resolved.
- **Cold-start log sequence (the bug, fixed):** `[deeplink] received` → `buffering pending token_len=14 (JS listener not ready)`
  → `flushing pending token_len=14 to JS listener` → `[engine-apply] starting verification`. Warm run: `received` → `emitting` → `starting verification`.
- No `verify-token status=` line ever appeared ⇒ verify POST died in-sandbox ⇒ **zero production contact**.
- State restored: engine not running (as found), stale `/tmp/*_si.sock` removed, no leftover processes.

## Remaining packaged OS-handler tests (require network / real packaging — not run)
1. **Live-token e2e:** storefront vault → "Apply in Engine" → wallpaper changes + panel shows theme +
   `grep 'install\] DONE' engine-debug.log` (needs production `verify-token`).
2. **Packaged-app Apple-event cold start:** `open 'novaframe://apply?token=…'` against the installed `.app`
   (LaunchServices/kAEGetURL transport — the argv transport used offline is upstream of the fixed code, but
   this exact production transport deserves one pre-release verification).
3. **Real duplicate-trigger dedup** across two rapid `open` invocations (unit-tested; not run end-to-end).
4. **Reload/HMR detach path** in a real webview reload (unit-tested; JS retry path has no harness in this repo).
5. **Updater/DRM untouched** — confirm no interaction with `docs/plans/PLAN-engine-distribution-and-updates.md`
   flows before shipping (this commit changes no IPC consumed by the updater).

## Release checks
- [ ] `cargo test` + `cargo clippy --all-targets -- -D warnings` + `npm run build` green on the release machine
- [ ] Item 1–2 above (live token + packaged `open`) verified once
- [ ] Version bump + changelog done in a **separate** commit (updater signing keys sacred — never regenerate)
- [ ] Build via `npm run tauri build`; smoke the produced .dmg on a clean user account
- [ ] Verify `git diff v0.4.17..HEAD -- src-tauri/src/deeplink.rs` matches this checkpoint's scope

## Rollback checks
- Revert is `git revert 1eb362a` — touches only the 4 files; no schema, store, config or IPC-surface changes
  beyond: `flush_pending_deeplink` now **returns** `Option<String>` (was fire-and-forget) and
  `js_listener_detached` is a new command. **Downgrade hazard:** a newer frontend calling `js_listener_detached`
  against an older Rust binary fails the invoke (JS `.catch` swallows it — harmless), but roll back Rust+frontend
  together, never mixed.
- Old behavior on revert: cold-start token loss returns (known bug, no data corruption — token re-mintable by re-clicking Apply).
- No durable state written by this fix ⇒ rollback needs no data migration; in-memory pending dies with the process either way.
- Installed 0.4.15/0.4.17 users unaffected until they update through the normal signed-update path.
