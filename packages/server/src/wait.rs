//! Long-polling `wait` evaluation. Plan §Q5/§Q6/§Q7/§Q8.
//!
//! Pure evaluation (`eval_condition`) is mock-tree friendly so the unit tests
//! don't need GTK. The GTK-bound wrapper `eval_condition_in_app` reads
//! widgets through `tree::GtkTree` and is invoked from the GLib main thread
//! via `MainCmd::EvalWait`.
//!
//! `dispatch_tap` is the GTK-bound entry point used by `MainCmd::Tap`.

use std::cmp::min;
use std::time::{Duration, Instant};

use serde_json::Value;
use tokio::sync::{mpsc, oneshot};

use crate::gtk::prelude::*;
use crate::input::{
    focus_widget, resolve_xy, send_key, set_value_at, set_value_widget, type_text, validate_press,
    validate_press_widget, validate_tap, validate_touch_drag, validate_touch_drag_widget,
    FocusError, KeyError, PinchError, PressError, SetValueError, SwipeError, TapError,
    TouchDragError, TypeError,
};
use crate::main_thread::{MainCmd, WaitEvalError, WaitTickOutcome, WaitTickResult};
use crate::proto::{FocusRequest, TapTarget, TypeRequest, WaitCondition, WaitResult, Waypoint, XY};
use crate::state::AppDefinedState;
use crate::tree::{find_first, parse_selector, GtkTree, WidgetTree};

/// Polling interval (plan §Q7: fixed 100 ms internal).
pub const POLL_INTERVAL: Duration = Duration::from_millis(100);

/// Errors returned to the HTTP layer for `/test/wait`. Plan §Q8.
#[derive(Debug, Clone, PartialEq)]
pub enum WaitError {
    InvalidTimeout(&'static str),
    Eval(WaitEvalError),
    Timeout,
    Internal(String),
}

impl std::fmt::Display for WaitError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            WaitError::InvalidTimeout(reason) => write!(f, "invalid_timeout: {reason}"),
            WaitError::Eval(e) => write!(f, "eval: {e:?}"),
            WaitError::Timeout => write!(f, "wait_timeout"),
            WaitError::Internal(msg) => write!(f, "internal: {msg}"),
        }
    }
}

impl std::error::Error for WaitError {}

/// Maximum allowed `timeout_ms` (plan §Q8 任意 m3: 10 minutes).
pub const MAX_TIMEOUT_MS: u64 = 600_000;

/// Polling driver. Round-trips through `cmd_tx` once per tick; returns 200's
/// `WaitResult { elapsed_ms }` on match, `WaitError::Timeout` on deadline.
///
/// `app_state` is read directly (no GLib round-trip) for `AppStateEq` ticks.
pub async fn poll_until(
    cmd_tx: &mpsc::Sender<MainCmd>,
    app_state: AppDefinedState,
    condition: WaitCondition,
    timeout_ms: u64,
) -> Result<WaitResult, WaitError> {
    if timeout_ms == 0 {
        return Err(WaitError::InvalidTimeout("zero"));
    }
    if timeout_ms > MAX_TIMEOUT_MS {
        return Err(WaitError::InvalidTimeout("excessive"));
    }
    let started = Instant::now();
    let deadline = started + Duration::from_millis(timeout_ms);
    loop {
        let tick = match &condition {
            // App-defined state lives outside GTK, so read it directly without
            // round-tripping through the GLib main thread (`MainCmd::EvalWait`).
            // This keeps state push → poll latency below the GLib iteration
            // cost when state is updated frequently.
            WaitCondition::AppStateEq { path, value } => eval_app_state_eq(&app_state, path, value),
            _ => {
                let (tx, rx) = oneshot::channel();
                cmd_tx
                    .send(MainCmd::EvalWait {
                        condition: condition.clone(),
                        reply: tx,
                    })
                    .await
                    .map_err(|_| WaitError::Internal("main_thread channel closed".into()))?;
                rx.await
                    .map_err(|_| WaitError::Internal("main_thread reply dropped".into()))?
            }
        };
        match tick {
            WaitTickResult::Outcome(WaitTickOutcome::Matched) => {
                return Ok(WaitResult {
                    elapsed_ms: started.elapsed().as_millis() as u64,
                });
            }
            WaitTickResult::Outcome(WaitTickOutcome::NotYet) | WaitTickResult::SelectorNotFound => {
                // tick failure (plan Review C2): keep polling
            }
            WaitTickResult::PermanentFailure(e) => return Err(WaitError::Eval(e)),
        }
        let now = Instant::now();
        if now >= deadline {
            return Err(WaitError::Timeout);
        }
        let next = min(now + POLL_INTERVAL, deadline);
        tokio::time::sleep_until(next.into()).await;
    }
}

/// Evaluate one tick of `WaitCondition::AppStateEq` against the app-defined
/// state snapshot (T019).
///
/// `path` is RFC 6901 (already statically validated to be `""` or to start
/// with `/` by the HTTP layer). Resolution failures (intermediate node
/// missing, value mismatch) are reported as `NotYet`, letting transient
/// schema drift surface as 408 timeout rather than a permanent failure.
pub fn eval_app_state_eq(app_state: &AppDefinedState, path: &str, value: &Value) -> WaitTickResult {
    match app_state.pointer(path) {
        Some(v) if &v == value => WaitTickResult::Outcome(WaitTickOutcome::Matched),
        Some(_) | None => WaitTickResult::Outcome(WaitTickOutcome::NotYet),
    }
}

// ------------------------------------------------------------
// GTK-bound entry points (called from the GLib main thread via MainCmd)
// ------------------------------------------------------------

/// GTK-bound entry point for `MainCmd::Tap`.
///
/// Validates synchronously (selector resolution + visibility / sensitivity /
/// kind via `validate_tap`), then **defers the tap action to a GLib idle
/// callback** and replies `Ok(())` from that callback (issue #10). Validation
/// errors are replied synchronously. Deferral is what keeps a tap on a button
/// inside an autohide (modal) `GtkPopover` from stalling the receiver loop:
/// the app's `clicked` → `popdown()` then runs after the current dispatch has
/// unwound, so the grab tears down cleanly and the reply always reaches the
/// HTTP caller. See `input::TapPlan`.
pub(crate) fn dispatch_tap(
    app: &crate::gtk::Application,
    target: &TapTarget,
    reply: tokio::sync::oneshot::Sender<Result<(), TapError>>,
) {
    let plan = match target {
        TapTarget::Selector { selector, text } => {
            let sel = match parse_selector(selector) {
                Ok(s) => s,
                Err(e) => {
                    // The HTTP layer already validates `invalid_selector`, but a
                    // `tap` targeting an unparseable name should still surface
                    // as an error here. We cannot construct the 422 variant, so
                    // propagate SelectorNotFound; the validator catches the case
                    // earlier in the request lifecycle.
                    let _ = reply.send(Err(TapError::SelectorNotFound {
                        selector: format!("{}: {}", selector, e.reason),
                    }));
                    return;
                }
            };
            match text {
                // issue #20: scope selector + text. Find the text-bearing widget
                // inside the scope and retarget to its nearest activatable
                // ancestor (the text is a Label inside e.g. a StackSwitcher tab),
                // mirroring the xy-tap fallback (issue #12).
                Some(t) => match crate::elements::find_by_text_in_scope(app, &sel, t) {
                    Some(widget) => {
                        let target = crate::input::nearest_activatable(&widget).unwrap_or(widget);
                        validate_tap(&target, Some(selector))
                    }
                    None => {
                        let _ = reply.send(Err(TapError::NoWidgetForText {
                            selector: selector.clone(),
                            text: t.clone(),
                        }));
                        return;
                    }
                },
                None => {
                    let tree = GtkTree { app };
                    let widget = match find_first(tree, &sel) {
                        Some(w) => w,
                        None => {
                            let _ = reply.send(Err(TapError::SelectorNotFound {
                                selector: selector.clone(),
                            }));
                            return;
                        }
                    };
                    validate_tap(&widget, Some(selector))
                }
            }
        }
        TapTarget::Xy { xy } => {
            use crate::gtk::prelude::*;
            let window = match app
                .active_window()
                .and_then(|w| w.downcast::<crate::gtk::ApplicationWindow>().ok())
            {
                Some(w) => w,
                None => {
                    let _ = reply.send(Err(TapError::NoActiveWindow));
                    return;
                }
            };
            match resolve_xy(&window, xy.x, xy.y) {
                Ok(widget) => {
                    // issue #12: the hit-test lands on the deepest leaf, which
                    // for a composite / labelled control is a non-activatable
                    // content node (a Button's GtkLabel, a StackSwitcher tab's
                    // inner GtkBox). Retarget to the nearest activatable
                    // ancestor — mirroring real pointer-event bubbling — so xy
                    // taps on "looks like a button" widgets fire. Fall back to
                    // the leaf so `validate_tap` still reports UnsupportedWidget
                    // naming the widget actually under the point.
                    let target = crate::input::nearest_activatable(&widget).unwrap_or(widget);
                    validate_tap(&target, None)
                }
                Err(e) => {
                    let _ = reply.send(Err(e));
                    return;
                }
            }
        }
    };

    match plan {
        Ok(plan) => plan.run_deferred(reply),
        Err(e) => {
            let _ = reply.send(Err(e));
        }
    }
}

/// GTK-bound entry point for `MainCmd::Type` (Step 9, T013).
///
/// Mirrors `dispatch_tap` for the selector path: parse selector, resolve via
/// `GtkTree`, then run the visibility / sensitivity / kind checks inside
/// `type_text`. Selector-only — no xy variant for `type` in the MVP.
pub(crate) fn dispatch_type(
    app: &crate::gtk::Application,
    req: &TypeRequest,
) -> Result<(), TypeError> {
    // The HTTP layer pre-validates the selector and returns 422
    // `invalid_selector` before reaching this dispatch (see
    // `http.rs::post_type`). The `map_err` below is defensive: if that
    // pre-validation is ever removed or bypassed, surface the parse error
    // as `SelectorNotFound` (404) rather than panic. Mirror of
    // `dispatch_tap` (wait.rs:107-114).
    let sel = parse_selector(&req.selector).map_err(|e| TypeError::SelectorNotFound {
        selector: format!("{}: {}", req.selector, e.reason),
    })?;
    let tree = GtkTree { app };
    let widget = find_first(tree, &sel).ok_or_else(|| TypeError::SelectorNotFound {
        selector: req.selector.clone(),
    })?;
    type_text(&widget, &req.text, Some(&req.selector))
}

/// GTK-bound entry point for `MainCmd::Focus` (issue #3).
///
/// Mirror of `dispatch_type`: parse selector, resolve via `GtkTree`, then run
/// the visibility / sensitivity / focusability checks inside `focus_widget`.
/// Selector-only — no xy variant.
pub(crate) fn dispatch_focus(
    app: &crate::gtk::Application,
    req: &FocusRequest,
) -> Result<(), FocusError> {
    // The HTTP layer pre-validates the selector and returns 422
    // `invalid_selector` before reaching this dispatch (see
    // `http.rs::post_focus`). The `map_err` below is defensive, mirroring
    // `dispatch_type`: surface a bypassed parse error as `SelectorNotFound`
    // (404) rather than panic.
    let sel = parse_selector(&req.selector).map_err(|e| FocusError::SelectorNotFound {
        selector: format!("{}: {}", req.selector, e.reason),
    })?;
    let tree = GtkTree { app };
    let widget = find_first(tree, &sel).ok_or_else(|| FocusError::SelectorNotFound {
        selector: req.selector.clone(),
    })?;
    focus_widget(&widget, Some(&req.selector))
}

/// GTK-bound entry point for `MainCmd::Swipe`. Plan T014 §5.4: validates
/// inputs, then either replies with the validation error synchronously or
/// schedules the animation and replies with `Ok(())` from the timer's final
/// frame.
pub(crate) fn dispatch_swipe(
    app: &crate::gtk::Application,
    from: XY,
    to: XY,
    duration_ms: u64,
    reply: tokio::sync::oneshot::Sender<Result<(), SwipeError>>,
) {
    let window = match app
        .active_window()
        .and_then(|w| w.downcast::<crate::gtk::ApplicationWindow>().ok())
    {
        Some(w) => w,
        None => {
            let _ = reply.send(Err(SwipeError::NoActiveWindow));
            return;
        }
    };

    let anim = match crate::input::validate(&window, from, to, duration_ms) {
        Ok(anim) => anim,
        Err(e) => {
            let _ = reply.send(Err(e));
            return;
        }
    };

    anim.run(move || {
        let _ = reply.send(Ok(()));
    });
}

/// GTK-bound entry point for `MainCmd::Pinch` (T015, plan §6.3). Mirror of
/// `dispatch_swipe`: validates inputs synchronously, then either replies with
/// the validation error or schedules the animation and replies with `Ok(())`
/// from the timer's final frame.
pub(crate) fn dispatch_pinch(
    app: &crate::gtk::Application,
    center: XY,
    scale: f32,
    duration_ms: u64,
    reply: tokio::sync::oneshot::Sender<Result<(), PinchError>>,
) {
    let window = match app
        .active_window()
        .and_then(|w| w.downcast::<crate::gtk::ApplicationWindow>().ok())
    {
        Some(w) => w,
        None => {
            let _ = reply.send(Err(PinchError::NoActiveWindow));
            return;
        }
    };

    let anim = match crate::input::validate_pinch(&window, center, scale, duration_ms) {
        Ok(a) => a,
        Err(e) => {
            let _ = reply.send(Err(e));
            return;
        }
    };

    anim.run(move || {
        let _ = reply.send(Ok(()));
    });
}

/// GTK-bound entry point for `MainCmd::Press` (Task 029, T029). Mirror of
/// `dispatch_pinch` for the xy path and `dispatch_focus` for the selector path.
/// Validates inputs synchronously, then either replies with the validation
/// error or schedules the long-press timer and replies with `Ok(())` from the
/// timer's completion frame.
///
/// Exactly one of `selector` / `xy` is set — the HTTP layer (`post_press`)
/// enforces this and pre-validates the selector. The mismatch arms below are
/// defensive (`InvalidTarget`), mirroring the other dispatch helpers.
pub(crate) fn dispatch_press(
    app: &crate::gtk::Application,
    selector: Option<String>,
    xy: Option<XY>,
    hold_ms: u64,
    reply: tokio::sync::oneshot::Sender<Result<(), PressError>>,
) {
    let window = match app
        .active_window()
        .and_then(|w| w.downcast::<crate::gtk::ApplicationWindow>().ok())
    {
        Some(w) => w,
        None => {
            let _ = reply.send(Err(PressError::NoActiveWindow));
            return;
        }
    };

    let anim = match (selector, xy) {
        (Some(selector), None) => {
            // Selector path: resolve via `GtkTree` (→ `SelectorNotFound`),
            // then validate the widget for an attached `GestureLongPress`.
            let sel = match parse_selector(&selector) {
                Ok(s) => s,
                Err(e) => {
                    let _ = reply.send(Err(PressError::SelectorNotFound {
                        selector: format!("{selector}: {}", e.reason),
                    }));
                    return;
                }
            };
            let tree = GtkTree { app };
            let widget = match find_first(tree, &sel) {
                Some(w) => w,
                None => {
                    let _ = reply.send(Err(PressError::SelectorNotFound { selector }));
                    return;
                }
            };
            validate_press_widget(&widget, &selector, hold_ms)
        }
        (None, Some(center)) => validate_press(&window, center, hold_ms),
        _ => {
            // Both or neither target set — should be unreachable past the
            // HTTP pre-validation, but reply defensively rather than panic.
            let _ = reply.send(Err(PressError::InvalidTarget {
                reason: "exactly one of selector / xy required",
            }));
            return;
        }
    };

    let anim = match anim {
        Ok(a) => a,
        Err(e) => {
            let _ = reply.send(Err(e));
            return;
        }
    };

    anim.run(move || {
        let _ = reply.send(Ok(()));
    });
}

/// GTK-bound entry point for `MainCmd::Key` (issue #10 companion). Resolves the
/// active window and delegates to `input::send_key`, which (for `Escape`) pops
/// down the open autohide popover — a grab-safe dismissal that does not require
/// synthesizing a `GdkEvent`. Replies synchronously: `popdown()` does not
/// re-enter the way a child-widget click can, so there is nothing to defer.
pub(crate) fn dispatch_key(app: &crate::gtk::Application, key: &str) -> Result<(), KeyError> {
    use crate::gtk::prelude::*;
    let window = app
        .active_window()
        .ok_or(KeyError::NoActiveWindow)?
        .downcast::<crate::gtk::Window>()
        .map_err(|_| KeyError::NoActiveWindow)?;
    send_key(&window, key)
}

pub(crate) fn eval_condition_in_app(
    app: &crate::gtk::Application,
    condition: &WaitCondition,
) -> WaitTickResult {
    let tree = GtkTree { app };
    eval_condition(tree, condition)
}

/// Evaluate one tick of a `WaitCondition` against any `WidgetTree` impl.
///
/// Pure (no `gtk::init()` required) so this is the function exercised by the
/// mock-tree unit tests in `wait_unit::*`.
pub fn eval_condition<'a, T>(tree: T, condition: &WaitCondition) -> WaitTickResult
where
    T: WidgetTree<'a>,
    T::Node: WidgetLike,
{
    match condition {
        WaitCondition::SelectorVisible { selector } => {
            let parsed = match parse_selector(selector) {
                Ok(s) => s,
                Err(e) => {
                    return WaitTickResult::PermanentFailure(WaitEvalError::InvalidSelector(
                        e.reason.into(),
                    ));
                }
            };
            match find_first(tree, &parsed) {
                None => WaitTickResult::SelectorNotFound,
                Some(node) => {
                    if node.is_visible_and_mapped() {
                        WaitTickResult::Outcome(WaitTickOutcome::Matched)
                    } else {
                        WaitTickResult::Outcome(WaitTickOutcome::NotYet)
                    }
                }
            }
        }
        WaitCondition::StateEq {
            selector,
            property,
            value,
        } => {
            let parsed = match parse_selector(selector) {
                Ok(s) => s,
                Err(e) => {
                    return WaitTickResult::PermanentFailure(WaitEvalError::InvalidSelector(
                        e.reason.into(),
                    ));
                }
            };
            match find_first(tree, &parsed) {
                None => WaitTickResult::SelectorNotFound,
                Some(node) => match node.read_property_as_json(property) {
                    Ok(v) => {
                        if &v == value {
                            WaitTickResult::Outcome(WaitTickOutcome::Matched)
                        } else {
                            WaitTickResult::Outcome(WaitTickOutcome::NotYet)
                        }
                    }
                    Err(PropReadError::Unsupported(t)) => {
                        WaitTickResult::PermanentFailure(WaitEvalError::UnsupportedPropertyType(t))
                    }
                    Err(PropReadError::Missing) => WaitTickResult::Outcome(WaitTickOutcome::NotYet),
                },
            }
        }
        // App-defined state has no GTK widget bound, so it must not reach the
        // tree-based evaluator. `poll_until` (and any future poll driver) is
        // expected to short-circuit `AppStateEq` via `eval_app_state_eq`. If
        // the tree path is ever hit (e.g. someone routes `MainCmd::EvalWait`
        // to this for an `AppStateEq` payload), surface a permanent error so
        // the bug is visible rather than silently looping.
        WaitCondition::AppStateEq { .. } => WaitTickResult::PermanentFailure(
            WaitEvalError::Internal("AppStateEq routed through tree evaluator".into()),
        ),
    }
}

/// Errors returned by `WidgetLike::read_property_as_json`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PropReadError {
    Unsupported(String),
    Missing,
}

/// Convert a `PropReadError` into the wire-level sentinel object shared by
/// `/test/elements?props=` (polling) and `/test/events` (kind=property
/// stream). Centralising this here keeps the JSON shape consistent across
/// endpoints and lets `notify.rs` reuse the same sentinel without copying
/// the match arms from `elements.rs`.
pub(crate) fn sentinel_for(err: PropReadError) -> Value {
    match err {
        PropReadError::Missing => serde_json::json!({ "$missing": true }),
        PropReadError::Unsupported(type_name) => {
            serde_json::json!({ "$unsupported": type_name })
        }
    }
}

/// Behaviour required from a tree node for `eval_condition` to operate on it.
///
/// GTK `Widget` implements this for production; mock fixtures in the unit
/// tests provide their own implementation.
pub trait WidgetLike {
    fn is_visible_and_mapped(&self) -> bool;
    fn read_property_as_json(&self, property: &str) -> Result<Value, PropReadError>;
}

impl WidgetLike for crate::gtk::Widget {
    fn is_visible_and_mapped(&self) -> bool {
        self.is_visible() && self.is_mapped()
    }
    fn read_property_as_json(&self, property: &str) -> Result<Value, PropReadError> {
        // GObject property lookup. The pspec discovery makes this safe: if the
        // widget exposes no such property we return Missing (tick failure),
        // and if its type is outside our supported set we return Unsupported
        // (permanent 422). Plan §Q6 MVP types = String, bool, i32, f64;
        // issue #17 extends this with GEnum (nick string) and GFlags
        // (array of nick strings) so enum-typed properties like
        // `wrap-mode` / `vscrollbar-policy` stop surfacing as sentinels.
        let pspec = match self.find_property(property) {
            Some(p) => p,
            None => return Err(PropReadError::Missing),
        };
        let v = self.property_value(property);
        let type_name = pspec.value_type().name().to_string();
        if let Ok(s) = v.get::<String>() {
            return Ok(Value::String(s));
        }
        if let Ok(b) = v.get::<bool>() {
            return Ok(Value::Bool(b));
        }
        if let Ok(i) = v.get::<i32>() {
            return Ok(Value::from(i));
        }
        if let Ok(f) = v.get::<f64>() {
            return serde_json::Number::from_f64(f)
                .map(Value::Number)
                .ok_or(PropReadError::Unsupported(type_name));
        }
        if let Some((_class, ev)) = crate::gtk::glib::EnumValue::from_value(&v) {
            return Ok(Value::String(ev.nick().to_string()));
        }
        if let Some((_class, fvs)) = crate::gtk::glib::FlagsValue::from_value(&v) {
            return Ok(Value::Array(
                fvs.iter()
                    .map(|f| Value::String(f.nick().to_string()))
                    .collect(),
            ));
        }
        Err(PropReadError::Unsupported(type_name))
    }
}

/// GTK-bound entry point for `MainCmd::SetValue`. Mirror of `dispatch_tap`:
/// resolves the target (selector or xy), applies the value synchronously, and
/// returns the outcome (the caller in `main_thread` forwards it on `reply`).
///
/// Exactly one of `selector` / `xy` is set — the HTTP layer (`post_set_value`)
/// enforces this and pre-validates the selector / value. The mismatch arms
/// below are defensive (`InvalidTarget`), mirroring the other dispatch helpers.
pub(crate) fn dispatch_set_value(
    app: &crate::gtk::Application,
    selector: Option<String>,
    xy: Option<XY>,
    value: Option<f64>,
) -> Result<(), SetValueError> {
    match (selector, xy) {
        (Some(selector), None) => {
            // Selector mode requires an explicit value (no coordinate to
            // derive one from). HTTP pre-validates this; re-check defensively.
            let v = value.ok_or(SetValueError::InvalidTarget {
                reason: "value is required when targeting by selector",
            })?;
            let sel = parse_selector(&selector).map_err(|e| SetValueError::SelectorNotFound {
                selector: format!("{}: {}", selector, e.reason),
            })?;
            let tree = GtkTree { app };
            let widget = find_first(tree, &sel).ok_or_else(|| SetValueError::SelectorNotFound {
                selector: selector.clone(),
            })?;
            set_value_widget(&widget, &selector, v).map(|_| ())
        }
        (None, Some(xy)) => {
            let window = app
                .active_window()
                .ok_or(SetValueError::NoActiveWindow)?
                .downcast::<crate::gtk::ApplicationWindow>()
                .map_err(|_| SetValueError::NoActiveWindow)?;
            set_value_at(&window, xy, value).map(|_| ())
        }
        _ => Err(SetValueError::InvalidTarget {
            reason: "exactly one of selector / xy required",
        }),
    }
}

/// GTK-bound entry point for `MainCmd::TouchDrag` (issue #13). Mirror of
/// `dispatch_press`: resolves the target (selector or xy), validates, then
/// either replies with the validation error or schedules the held-drag sequence
/// and replies with `Ok(())` from its completion callback.
///
/// Exactly one of `selector` / `xy` is set — the HTTP layer (`post_touch_drag`)
/// enforces this and pre-validates the selector. The mismatch arm is defensive
/// (`InvalidTarget`), mirroring the other dispatch helpers.
#[allow(clippy::too_many_arguments)] // mirrors the MainCmd::TouchDrag payload fields 1:1.
pub(crate) fn dispatch_touch_drag(
    app: &crate::gtk::Application,
    selector: Option<String>,
    xy: Option<XY>,
    hold_ms: u64,
    waypoints: Vec<Waypoint>,
    release: bool,
    reply: tokio::sync::oneshot::Sender<Result<(), TouchDragError>>,
) {
    let window = match app
        .active_window()
        .and_then(|w| w.downcast::<crate::gtk::ApplicationWindow>().ok())
    {
        Some(w) => w,
        None => {
            let _ = reply.send(Err(TouchDragError::NoActiveWindow));
            return;
        }
    };

    // Waypoints are cumulative (from-start) offsets — pass them straight through
    // to `GestureDrag`'s offset-based `drag-update`.
    let offsets: Vec<(f64, f64)> = waypoints.iter().map(|w| (w.dx, w.dy)).collect();

    let anim = match (selector, xy) {
        (Some(selector), None) => {
            let sel = match parse_selector(&selector) {
                Ok(s) => s,
                Err(e) => {
                    let _ = reply.send(Err(TouchDragError::SelectorNotFound {
                        selector: format!("{selector}: {}", e.reason),
                    }));
                    return;
                }
            };
            let tree = GtkTree { app };
            let widget = match find_first(tree, &sel) {
                Some(w) => w,
                None => {
                    let _ = reply.send(Err(TouchDragError::SelectorNotFound { selector }));
                    return;
                }
            };
            validate_touch_drag_widget(&widget, &selector, hold_ms, offsets, release)
        }
        (None, Some(center)) => validate_touch_drag(&window, center, hold_ms, offsets, release),
        _ => {
            let _ = reply.send(Err(TouchDragError::InvalidTarget {
                reason: "exactly one of selector / xy required",
            }));
            return;
        }
    };

    let anim = match anim {
        Ok(a) => a,
        Err(e) => {
            let _ = reply.send(Err(e));
            return;
        }
    };

    anim.run(move || {
        let _ = reply.send(Ok(()));
    });
}
