use tauri::Emitter;
use tauri::Manager;
use std::time::Instant;

use crate::dlog;
use crate::state::{DeliveryState, LAST_DEEPLINK_SEEN, DELIVERY};

/// Outcome of routing one deduped token.
enum Routed {
    Delivered,
    Buffered,
}

/// Where a token goes given the current listener state.
///
/// Called with the DELIVERY lock held on purpose: emitting inside the lock
/// keeps arrival order == delivery order, and it makes the failed-emit
/// fallback atomic. By the invariant in `state.rs`, `listener_ready` implies
/// `pending` is empty, so a failing emit can only ever buffer into an empty
/// slot — an older in-flight token can never overwrite a newer buffered one.
/// Holding the lock across `emit` is safe: `emit` only queues IPC for the
/// webview; JS runs asynchronously and cannot re-enter this lock.
fn route_token(
    state: &mut DeliveryState,
    token: String,
    emit: &mut dyn FnMut(&str) -> Result<(), String>,
) -> Routed {
    if !state.listener_ready {
        state.pending = Some(token); // latest token wins
        return Routed::Buffered;
    }
    let routed = match emit(&token) {
        Ok(()) => Routed::Delivered,
        Err(_) => {
            // The listener is gone (window destroyed, or the webview context
            // reloading): disarm and buffer so the next successful attach
            // delivers this token instead of losing it. Safe to overwrite:
            // listener_ready implied pending was empty on entry.
            state.listener_ready = false;
            state.pending = Some(token);
            Routed::Buffered
        }
    };
    debug_assert!(
        !(state.listener_ready && state.pending.is_some()),
        "invariant: listener_ready implies nothing is buffered"
    );
    routed
}

/// JS calls this immediately after its `engine-apply-theme` listener binds.
/// Marks the listener live and returns any token buffered while the webview
/// was loading (the cold-start deep link). Returned directly to JS rather
/// than re-emitted, so a token can never be delivered twice through this
/// path. Registration must have succeeded before JS calls this — otherwise
/// the returned token would be consumed with no listener to apply it.
#[tauri::command]
pub fn flush_pending_deeplink(app: tauri::AppHandle) -> Option<String> {
    let token = {
        let mut state = match DELIVERY.lock() {
            Ok(g) => g,
            Err(_) => return None,
        };
        attach_and_take(&mut state)
    };
    if let Some(t) = &token {
        dlog(
            &app,
            &format!(
                "[deeplink] flushing pending token_len={} to JS listener",
                t.len()
            ),
        );
    }
    token
}

/// The attach half of the state machine, split out so tests can drive both
/// arrival/flush orderings without an `AppHandle`: arm the listener and take
/// any buffered token.
fn attach_and_take(state: &mut DeliveryState) -> Option<String> {
    state.listener_ready = true;
    state.pending.take()
}

/// JS calls this from `beforeunload` (reload/teardown) so arrivals buffer
/// for the next registration instead of emitting into a dead listener.
#[tauri::command]
pub fn js_listener_detached() {
    if let Ok(mut state) = DELIVERY.lock() {
        state.listener_ready = false;
    }
}

/// True when the same token re-arrives inside the 1.5s dedup window.
/// Otherwise records `token` as seen (latest arrival wins). A duplicate does
/// not refresh the window — matching the pre-refactor behaviour exactly.
fn is_duplicate(seen: &mut Option<(String, Instant)>, token: &str, now: Instant) -> bool {
    if let Some((last_token, last_time)) = seen.as_ref() {
        if last_token == token && now.duration_since(*last_time).as_millis() < 1500 {
            return true;
        }
    }
    *seen = Some((token.to_string(), now));
    false
}

// Incoming deep links can contain an authorization token. Log only a fixed
// receipt label, never any user-controlled URL content.
fn deeplink_receipt_log(url_str: &str) -> &'static str {
    if url_str.starts_with("novaframe://apply") {
        "[deeplink] received apply URL"
    } else {
        "[deeplink] received unsupported URL"
    }
}

pub fn process_deeplink_url(app: &tauri::AppHandle, url_str: &str) {
    dlog(app, deeplink_receipt_log(url_str));
    if url_str.starts_with("novaframe://apply") {
        let parsed = match tauri::Url::parse(url_str) {
            Ok(u) => u,
            Err(_) => return,
        };
        if let Some(query) = parsed.query() {
            let raw_token = query
                .split('&')
                .find(|p| p.starts_with("token="))
                .and_then(|p| p.strip_prefix("token="));

            let decoded_res = raw_token.and_then(decode_deeplink_token);
            match decoded_res {
                Some(token_str) => {
                    let duplicate = match LAST_DEEPLINK_SEEN.lock() {
                        Ok(mut guard) => is_duplicate(&mut guard, &token_str, Instant::now()),
                        Err(_) => false,
                    };
                    if duplicate {
                        dlog(app, "[deeplink] deduplicated duplicate trigger within 1.5s window");
                        return;
                    }

                    let token_len = token_str.len();
                    let routed = {
                        let mut state = match DELIVERY.lock() {
                            Ok(g) => g,
                            Err(_) => return,
                        };
                        route_token(&mut state, token_str, &mut |tok| {
                            let win = app.get_webview_window("settings").ok_or_else(|| {
                                dlog(app, "[deeplink] settings window missing");
                                "settings window missing".to_string()
                            })?;
                            win.emit("engine-apply-theme", tok).map_err(|e| {
                                dlog(
                                    app,
                                    &format!("[deeplink] emit engine-apply-theme error: {}", e),
                                );
                                e.to_string()
                            })
                        })
                    };
                    match routed {
                        Routed::Delivered => dlog(
                            app,
                            &format!(
                                "[deeplink] emitting engine-apply-theme token_len={}",
                                token_len
                            ),
                        ),
                        Routed::Buffered => dlog(
                            app,
                            &format!(
                                "[deeplink] buffering pending token_len={} (JS listener not ready)",
                                token_len
                            ),
                        ),
                    }
                }
                None => {
                    dlog(app, "[deeplink] token= param missing or invalid UTF-8");
                }
            }
        } else {
            dlog(app, "[deeplink] apply URL had no query string");
        }
    }
}

pub fn decode_deeplink_token(raw_token: &str) -> Option<String> {
    percent_encoding::percent_decode_str(raw_token)
        .decode_utf8()
        .ok()
        .map(|s| s.into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{mpsc, Arc, Barrier, Mutex};
    use std::thread;
    use std::time::Duration;

    #[test]
    fn receipt_log_never_contains_deeplink_payload() {
        assert_eq!(
            deeplink_receipt_log("novaframe://apply?token=synthetic-test-secret"),
            "[deeplink] received apply URL"
        );
        assert_eq!(
            deeplink_receipt_log("unsupported://token=synthetic-test-secret"),
            "[deeplink] received unsupported URL"
        );
    }

    fn new_state() -> DeliveryState {
        DeliveryState {
            listener_ready: false,
            pending: None,
        }
    }

    /// Route a token through the success path, recording the delivery.
    /// The emit closure is scoped to this call so tests can read `delivered`
    /// afterwards.
    fn route_ok(state: &mut DeliveryState, token: &str, delivered: &mut Vec<String>) -> Routed {
        let mut emit = |tok: &str| {
            delivered.push(tok.to_string());
            Ok::<(), String>(())
        };
        route_token(state, token.to_string(), &mut emit)
    }

    /// Route a token through the failure path (window missing / emit error).
    fn route_fail(state: &mut DeliveryState, token: &str) -> Routed {
        let mut emit = |_tok: &str| Err("settings window missing".to_string());
        route_token(state, token.to_string(), &mut emit)
    }

    fn assert_invariant(state: &DeliveryState) {
        assert!(
            !(state.listener_ready && state.pending.is_some()),
            "invariant violated: listener_ready implies nothing is buffered"
        );
    }

    #[test]
    fn cold_start_buffers_until_listener_attaches_then_warm_path_emits() {
        let mut state = new_state();
        let mut delivered = Vec::new();

        // Cold start: token arrives before the settings webview has bound its
        // listener (the historical bug: it was emitted into a loading page
        // and lost). It must buffer, not emit.
        assert!(matches!(
            route_ok(&mut state, "cold", &mut delivered),
            Routed::Buffered
        ));
        assert_eq!(state.pending.as_deref(), Some("cold"));
        assert!(delivered.is_empty());
        assert_invariant(&state);

        // JS registered successfully -> flush hands the token back directly.
        assert_eq!(attach_and_take(&mut state).as_deref(), Some("cold"));
        assert!(state.pending.is_none());
        assert_invariant(&state);

        // Warm path from here on: emitted straight to the live listener.
        assert!(matches!(
            route_ok(&mut state, "warm", &mut delivered),
            Routed::Delivered
        ));
        assert_eq!(delivered, vec!["warm".to_string()]);
        assert_invariant(&state);
    }

    #[test]
    fn flush_before_any_arrival_returns_none() {
        // Ordering: flush first (registration with nothing buffered), then
        // an arrival. Flush must return None and the arrival must emit.
        let mut state = new_state();
        assert_eq!(attach_and_take(&mut state), None);
        assert!(state.listener_ready);

        let mut delivered = Vec::new();
        assert!(matches!(
            route_ok(&mut state, "w", &mut delivered),
            Routed::Delivered
        ));
        assert_eq!(delivered, vec!["w".to_string()]);
        assert_invariant(&state);
    }

    #[test]
    fn failed_emit_disarms_and_buffers_for_next_attach() {
        // Missing window / destroyed webview: emit path fails, token must
        // fall back to the buffer and the listener must disarm so later
        // arrivals keep buffering instead of firing into a dead target.
        let mut state = new_state();
        attach_and_take(&mut state);

        assert!(matches!(route_fail(&mut state, "x"), Routed::Buffered));
        assert!(!state.listener_ready);
        assert_eq!(state.pending.as_deref(), Some("x"));
        assert_invariant(&state);

        // Window recreated, JS re-registers: flush returns the buffered token.
        assert_eq!(attach_and_take(&mut state).as_deref(), Some("x"));
        assert_invariant(&state);
    }

    #[test]
    fn older_failed_emit_never_overwrites_a_newer_pending_token() {
        let mut state = new_state();
        attach_and_take(&mut state);

        // Older token's emit fails (window died mid-flight): buffered, armed off.
        assert!(matches!(route_fail(&mut state, "older"), Routed::Buffered));

        // Newer token arrives while down: latest token wins, overwriting "older".
        let mut delivered = Vec::new();
        assert!(matches!(
            route_ok(&mut state, "newer", &mut delivered),
            Routed::Buffered
        ));
        assert_eq!(state.pending.as_deref(), Some("newer"));

        // The reverse (older overwriting newer) is unreachable by the
        // invariant: an in-flight emit only fails while pending is empty.
        assert_eq!(attach_and_take(&mut state).as_deref(), Some("newer"));
        assert_invariant(&state);
    }

    #[test]
    fn detach_forces_buffering_until_reattach() {
        // Reload path: JS beforeunload detaches, arrivals during reload
        // buffer, the reloaded context attaches and receives the token.
        let mut state = new_state();
        attach_and_take(&mut state);
        state.listener_ready = false; // mirrors js_listener_detached()

        let mut delivered = Vec::new();
        assert!(matches!(
            route_ok(&mut state, "during-reload", &mut delivered),
            Routed::Buffered
        ));
        assert!(delivered.is_empty());

        assert_eq!(
            attach_and_take(&mut state).as_deref(),
            Some("during-reload")
        );
        assert_invariant(&state);
    }

    #[test]
    fn arrival_versus_flush_both_interleavings_deliver_exactly_once() {
        // One deterministic arrival-vs-flush regression test covering both
        // orders: two threads are released together by a Barrier, then a
        // turnstile channel forces the requested order so the interleaving
        // is reproducible rather than scheduler-dependent. Whichever order
        // runs, the token must come out exactly once (via flush return or
        // via emit), with nothing left pending.
        for arrival_first in [true, false] {
            let state = Arc::new(Mutex::new(new_state()));
            let barrier = Arc::new(Barrier::new(2));
            let (tx, rx) = mpsc::channel::<()>();
            let rx = Arc::new(Mutex::new(rx));

            let arrival_state = Arc::clone(&state);
            let arrival_barrier = Arc::clone(&barrier);
            let arrival_rx = Arc::clone(&rx);
            let arrival_tx = tx.clone();
            let arrival = thread::spawn(move || {
                arrival_barrier.wait();
                if !arrival_first {
                    arrival_rx.lock().unwrap().recv().unwrap();
                }
                let mut delivered = Vec::new();
                let routed = {
                    let mut st = arrival_state.lock().unwrap();
                    route_ok(&mut st, "tok", &mut delivered)
                };
                let _ = arrival_tx.send(());
                (routed, delivered)
            });

            let flush_state = Arc::clone(&state);
            let flush_barrier = Arc::clone(&barrier);
            let flush_rx = Arc::clone(&rx);
            let flush = thread::spawn(move || {
                flush_barrier.wait();
                if arrival_first {
                    flush_rx.lock().unwrap().recv().unwrap();
                }
                let taken = {
                    let mut st = flush_state.lock().unwrap();
                    attach_and_take(&mut st)
                };
                let _ = tx.send(());
                taken
            });

            let (routed, delivered) = arrival.join().unwrap();
            let taken = flush.join().unwrap();

            let total = taken.is_some() as usize + delivered.len();
            assert_eq!(total, 1, "arrival_first={}: token delivered exactly once", arrival_first);
            if arrival_first {
                // Cold ordering: arrival buffered, flush handed it back.
                assert!(matches!(routed, Routed::Buffered));
                assert_eq!(taken.as_deref(), Some("tok"));
                assert!(delivered.is_empty());
            } else {
                // Warm ordering: flush armed first, arrival emitted directly.
                assert_eq!(taken, None);
                assert!(matches!(routed, Routed::Delivered));
                assert_eq!(delivered, vec!["tok".to_string()]);
            }
            let st = state.lock().unwrap();
            assert!(st.pending.is_none());
            assert_invariant(&st);
        }
    }

    #[test]
    fn warm_event_can_be_emitted_before_the_flush_response_and_the_guard_keeps_newest_last() {
        // Demonstrates the ordering hazard behind the idle-check in app.js:
        // flush_pending_deeplink releases the DELIVERY lock, then still runs
        // dlog + response serialization before JS sees the token; a warm
        // arrival routed in that window is emitted first. JS would receive
        // [newer event, older flush token] — pushing both applies the older
        // wallpaper last, which is user-visible after a double-clicked Apply.
        // The second half mirrors the guard in app.js: the flush token is
        // queued only when nothing newer is already in flight.
        let state = Arc::new(Mutex::new(new_state()));
        // Cold token already buffered while the listener was down (the
        // arrival-first ordering covered by the previous test); the flush
        // below hands it back after arming.
        {
            let mut st = state.lock().unwrap();
            assert!(matches!(
                route_ok(&mut st, "cold", &mut Vec::new()),
                Routed::Buffered
            ));
        }
        let barrier = Arc::new(Barrier::new(2));
        // Turnstiles make the hazard deterministic instead of scheduler luck:
        // `armed` releases the arrival only after the flush has attached,
        // `routed` returns the flush response only after the warm arrival
        // has emitted — exactly the window in which JS can see the newer
        // event before the older flush token.
        let (armed_tx, armed_rx) = mpsc::channel::<()>();
        let (routed_tx, routed_rx) = mpsc::channel::<()>();

        // Flush thread: attach (arming), then hand the token to JS last.
        let flush_state = Arc::clone(&state);
        let flush_barrier = Arc::clone(&barrier);
        let flush = thread::spawn(move || {
            flush_barrier.wait();
            let taken = {
                let mut st = flush_state.lock().unwrap();
                attach_and_take(&mut st)
            };
            let _ = armed_tx.send(());
            // Wait until the warm arrival has routed and emitted — modelling
            // dlog + response latency after the lock is released.
            routed_rx.recv().unwrap();
            taken
        });

        // Warm arrival thread: routed after the arm, before the response.
        let arrival_state = Arc::clone(&state);
        let arrival_barrier = Arc::clone(&barrier);
        let arrival = thread::spawn(move || {
            arrival_barrier.wait();
            armed_rx.recv().unwrap(); // flush has armed the listener
            let mut delivered = Vec::new();
            let routed = {
                let mut st = arrival_state.lock().unwrap();
                route_ok(&mut st, "warm", &mut delivered)
            };
            let _ = routed_tx.send(());
            (routed, delivered)
        });

        let (routed, events) = arrival.join().unwrap();
        let flush_token = flush.join().unwrap();
        assert!(matches!(routed, Routed::Delivered), "warm event must be emitted post-arm");
        assert_eq!(flush_token.as_deref(), Some("cold"));

        // JS receives the warm event first, then the flush response:
        let events_seen = events.len(); // counter value after the warm event
        let mut apply_order = events;
        apply_order.extend(flush_token);
        assert_eq!(
            apply_order,
            vec!["warm", "cold"],
            "inversion reachable: the OLDER flush token arrives last"
        );
        // Unguarded queue would finish on the older token:
        assert_eq!(apply_order.last().unwrap(), "cold");

        // app.js guard: eventsAtFlush is captured synchronously right after
        // listen() binds; every event the listener receives is post-arm, so
        // any event since that capture supersedes the flushed token.
        let events_at_flush = 0usize; // captured before invoke
        assert_ne!(events_seen, events_at_flush, "warm event supersedes flush token");
        // The .then handler drops the flush token when the counter moved:
        let mut queue = apply_order[..events_seen].to_vec(); // events as queued
        if events_seen == events_at_flush {
            queue.push("cold".to_string());
        }
        assert_eq!(queue, vec!["warm".to_string()], "guard drops the superseded flush token");
        assert_eq!(queue.last().unwrap(), "warm", "newest wallpaper applies last");
    }

    #[test]
    fn dedup_window_allows_same_token_after_1_5s() {
        let mut seen = None;
        let t0 = Instant::now();

        assert!(!is_duplicate(&mut seen, "tok", t0)); // first arrival recorded
        assert!(is_duplicate(&mut seen, "tok", t0 + Duration::from_millis(1400)));
        // A duplicate does not refresh the window: 2s after the ORIGINAL
        // record the token is accepted again.
        assert!(!is_duplicate(&mut seen, "tok", t0 + Duration::from_millis(2000)));
        assert!(is_duplicate(&mut seen, "tok", t0 + Duration::from_millis(2100)));
        // A different token is never a duplicate of the previous one.
        assert!(!is_duplicate(&mut seen, "other", t0 + Duration::from_millis(2200)));
    }

    #[test]
    fn concurrent_arrivals_deliver_each_token_exactly_once() {
        let state = Arc::new(Mutex::new(DeliveryState {
            listener_ready: true,
            pending: None,
        }));
        let delivered = Arc::new(Mutex::new(Vec::<String>::new()));
        let barrier = Arc::new(Barrier::new(8));

        let handles: Vec<_> = (0..8)
            .map(|i| {
                let state = Arc::clone(&state);
                let delivered = Arc::clone(&delivered);
                let barrier = Arc::clone(&barrier);
                thread::spawn(move || {
                    barrier.wait();
                    for j in 0..50 {
                        let token = format!("t{}-{}", i, j);
                        let mut st = state.lock().unwrap();
                        {
                            let mut sink = delivered.lock().unwrap();
                            let mut emit = |tok: &str| {
                                sink.push(tok.to_string());
                                Ok::<(), String>(())
                            };
                            route_token(&mut st, token, &mut emit);
                        }
                        assert_invariant(&st);
                    }
                })
            })
            .collect();
        for h in handles {
            h.join().unwrap();
        }

        let st = state.lock().unwrap();
        let mut d = delivered.lock().unwrap();
        assert_eq!(d.len(), 400, "every token must be delivered exactly once");
        d.sort();
        d.dedup();
        assert_eq!(d.len(), 400, "no token may be delivered twice");
        assert!(st.pending.is_none());
        assert_invariant(&st);
    }

    #[test]
    fn concurrent_failure_keeps_state_consistent() {
        // Half the tokens fail to emit (window dies mid-run): under the lock
        // this serializes to some interleaving of the sequential cases, so
        // the assertions are safety-only: no duplicates, no invariant break,
        // and a surviving pending token was never also delivered.
        let state = Arc::new(Mutex::new(DeliveryState {
            listener_ready: true,
            pending: None,
        }));
        let delivered = Arc::new(Mutex::new(Vec::<String>::new()));
        let barrier = Arc::new(Barrier::new(4));

        let handles: Vec<_> = (0..4)
            .map(|i| {
                let state = Arc::clone(&state);
                let delivered = Arc::clone(&delivered);
                let barrier = Arc::clone(&barrier);
                thread::spawn(move || {
                    barrier.wait();
                    for j in 0..50 {
                        let token = format!("t{}-{}", i, j);
                        let fail = i % 2 == 0;
                        let mut st = state.lock().unwrap();
                        {
                            let mut sink = delivered.lock().unwrap();
                            let mut emit = |tok: &str| {
                                if fail {
                                    Err("window gone".to_string())
                                } else {
                                    sink.push(tok.to_string());
                                    Ok(())
                                }
                            };
                            route_token(&mut st, token, &mut emit);
                        }
                        assert_invariant(&st);
                    }
                })
            })
            .collect();
        for h in handles {
            h.join().unwrap();
        }

        let st = state.lock().unwrap();
        let mut d = delivered.lock().unwrap();
        d.sort();
        d.dedup();
        assert!(d.len() <= 200, "only success-path tokens can be delivered");
        if let Some(pending) = st.pending.as_ref() {
            assert!(!d.contains(pending), "a token must not be both delivered and pending");
        }
        assert_invariant(&st);
    }
}
