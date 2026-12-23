# NovaFrame Engine
- Separate Rust/Tauri/OS lifecycle, JS panel, wallpaper manifest/bridge and backend entitlement/deep-link contracts. Read DESIGN.md native panel; no storefront style imitation.
- npm run build produces src/app.bundle.js; inspect intentional generated diff. In src-tauri: cargo check --locked --offline, cargo test --locked --offline, cargo clippy --locked --offline --all-targets -- -D warnings. Formatting check baseline may have known dirt; don't reformat entire repo. No dependency download in ordinary test.
- Native QA needs isolated OS account/VM and synthetic links: normal startup can change wallpaper, scheme association and autostart. Never install/launch test app over active account or log raw authorization tokens.
- Verify package.json/Cargo.toml/tauri.conf versions, actual bundle and scheme (not only source tests). Distinguish unsigned local QA from signed distribution. No signing, tag, publication or real license call unless approved.
