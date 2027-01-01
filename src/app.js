console.log("[Novaframe] bundle sentinel: novaframe-app-v0.4.0-settings-fix");

// ── Tauri API imports ────────────────────────────────────────────────────────
// withGlobalTauri is false — window.__TAURI__ is NOT injected. All Tauri APIs
// must come from these imports. esbuild bundles this into src/app.bundle.js.
import { invoke } from '@tauri-apps/api/core';
import { emit, listen } from '@tauri-apps/api/event';
import { readDir } from '@tauri-apps/plugin-fs';
import { Store } from '@tauri-apps/plugin-store';

import {
    ENGINE_MANIFEST_VERSION,
    manifestNeedsNewerEngine
} from './modules/constants.js';
import { isMainWindow, isSettingsWindow } from './modules/windowEnv.js';

import { getThemesDir, setIgnoreCursor, reportJsError } from './modules/tauriBridge.js';



// Keep the docked settings panel expanded while a native <select> has its OS
// popup open. The popup renders outside the panel window's own frame (often
// above it, since the panel is docked to the screen edge) — without this, the
// Rust hover-poll loop sees the cursor leave the window bounds mid-selection
import { setPanelLocked, initPanelLockDelegation } from './modules/panelLock.js';



function initDualWindowSystem() {
    if (isMainWindow()) {
        document.getElementById('settingsPanel').style.display = 'none';

        setIgnoreCursor(true);

        (async () => {
            let savedTheme = await ConfigManager.getTheme();
            if (!savedTheme) {
                const themesDir = await getThemesDir();
                savedTheme = `${themesDir}/breathing-gradient`;
            }
            ThemeManager.loadTheme(savedTheme);
        })().catch(err => console.error(err));
    } else if (isSettingsWindow()) {
        // CONTROLS MODE: full-window settings panel (300x650 dock, docked right by Rust).
        document.getElementById('container').style.display = 'none';
        document.body.style.backgroundColor = 'transparent';
        document.documentElement.style.backgroundColor = 'transparent';
    }
}



// ── Theme Manager ──────────────────────────────────────────────────────────
// Every theme renders as an iframe mounted at full viewport:
//   - "external-html"    : the theme's own index.html drives the render
//   - "external-canvas"  : same mount, theme paints its own canvas
//
// The old "internal-legacy" mode (world-map canvas + sun, drawn by the engine
// itself) was removed along with modules/legacyRenderer.js — loadTheme never
// dispatched it, so it had been dead for some time while still shipping ~6MB
// of map imagery in every installer.
//
// Each theme lives on disk as: <themesDir>/<theme_id>/ + manifest.json
// The manifest tells us what the entry file is and which render mode to use.

import {
    ThemeManager,
    toggleWelcomeOverlay,
    relayThemeSettingsToIframe,
    getLastKnownOcclusion,
    setLastKnownOcclusion
} from './modules/themeManager.js';



// ── Constants & Configuration ──────────────────────────────────────────────

// ── State Persistence Configurations (ConfigManager) ───────────────────────
import { DEFAULT_CONFIG, getConfig, setConfig } from './modules/state.js';

let config = getConfig();


let _saveDebounceTimer = null;

const ConfigManager = {
    store: null,
    async init() {
        try {
            this.store = await Store.load("novaframe_config.json");
            
            // Migration Bridge
            const hasConfig = await this.store.has('novaframe_config');
            if (!hasConfig) {
                const oldConfig = localStorage.getItem('novaframe_config');
                if (oldConfig) {
                    console.log("[ConfigManager] Migrating localStorage to native JSON store...");
                    await this.store.set('novaframe_config', JSON.parse(oldConfig));
                    localStorage.removeItem('novaframe_config');
                } else {
                    await this.store.set('novaframe_config', DEFAULT_CONFIG);
                }
                
                const oldTheme = localStorage.getItem('activeTheme');
                if (oldTheme) {
                    await this.store.set('activeTheme', oldTheme);
                    localStorage.removeItem('activeTheme');
                }
                
                await this.store.save();
            }
            
            config = setConfig((await this.store.get('novaframe_config')) || DEFAULT_CONFIG);
        } catch (e) {
            console.error("[ConfigManager] Native store failed:", e);
            config = setConfig(JSON.parse(localStorage.getItem('novaframe_config')) || DEFAULT_CONFIG);
        }
    },
    async saveConfig({ immediate = true } = {}) {
        config = setConfig(config);
        try {
            await emit('config-changed', config);
        } catch (e) {
            console.error("[Novaframe] Config emit failed:", e);
        }

        const persist = async () => {
            if (this.store) {
                try {
                    await this.store.set('novaframe_config', config);
                    await this.store.save();
                } catch (e) {
                    console.error("[ConfigManager] Store save failed:", e);
                }
            }
            try {
                localStorage.setItem('novaframe_config', JSON.stringify(config));
            } catch (_) {}
        };

        if (immediate) {
            if (_saveDebounceTimer) {
                clearTimeout(_saveDebounceTimer);
                _saveDebounceTimer = null;
            }
            await persist();
        } else {
            if (_saveDebounceTimer) clearTimeout(_saveDebounceTimer);
            _saveDebounceTimer = setTimeout(persist, 200);
        }
    },
    async getTheme() {
        // Prefer the persistent native store, but fall back to localStorage if
        // the store hasn't been seeded yet (e.g. on the very first reload after
        // a fresh install — tauri-plugin-store save() can return before the
        // JSON file is flushed, so reading immediately after window.location.reload()
        // can return undefined). localStorage is sync and survives reload, so it's
        // a reliable source of truth in that narrow window.
        if (this.store) {
            const fromStore = await this.store.get('activeTheme');
            if (fromStore) return fromStore;
        }
        return localStorage.getItem('activeTheme');
    },
    async setTheme(themePath) {
        // Normalize empty string to null so we have one canonical "no theme" value.
        // Also normalize backslashes so Windows paths match selector and manifest cache keys.
        const next = themePath ? themePath.replace(/\\/g, '/') : null;

        // Skip writes + emits when the value hasn't actually changed.
        // Without this, every theme-changed listener that calls setTheme in
        // response to its own broadcast creates a feedback loop that flickers
        // the canvas and toggles #legacySection in the settings panel.
        if (next === ThemeManager.currentThemePath) return;
        ThemeManager.currentThemePath = next;

        if (this.store) {
            if (next) await this.store.set('activeTheme', next);
            else await this.store.delete('activeTheme');
            await this.store.save();
        }
        if (next) {
            localStorage.setItem('activeTheme', next);
        } else {
            localStorage.removeItem('activeTheme');
        }

        try {
            // Broadcast to all windows. The listener now dedupes against
            // currentThemePath so echoes don't trigger re-renders.
            await emit('theme-changed', next);
        } catch (e) {
            console.error("[Novaframe] Theme emit failed:", e);
        }
    }
};

// ── Settings Synchronous Updater ─────────────────────────────────────────
function updateSettingsScope(themePath) {
    const selector = document.getElementById('themeSelector');
    if (selector) selector.value = themePath || '';

    const customSettingsSection = document.getElementById('customSettingsSection');
    if (customSettingsSection) {
        customSettingsSection.innerHTML = ''; // clear previous
        
        let customSettings = null;
        if (themePath && ThemeManager.manifestCache[themePath]) {
            customSettings = ThemeManager.manifestCache[themePath].custom_settings;
        }

        if (customSettings && Array.isArray(customSettings)) {
            // Theme specific settings exist, ensure we have an object to store them
            if (!config.theme_settings) {
                config.theme_settings = {};
            }
            if (!config.theme_settings[themePath]) {
                config.theme_settings[themePath] = {};
            }

            customSettingsSection.appendChild(document.createElement('hr'));
            const header = document.createElement('h4');
            header.textContent = 'Theme Settings';
            customSettingsSection.appendChild(header);

            const postSetting = (id, val) => {
                if (ThemeManager.currentIframe?.contentWindow) {
                    ThemeManager.currentIframe.contentWindow.postMessage({
                        type: 'novaframe-settings',
                        settings: { [id]: val }
                    }, '*');
                }
            };

            customSettings.forEach(setting => {
                const group = document.createElement('div');
                group.className = 'control-group';

                const label = document.createElement('label');
                label.textContent = setting.label || setting.id;
                label.htmlFor = `custom_setting_${setting.id}`;
                group.appendChild(label);

                // Dropdown settings: the engine builds an <input> for every other
                // type, but type:"select" needs a real <select>/<option> tree.
                if (setting.type === 'select') {
                    const select = document.createElement('select');
                    select.id = `custom_setting_${setting.id}`;
                    (setting.options || []).forEach(opt => {
                        const o = document.createElement('option');
                        const val = (typeof opt === 'object' && opt !== null) ? opt.value : opt;
                        const text = (typeof opt === 'object' && opt !== null) ? (opt.label ?? opt.value) : opt;
                        o.value = val;
                        o.textContent = text;
                        select.appendChild(o);
                    });

                    const savedVal = config.theme_settings[themePath][setting.id];
                    select.value = savedVal !== undefined ? savedVal : (setting.default ?? '');
                    if (savedVal === undefined) {
                        config.theme_settings[themePath][setting.id] = select.value;
                    }

                    select.addEventListener('change', (e) => {
                        const val = e.target.value;
                        config.theme_settings[themePath][setting.id] = val;
                        ConfigManager.saveConfig();
                        postSetting(setting.id, val);
                    });

                    group.appendChild(select);
                    customSettingsSection.appendChild(group);
                    return; // skip the <input> path below
                }

                // Button: fire a one-shot action message, nothing stored in config
                if (setting.type === 'button') {
                    label.textContent = ''; // button has its own text; suppress the label
                    const btn = document.createElement('button');
                    btn.id = `custom_setting_${setting.id}`;
                    btn.textContent = setting.label || setting.id;
                    btn.className = 'custom-action-btn';
                    btn.addEventListener('click', async () => {
                        // Optimistic local update (e.g. for the preview iframe in the settings window)
                        postSetting(setting.id, true);
                        
                        // Broadcast to other windows (specifically the background underlay window)
                        try {
                            await emit('theme-action', setting.id);
                        } catch (e) {
                            console.error("[Novaframe] Theme action emit failed:", e);
                        }
                    });
                    group.appendChild(btn);
                    customSettingsSection.appendChild(group);
                    return; // skip the <input> path below
                }

                const input = document.createElement('input');
                input.id = `custom_setting_${setting.id}`;
                input.type = setting.type || 'text';
                
                if (setting.type === 'checkbox') {
                    label.remove(); // label is integrated inside toggleLabel below
                    const toggleLabel = document.createElement('label');
                    toggleLabel.className = 'toggle-row';
                    toggleLabel.htmlFor = `custom_setting_${setting.id}`;

                    const labelText = document.createElement('span');
                    labelText.textContent = setting.label || setting.id;

                    const toggleTrack = document.createElement('span');
                    toggleTrack.className = 'toggle-track';
                    const toggleThumb = document.createElement('span');
                    toggleThumb.className = 'toggle-thumb';
                    toggleTrack.appendChild(toggleThumb);

                    const savedVal = config.theme_settings[themePath][setting.id];
                    input.checked = savedVal !== undefined ? savedVal : (setting.default ?? false);

                    if (savedVal === undefined) {
                        config.theme_settings[themePath][setting.id] = input.checked;
                    }

                    input.addEventListener('change', (e) => {
                        const val = e.target.checked;
                        config.theme_settings[themePath][setting.id] = val;
                        ConfigManager.saveConfig();
                        postSetting(setting.id, val);
                    });

                    toggleLabel.appendChild(labelText);
                    toggleLabel.appendChild(input);
                    toggleLabel.appendChild(toggleTrack);

                    group.appendChild(toggleLabel);
                    customSettingsSection.appendChild(group);
                    return;
                } else {
                    if (setting.type === 'range') {
                        if (setting.min !== undefined) input.min = setting.min;
                        if (setting.max !== undefined) input.max = setting.max;
                        if (setting.step !== undefined) input.step = setting.step;
                    }

                    // Load saved value or default
                    const savedVal = config.theme_settings[themePath][setting.id];
                    input.value = savedVal !== undefined ? savedVal : (setting.default ?? '');

                    // Ensure default is applied immediately if no save exists
                    if (savedVal === undefined) {
                        config.theme_settings[themePath][setting.id] = input.value;
                    }

                    const continuous = setting.type === 'range' || setting.type === 'color';
                    let readout;
                    if (setting.type === 'range') {
                        readout = document.createElement('span');
                        readout.setAttribute('aria-hidden', 'true');
                        readout.textContent = input.value;
                        label.className = 'range-label';
                        label.appendChild(readout);
                    }

                    input.addEventListener('input', (e) => {
                        if (readout) readout.textContent = input.value;
                        const val = setting.type === 'range' ? parseFloat(e.target.value) : e.target.value;
                        config.theme_settings[themePath][setting.id] = val;
                        ConfigManager.saveConfig({ immediate: !continuous });
                        postSetting(setting.id, val);
                    });

                    if (continuous) {
                        input.addEventListener('change', () => {
                            ConfigManager.saveConfig({ immediate: true });
                        });
                    }
                }

                // Panel locking for selects/color pickers is handled by the
                // delegated listeners in initPanelLockDelegation().

                group.appendChild(input);
                customSettingsSection.appendChild(group);
            });

        }
    }
}

// ── Bind UI Event Listeners ───────────────────────────────────────────────
async function initSettingsUI() {
    // Quit + Browse Marketplace are wired by wireCriticalControls() at the
    // bottom of this file — that runs unconditionally at module scope, so those
    // two buttons keep working even if this function throws part-way through.
    // They used to be wired here as well; the `_wired` guard made it harmless
    // but left two places to change one button's behaviour.
    const selector = document.getElementById('themeSelector');
    if (selector) {
        selector.addEventListener('change', async (e) => {
            const selected = e.target.value;
            await ConfigManager.setTheme(selected);
        });
    }

    const openFolderBtn = document.getElementById('openThemesFolderBtn');
    if (openFolderBtn) {
        openFolderBtn.addEventListener('click', async () => {
            try {
                await invoke('open_themes_folder');
            } catch (err) {
                console.error('[Novaframe] Failed to open themes folder:', err);
            }
        });
    }

    const refreshBtn = document.getElementById('refreshThemeBtn');
    if (refreshBtn) {
        const status = document.getElementById('importStatus');
        let statusTimer;
        refreshBtn.addEventListener('click', async () => {
            if (refreshBtn.dataset.busy === 'true') return;
            const previousTheme = selector?.value;
            clearTimeout(statusTimer);
            status.textContent = 'Checking wallpaper folder…';
            refreshBtn.dataset.busy = 'true';
            refreshBtn.disabled = true;
            refreshBtn.classList.add('spinning');
            try {
                // 1. Unpack any pending .zip files in themes/
                let results = [];
                let importFailed = false;
                try {
                    results = await invoke('unpack_pending_themes');
                } catch (err) {
                    importFailed = true;
                    console.warn('[Novaframe] unpack_pending_themes failed or non-critical error:', err);
                }

                // 2. Rescan themes directory to populate dropdown
                const scanned = await scanThemes();
                const count = state => results.filter(r => r.status === state).length;
                const messages = [];
                if (importFailed) messages.push('Couldn’t check ZIP files.');
                if (count('installed')) messages.push(`${count('installed')} installed.`);
                if (count('failed')) messages.push(`${count('failed')} failed. Check the ZIP files.`);
                if (count('busy')) messages.push(`${count('busy')} still copying or locked. Try again shortly.`);
                if (!scanned) messages.push('Couldn’t refresh the wallpaper list.');
                status.textContent = messages.join(' ') || 'No new ZIP files found.';

                // 3. If a new theme was installed, auto-select and activate it via ConfigManager
                const installed = Array.isArray(results) ? results.find(r => r.status === 'installed') : null;
                if (installed && installed.theme_path) {
                    const installedPath = installed.theme_path.replace(/\\/g, '/');
                    console.log('[Novaframe] Newly installed theme activated:', installedPath);
                    await ConfigManager.setTheme(installedPath);
                    if (selector) {
                        selector.value = installedPath;
                    }
                    updateSettingsScope(installedPath);
                }

                // A changed selection already emits theme-changed.
                if (selector?.value === previousTheme) {
                    try {
                        await emit('theme-reload', previousTheme || null);
                    } catch (_) {}
                }
            } catch (e) {
                status.textContent = 'Couldn’t finish refreshing wallpapers.';
                console.error('[Novaframe] Refresh error:', e);
            } finally {
                statusTimer = setTimeout(() => { status.textContent = ''; }, 8000);
                refreshBtn.disabled = false;
                delete refreshBtn.dataset.busy;
                refreshBtn.classList.remove('spinning');
            }
        });
    }

    // Wire the "Launch on startup" toggle
    const autostartToggle = document.getElementById('autostartToggle');
    if (autostartToggle) {
        try {
            autostartToggle.checked = await invoke('get_autostart');
        } catch (err) {
            console.error('[Novaframe] get_autostart failed:', err);
        }
        autostartToggle.addEventListener('change', async (e) => {
            const enabled = e.target.checked;
            try {
                await invoke('set_autostart', { enabled });
            } catch (err) {
                console.error('[Novaframe] set_autostart failed:', err);
                e.target.checked = !enabled;
            }
        });
    }

    // 4. Library management, rotation and power controls
    initDeleteThemeButton();
    initFpsControl();
    initBatterySaverToggle();
    initRotationControls();

    // 5. Scan available themes and update active theme selection
    await scanThemes();
    
    const activeTheme = await ConfigManager.getTheme();
    console.log("[Novaframe] Active theme from config:", activeTheme);
    if (activeTheme && selector) {
        selector.value = activeTheme;
    }
    
    updateSettingsScope(activeTheme);
}

// ── Library management ─────────────────────────────────────────────────────
// Until now the only way to remove a wallpaper was to find AppData by hand.
// The engine installs one theme per purchase and never removed anything, so a
// library grew monotonically and the dropdown with it.
function initDeleteThemeButton() {
    const btn = document.getElementById('deleteThemeBtn');
    const selector = document.getElementById('themeSelector');
    if (!btn || !selector) return;

    btn.addEventListener('click', async () => {
        const themePath = selector.value;
        if (!themePath) return;

        const label = ThemeManager.manifestCache[themePath]?.label || 'this wallpaper';
        const dirName = themePath.split(/[/\\]/).pop();

        const ok = await confirmInPanel(
            `Remove "${label}" from this machine? You can re-apply it any time from My Vault.`,
            'Remove'
        );
        if (!ok) return;

        try {
            await invoke('delete_theme', { name: dirName });
        } catch (err) {
            console.error('[Novaframe] delete_theme failed:', err);
            alertInPanel(`Could not remove that wallpaper: ${err}`);
            return;
        }

        // Forget the cached manifest and the active-theme pointer, then rescan:
        // scanThemes auto-selects the first remaining theme when the active one
        // is gone, which is exactly the behaviour wanted here.
        delete ThemeManager.manifestCache[themePath];
        refreshThemeUpdateNotice(ThemeManager.getInstalledManifests());
        if ((await ConfigManager.getTheme()) === themePath) {
            await ConfigManager.setTheme('');
        }
        await scanThemes();
        updateSettingsScope(await ConfigManager.getTheme());
    });
}

// ── Target Frame Rate ──────────────────────────────────────────────────────
function initFpsControl() {
    const selector = document.getElementById('fpsSelector');
    if (!selector) return;

    selector.value = String(config.target_fps || 30);

    selector.addEventListener('change', async (e) => {
        const val = Number(e.target.value) || 30;
        config = { ...config, target_fps: val };
        await ConfigManager.saveConfig();

        if (ThemeManager.currentIframe?.contentWindow) {
            ThemeManager.currentIframe.contentWindow.postMessage({
                type: 'novaframe-settings',
                settings: { fps: val }
            }, '*');
        }
    });
}

// ── Pause on battery ───────────────────────────────────────────────────────
function initBatterySaverToggle() {
    const toggle = document.getElementById('batterySaverToggle');
    if (!toggle) return;

    toggle.checked = config.pause_on_battery === true;
    // Rust holds this in an atomic that resets on every launch, so push the
    // saved value back in at startup rather than waiting for a user change.
    invoke('set_battery_saver', { enabled: toggle.checked })
        .catch(err => console.error('[Novaframe] set_battery_saver failed:', err));

    toggle.addEventListener('change', async (e) => {
        const enabled = e.target.checked;
        config.pause_on_battery = enabled;
        await ConfigManager.saveConfig();
        try {
            await invoke('set_battery_saver', { enabled });
        } catch (err) {
            console.error('[Novaframe] set_battery_saver failed:', err);
        }
    });
}

// ── Rotation ───────────────────────────────────────────────────────────────
// Owned by the settings window alone. The main window already polls the store
// for `activeTheme` once a second, so switching the theme here propagates
// through the existing path — no second mount mechanism, no risk of both
// windows rotating out of step.
let _rotationTimer = null;

function initRotationControls() {
    const toggle = document.getElementById('rotationToggle');
    const intervalRow = document.getElementById('rotationIntervalRow');
    const intervalSelect = document.getElementById('rotationInterval');
    if (!toggle || !intervalSelect || !intervalRow) return;

    toggle.checked = config.rotation_enabled === true;
    intervalSelect.value = String(config.rotation_interval_min || 60);
    intervalRow.style.display = toggle.checked ? 'block' : 'none';

    toggle.addEventListener('change', async (e) => {
        config.rotation_enabled = e.target.checked;
        intervalRow.style.display = e.target.checked ? 'block' : 'none';
        await ConfigManager.saveConfig();
        startRotationTimer();
    });

    intervalSelect.addEventListener('change', async (e) => {
        config.rotation_interval_min = Number(e.target.value) || 60;
        await ConfigManager.saveConfig();
        startRotationTimer();
    });

    startRotationTimer();
}

function startRotationTimer() {
    if (_rotationTimer) {
        clearInterval(_rotationTimer);
        _rotationTimer = null;
    }
    if (!config.rotation_enabled) return;

    const minutes = Number(config.rotation_interval_min) || 60;
    _rotationTimer = setInterval(rotateToNextTheme, minutes * 60 * 1000);
}

async function rotateToNextTheme() {
    const selector = document.getElementById('themeSelector');
    if (!selector) return;

    const options = Array.from(selector.querySelectorAll('option')).filter(o => o.value !== '');
    // One wallpaper isn't a rotation; two or more is.
    if (options.length < 2) return;

    const current = await ConfigManager.getTheme();
    const index = options.findIndex(o => o.value === current);
    const next = options[(index + 1) % options.length];
    if (!next || next.value === current) return;

    selector.value = next.value;
    await ConfigManager.setTheme(next.value);
    updateSettingsScope(next.value);
    console.log('[Novaframe] rotation → ', next.textContent);
}

// ── Dynamic Theme Scanner (Module 1) ───────────────────────────────────────
async function scanThemes() {
    const selector = document.getElementById('themeSelector');
    if (!selector) return;

    try {
        const themesDir = await getThemesDir();
        console.log("[Novaframe] Scanning themes directory:", themesDir);
        const entries = await readDir(themesDir);
        console.log("[Novaframe] Found entries:", entries);
        
        // Read all manifests in parallel — sequential awaits made panel-open
        // latency scale linearly with installed theme count. Skip hidden files and zip archives.
        const themeDirs = entries.filter(entry => {
            if (!entry?.name || entry.name.startsWith('.')) return false;
            if (entry.isDirectory === false || entry.isFile === true) return false;
            const lower = entry.name.toLowerCase();
            if (lower.endsWith('.zip') || lower.endsWith('.zip.imported') || lower.endsWith('.js')) return false;
            return true;
        });
        if (themeDirs.length === 0 && entries.length > 0) {
            console.warn('[Novaframe] scanThemes: every entry was filtered out', entries);
        }

        const scanned = await Promise.all(themeDirs.map(async (entry) => {
            const themePath = `${themesDir}/${entry.name}`;
            try {
                const { manifest } = await ThemeManager.readManifest(themePath);
                // Forward-compat: a theme built for a newer manifest schema
                // is kept out of the dropdown so the engine never renders a
                // format it doesn't understand.
                if (manifestNeedsNewerEngine(manifest)) {
                    console.warn(`[Novaframe] Skipping "${manifest.name || entry.name}": manifest_version ${manifest.manifest_version} needs a newer engine (supports ${ENGINE_MANIFEST_VERSION}).`);
                    return null;
                }
                const renderMode = manifest.render_mode || 'external-html';
                return {
                    themePath,
                    label: manifest.name || entry.name,
                    mode: renderMode,
                    render_mode: renderMode,
                    custom_settings: manifest.custom_settings || null,
                    // Used by checkThemeContentUpdates: theme_id is the
                    // marketplace wallpaper UUID, version the installed build.
                    theme_id: manifest.theme_id || null,
                    version: manifest.version || null
                };
            } catch (scanErr) {
                console.warn("[Novaframe] scanThemes skipped directory:", themePath, scanErr);
                return null;
            }
        }));
        const nextCache = {};
        const fragment = document.createDocumentFragment();
        for (const t of scanned) {
            if (!t) continue;
            const { themePath, label, mode, render_mode, custom_settings, theme_id, version } = t;
            nextCache[themePath] = { label, mode, render_mode, custom_settings, theme_id, version };

            const option = document.createElement('option');
            option.value = themePath;
            option.dataset.renderMode = mode;
            option.textContent = label;
            fragment.appendChild(option);
        }
        const activeTheme = await ConfigManager.getTheme();
        ThemeManager.manifestCache = nextCache;
        refreshThemeUpdateNotice(ThemeManager.getInstalledManifests());
        selector.innerHTML = '<option value="" disabled selected>Select Wallpaper</option>';
        selector.appendChild(fragment);
        console.log("[Novaframe] Active theme from config:", activeTheme);
        
        let targetTheme = activeTheme;
        
        // If activeTheme is missing or points to the old Internal-Legacy ("")
        if (!activeTheme || activeTheme === "") {
            const options = selector.querySelectorAll('option');
            const themeOptions = Array.from(options).filter(o => o.value !== '');
            if (themeOptions.length > 0) {
                targetTheme = themeOptions[0].value;
                console.log("[Novaframe] Auto-selecting first available theme:", targetTheme);
            }
        }
        
        if (targetTheme) {
            selector.value = targetTheme;
            if (selector.value !== targetTheme) {
                console.warn("[Novaframe] Active theme not in dropdown — was it installed correctly?", targetTheme);
                // Fallback to first theme if active theme is invalid
                const themeOptions = Array.from(selector.querySelectorAll('option')).filter(o => o.value !== '');
                if (themeOptions.length > 0) {
                    selector.value = themeOptions[0].value;
                    targetTheme = themeOptions[0].value;
                }
            }
            await ConfigManager.setTheme(targetTheme);
            if (isMainWindow()) {
                ThemeManager.loadTheme(targetTheme);
            }
        }
        return true;
    } catch (e) {
        console.error("[Novaframe] scanThemes failed:", e);
        return false;
    }
}

// Width-constrained replacement for window.alert()/confirm(). Native dialogs
// render centered in the ~360px settings window, overflowing their buttons off
// the right edge — this overlay is constrained to the window width. Module
// scope so the deep-link listener (which runs outside initSettingsUI) can use
// it on its error paths, exactly when the user needs to read the message.
// Keeps the panel locked open while up so the hover-poll loop can't collapse
// the window out from under it.
//
//   message  – body text
//   buttons  – [{ label, value, variant, isDefault, isCancel }]
//              variant: 'primary' (green) | 'danger' (red) | 'neutral' (grey)
//              isDefault → initially focused
//              isCancel  → triggered by Escape + overlay click
// Resolves with the chosen button's `value`.
const MODAL_BTN_VARIANTS = {
    primary: 'background:#10b981;color:#022c22;',
    danger:  'background:#ef4444;color:#fff;',
    neutral: 'background:rgba(255,255,255,0.06);border-color:rgba(255,255,255,0.14);color:#e0e8ff;',
};
function modalInPanel({ message, buttons }) {
    return new Promise((resolve) => {
        setPanelLocked(true);

        const previousFocus = document.activeElement;
        const overlay = document.createElement('div');
        overlay.style.cssText =
            'position:fixed;inset:0;z-index:100000;display:flex;align-items:center;' +
            'justify-content:center;padding:12px;background:rgba(0,0,0,0.55);';

        const card = document.createElement('div');
        card.style.cssText =
            'box-sizing:border-box;width:100%;max-width:300px;background:#0f141d;' +
            'border:1px solid rgba(255,255,255,0.12);border-radius:8px;padding:18px 16px;' +
            'color:#e0e8ff;font-size:14px;line-height:1.4;box-shadow:0 8px 30px rgba(0,0,0,0.5);';

        const msg = document.createElement('p');
        msg.textContent = message;
        msg.style.cssText = 'margin:0 0 16px 0;';

        const row = document.createElement('div');
        row.style.cssText = 'display:flex;gap:8px;';

        const cleanup = (value) => {
            document.removeEventListener('keydown', onKey);
            overlay.remove();
            previousFocus?.focus();
            setPanelLocked(false);
            resolve(value);
        };

        const cancelBtn = buttons.find(b => b.isCancel);
        const onKey = (e) => {
            if (e.key === 'Escape' && cancelBtn) cleanup(cancelBtn.value);
        };

        let toFocus = null;
        for (const spec of buttons) {
            const btn = document.createElement('button');
            btn.textContent = spec.label;
            btn.style.cssText =
                'flex:1;padding:8px 10px;border-radius:6px;font-size:13px;font-weight:600;' +
                'cursor:pointer;border:1px solid transparent;' +
                (MODAL_BTN_VARIANTS[spec.variant] || MODAL_BTN_VARIANTS.neutral);
            btn.addEventListener('click', () => cleanup(spec.value));
            if (spec.isDefault) toFocus = btn;
            row.appendChild(btn);
        }

        overlay.addEventListener('click', (e) => {
            if (e.target === overlay && cancelBtn) cleanup(cancelBtn.value);
        });
        document.addEventListener('keydown', onKey);

        card.appendChild(msg);
        card.appendChild(row);
        overlay.appendChild(card);
        document.body.appendChild(overlay);
        (toFocus || row.firstChild)?.focus();
    });
}

// Single-button acknowledgement. Resolves when dismissed.
function alertInPanel(message) {
    return modalInPanel({
        message,
        buttons: [{ label: 'OK', value: undefined, variant: 'primary', isDefault: true, isCancel: true }],
    });
}

// Two-button confirm. Resolves true on confirm, false on cancel/Escape/overlay.
function confirmInPanel(message, confirmLabel = 'Confirm', variant = 'danger') {
    return modalInPanel({
        message,
        buttons: [
            { label: 'Cancel', value: false, variant: 'neutral', isCancel: true, isDefault: true },
            { label: confirmLabel, value: true, variant },
        ],
    });
}


// Guard so the deep-link listener is bound exactly once per JS context. Deep
// links (novaframe://apply?token=…) are emitted from Rust to ALL windows; only
// the settings window performs the download/install to avoid two windows racing
// the same extract+rename (which on Windows corrupts the theme dir → blank
// dropdown). Registered from DOMContentLoaded, decoupled from scanThemes so a
// failed theme scan can never leave the deep link unhandled.
let engineApplyListenerRegistered = false;
const applyQueue = [];
let isProcessingApplyQueue = false;
let activeInstall = null;

// Rust emits theme-installed just before the apply command returns. Share
// that scan only within this queue item, including a completed early scan.
function activateInstalledTheme(path) {
    if (activeInstall?.path === path) return activeInstall.promise;
    const promise = scanThemes().then(async () => {
        await ConfigManager.setTheme(path);
        updateSettingsScope(path);
    });
    if (isProcessingApplyQueue) activeInstall = { path, promise };
    return promise;
}

async function processApplyQueue() {
    if (isProcessingApplyQueue || applyQueue.length === 0) return;
    isProcessingApplyQueue = true;

    while (applyQueue.length > 0) {
        const token = applyQueue.shift();
        const TAG = '[Main]';
        const stamp = `[${Date.now() % 100000}]`;
        console.log(TAG, stamp, 'engine-apply-theme processing token len:', token?.length ?? 0);

        try {
            const applyTask = invoke('handle_engine_apply', { token });
            const timeoutTask = new Promise((_, reject) =>
                setTimeout(() => reject(new Error('Engine apply timed out after 190s')), 190000)
            );
            const installedThemeId = await Promise.race([applyTask, timeoutTask]);
            console.log(TAG, stamp, `✅ Rust handle_engine_apply returned dir=${installedThemeId}`);

            const themesDir = await getThemesDir();
            const absoluteThemePath = `${themesDir}/${installedThemeId}`;
            await activateInstalledTheme(absoluteThemePath);
            console.log(TAG, stamp, 'ConfigManager.setTheme ok.');
        } catch (err) {
            console.error(TAG, stamp, '❌ handle_engine_apply failed:', err);
            const msg = typeof err === 'string' ? err : (err?.message ?? 'License verification failed.');
            await alertInPanel(msg);
        } finally {
            activeInstall = null;
        }
    }

    isProcessingApplyQueue = false;
}

let unlistenEngineApply = null;
let applyEventsSeen = 0;

async function registerEngineApplyListener() {
    if (engineApplyListenerRegistered) return;
    engineApplyListenerRegistered = true;

    try {
        unlistenEngineApply = await listen('engine-apply-theme', (event) => {
            applyEventsSeen++;
            const token = event?.payload;
            if (token) {
                applyQueue.push(token);
                processApplyQueue();
            }
        });
    } catch (err) {
        console.error('[Main] Failed to listen to engine-apply-theme:', err);
        // Never flush without a live listener: a token handed over now would
        // be consumed with nothing to apply it. Stay disarmed (Rust buffers
        // arrivals) and retry so buffered tokens are not stranded.
        engineApplyListenerRegistered = false;
        setTimeout(registerEngineApplyListener, 1000);
        return;
    }

    // Only now that listen() succeeded does Rust hand back any token buffered
    // while this webview was loading (cold-start deep links). Returned
    // directly, so it cannot be delivered twice.
    // Ordering guard: Rust releases its lock before responding, so a warm
    // event can reach this listener before the flush response. Every event
    // this listener receives is newer than the flushed token (it was buffered
    // before the listener armed), so applying the flushed token after any of
    // them would leave an older wallpaper applied last. Any event since this
    // synchronous capture point supersedes it — drop it.
    const eventsAtFlush = applyEventsSeen;
    invoke('flush_pending_deeplink')
        .then((token) => {
            if (token && applyEventsSeen === eventsAtFlush) {
                applyQueue.push(token);
                processApplyQueue();
            }
        })
        .catch(() => {});
}

window.addEventListener('beforeunload', () => {
    // Reload/teardown: disarm Rust's emit path so arrivals hitting the gap
    // buffer for the next registration instead of firing into a
    // listener that no longer exists.
    invoke('js_listener_detached').catch(() => {});
    if (typeof unlistenEngineApply === 'function') {
        unlistenEngineApply();
        unlistenEngineApply = null;
    }
});

document.addEventListener('DOMContentLoaded', async () => {
    // Delegated panel locking for selects + color pickers (covers dynamically
    // created custom-setting controls too).
    initPanelLockDelegation();

    window.addEventListener('error', (e) => reportJsError('window.error', e.error || e.message));
    window.addEventListener('unhandledrejection', (e) => reportJsError('unhandledrejection', e.reason));

    // Standalone Storage Fallback listener (cross-origin browser support)
    window.addEventListener('storage', (e) => {
        if (e.key === 'activeTheme') {
            const newTheme = e.newValue || null;
            if (isMainWindow()) {
                ThemeManager.loadTheme(newTheme);
            }
        } else if (e.key === 'novaframe_config') {
            try {
                if (e.newValue) {
                    config = setConfig(JSON.parse(e.newValue));
                }
            } catch (err) {}
        }
    });

    await ConfigManager.init();

    // Register inter-window event listeners before window init so first-run
    // theme selection in settings can never race ahead of main's listener.
    await listen('theme-changed', async (event) => {
        const newTheme = event.payload || null;

        if (isMainWindow()) {
            ThemeManager.loadTheme(newTheme);
        } else {
            ThemeManager.currentThemePath = newTheme;
            updateSettingsScope(newTheme);
        }
    });

    listen('theme-reload', (event) => {
        const path = event.payload || ThemeManager.currentThemePath;
        if (isMainWindow() && path) {
            ThemeManager.loadTheme(path, true);
        }
    });

    listen('theme-installed', async (event) => {
        const absoluteThemePath = event.payload ? event.payload.replace(/\\/g, '/') : null;
        console.log("[Novaframe] Received theme-installed event with path:", absoluteThemePath);
        if (isSettingsWindow()) {
            await activateInstalledTheme(absoluteThemePath);
        } else {
            ThemeManager.loadTheme(absoluteThemePath, true);
        }
    });

    listen('config-changed', (event) => {
        if (event.payload) {
            config = setConfig(event.payload);
            relayThemeSettingsToIframe(ThemeManager.currentThemePath, ThemeManager.currentIframe, config);
        }
    });

    listen('theme-action', (event) => {
        const settingId = event.payload;
        if (settingId && ThemeManager.currentIframe?.contentWindow) {
            ThemeManager.currentIframe.contentWindow.postMessage({
                type: 'novaframe-settings',
                settings: { [settingId]: true }
            }, '*');
        }
    });

    if (isMainWindow()) {
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden && !getLastKnownOcclusion() && ThemeManager.currentIframe) {
                console.log('[Novaframe] System wake/visibility restored — verifying iframe state');
            }
        });
    }

    await listen('occlusion-change', (event) => {
        const isVisible = event.payload;
        setLastKnownOcclusion(!isVisible);
        if (ThemeManager.currentIframe) {
            ThemeManager.currentIframe.style.display = isVisible ? 'block' : 'none';
            if (ThemeManager.currentIframe.contentWindow) {
                try {
                    ThemeManager.currentIframe.contentWindow.postMessage({
                        type: 'novaframe-occlusion',
                        occluded: !isVisible
                    }, '*');
                } catch (_) {}
            }
        }
    });

    initDualWindowSystem();

    if (isSettingsWindow()) {
        registerEngineApplyListener();
        initSettingsUI();
    }
});


import {
    checkAndInstallUpdate,
    showOnboardingOnce,
    checkThemeContentUpdates,
    refreshThemeUpdateNotice
} from './modules/updater.js';

// Auto-Updater Integration DOM Bindings
const updateBtn = document.getElementById('updateBtn');
const updateStatus = document.getElementById('updateStatus');

if (updateBtn) {
    let manualAttempt = 0;
    updateBtn.addEventListener('click', async () => {
        const attempt = ++manualAttempt;
        if (updateStatus) updateStatus.innerText = '';
        try {
            await checkAndInstallUpdate({ silent: false });
        } catch (error) {
            console.error('Update error:', error);
            if (updateStatus) {
                updateStatus.innerText = `Update failed: ${error}`;
                updateStatus.style.color = '#ef4444';
            }
        } finally {
            setTimeout(() => {
                if (attempt !== manualAttempt) return;
                if (updateStatus && (updateStatus.innerText.includes('latest version') || updateStatus.innerText.includes('failed'))) {
                    updateStatus.innerText = '';
                }
            }, 5000);
        }
    });
}

// Automatic background check execution
if (isSettingsWindow()) {
    const AUTO_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
    const silentCheck = () => checkAndInstallUpdate({ silent: true })
        .catch(err => console.error('[Updater] background check failed:', err));
    const themeCheck = () => checkThemeContentUpdates(ThemeManager.getInstalledManifests())
        .catch(err => console.error('[ThemeUpdates] background check failed:', err));
    setTimeout(silentCheck, 60 * 1000);
    setInterval(silentCheck, AUTO_CHECK_INTERVAL_MS);
    setTimeout(themeCheck, 20 * 1000);
    setInterval(themeCheck, AUTO_CHECK_INTERVAL_MS);
} else {
    setTimeout(() => {
        if (!ThemeManager.currentManifest) {
            toggleWelcomeOverlay(true);
        } else {
            showOnboardingOnce(config, () => ConfigManager.saveConfig());
        }
    }, 2500);
}

// ── Top-level fail-open control wiring ──────────────────────────────────────
function wireCriticalControls() {
    const quitBtn = document.getElementById('quitEngineBtn');
    if (quitBtn && !quitBtn._wired) {
        quitBtn._wired = true;
        quitBtn.addEventListener('click', async () => {
            invoke('log_from_js', { message: '[CLICK] quitEngineBtn clicked' }).catch(() => {});
            try { await invoke('quit_engine'); }
            catch (err) { console.error('[Novaframe] quit_engine failed:', err); }
        });
    }
    const openStoreBtn = document.getElementById('openStoreBtn');
    if (openStoreBtn && !openStoreBtn._wired) {
        openStoreBtn._wired = true;
        openStoreBtn.addEventListener('click', async () => {
            invoke('log_from_js', { message: '[CLICK] openStoreBtn clicked' }).catch(() => {});
            try { await invoke('open_storefront_window'); }
            catch (err) { console.error('[Novaframe] open_storefront_window failed:', err); }
        });
    }
}
wireCriticalControls();

