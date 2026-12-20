use tauri::Emitter;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Instant;

pub static LAST_DEEPLINK_SEEN: Mutex<Option<(String, Instant)>> = Mutex::new(None);

/// Delivery state for `novaframe://apply` tokens, guarded by ONE mutex so
/// readiness and the buffered token can never disagree (the old design had
/// them in separate locks: an emit could race the flush that reads pending).
///
/// Invariant: `listener_ready && pending.is_some()` is unreachable — attach
/// always takes pending, and buffering always happens with the listener
/// disarmed. That is what makes an older in-flight emit unable to overwrite
/// a newer buffered token.
pub struct DeliveryState {
    /// True once the settings webview has bound its `engine-apply-theme`
    /// listener (set by `flush_pending_deeplink`, cleared on detach/emit
    /// failure). Cold-start arrivals arrive before this and must buffer.
    pub listener_ready: bool,
    /// Newest not-yet-delivered token. Latest token wins.
    pub pending: Option<String>,
}

pub static DELIVERY: Mutex<DeliveryState> = Mutex::new(DeliveryState {
    listener_ready: false,
    pending: None,
});

pub static SETTINGS_PANEL_LOCKED: AtomicBool = AtomicBool::new(false);
pub static SETTINGS_PANEL_EXPANDED: AtomicBool = AtomicBool::new(false);

pub const COLLAPSED_WIDTH: f64 = 30.0;
pub const COLLAPSED_HEIGHT: f64 = 30.0;

pub static MANUAL_PAUSE: AtomicBool = AtomicBool::new(false);
pub static FULLSCREEN_ACTIVE: AtomicBool = AtomicBool::new(false);
pub static WINDOW_OCCLUDED: AtomicBool = AtomicBool::new(false);
pub static ON_BATTERY: AtomicBool = AtomicBool::new(false);
pub static BATTERY_SAVER_ENABLED: AtomicBool = AtomicBool::new(false);

/// Signal set to true when the app is shutting down, allowing background threads to exit.
pub static SHUTDOWN_SIGNAL: AtomicBool = AtomicBool::new(false);

pub fn recompute_wallpaper_visibility(app: &tauri::AppHandle) {
    let paused = MANUAL_PAUSE.load(Ordering::Relaxed)
        || FULLSCREEN_ACTIVE.load(Ordering::Relaxed)
        || WINDOW_OCCLUDED.load(Ordering::Relaxed)
        || (BATTERY_SAVER_ENABLED.load(Ordering::Relaxed) && ON_BATTERY.load(Ordering::Relaxed));
    let _ = app.emit("occlusion-change", !paused);
}
