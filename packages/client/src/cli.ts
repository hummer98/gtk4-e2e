#!/usr/bin/env bun

// Minimal CLI for `gtk4-e2e`. Exit code conventions (plan §Q5):
//   0  success
//   1  unexpected error
//   2  invalid argv (unknown subcommand / missing arg / unparsable flag)
//   3  NotImplementedError
//   4  DiscoveryError
//   5  HttpError
//   6  RecorderError (Step 8)
//   7  VisualDiffError (Step 19; baseline_missing or decode_failed)
//   8  WaitTimeoutError (wait: condition not met before the deadline / HTTP 408)
//   9  EventStreamError (events: initial open failed or reconnect budget spent)
//
// The argv parser is hand-rolled to avoid a dependency.

import { dirname, resolve } from "node:path";

import { E2EClient } from "./client.ts";
import { discover } from "./discover.ts";
import {
  DiscoveryError,
  E2EError,
  EventStreamError,
  HttpError,
  NotImplementedError,
  RecorderError,
  VisualDiffError,
  WaitTimeoutError,
} from "./errors.ts";
import { Recorder } from "./recorder.ts";
import type { EventKind, WaitCondition } from "./types.gen.ts";

const USAGE = `gtk4-e2e <subcommand> [args] [flags]

Subcommands:
  info                              GET /test/info → JSON to stdout
  tap <selector|x,y> [--text <s>]   POST /test/tap (--text: tap the labelled
                                    descendant in the selector's scope, #20)
  type <selector> <text>            POST /test/type
  focus <selector>                  POST /test/focus (grab_focus → :focus CSS)
  swipe <x1,y1> <x2,y2>             POST /test/swipe (default duration 300ms)
  pinch <x,y> <scale>               POST /test/pinch (default duration 300ms)
  press <selector|x,y> <hold_ms>    POST /test/press (GestureLongPress)
  touch-drag <selector|x,y> <hold_ms> [--waypoints '<json>'] [--no-release]
                                    POST /test/touch-drag (held GtkGestureDrag:
                                    press-hold → drag waypoints → release)
  key <Escape>                      POST /test/key — dismiss the open modal popover
  screenshot <out.png>                                 GET /test/screenshot → save to file
  screenshot <name> --baseline <path>                  diff against baseline (exit 1 on mismatch)
                  [--threshold <0.0-1.0>] [--update-baseline]
                  [--selector <s>] [--window <idx>]    target a non-active window / popover
  elements [--selector <s>] [--max-depth <n>] [--props <names>]
                                    GET /test/elements → JSON tree to stdout
  wait visible <selector>           POST /test/wait — long-poll until visible
  wait state-eq <selector> <prop> <value>   long-poll until widget prop == value
  wait app-state-eq <path> <value>          long-poll until app state == value
                  [--timeout <ms>]  wait deadline (default 5000); 408 → exit 8
  events [--kinds <k1,k2>] [--count <n>] [--timeout <ms>]
                                    WS /test/events → one JSON envelope per line
  record start --output <path>      start ffmpeg recording (X11 only in MVP)
  record stop                       stop the running recorder
  record status                     print recorder status as JSON

Flags (apply to all subcommands):
  --port <p>      filter discover() to a specific port
  --pid <pid>     filter discover() to a specific pid
  --app <name>    filter discover() to a specific app_name
  --token <t>     Authorization: Bearer <t> (env GTK4_E2E_TOKEN also honored)
  --output <path> recorder output file (record start)
  --display <:N>  X11 display for record start (default: $DISPLAY)
  --fps <n>       recorder framerate (default: 30)
  --duration <ms> swipe gesture duration in ms (default: 300)
  --selector <s>  selector for elements / screenshot (e.g. #input1 or .primary)
  --text <s>      tap: match a labelled descendant within the selector scope
  --max-depth <n> cap subtree depth for elements (0 = root only)
  --window <idx>  screenshot: capture toplevel window by index (app.windows())
  --props <names> comma-separated GObject property names to read per matched
                  widget (elements). Pass '*' to dump every readable property
                  on each match. Failure sentinels surface inline:
                    { "$missing": true } | { "$unsupported": "GTypeName" }
  --timeout <ms>  wait deadline (default 5000) / events duration cap
  --count <n>     events: stop after n envelopes (default: stream until killed)
  --kinds <names> events: comma-separated EventKind filter (state_change,log_line)
  --verbose       inherit recorder stderr (record start)
  --help, -h      show this message
`;

interface ParsedArgs {
  subcommand: string | null;
  positional: string[];
  flags: {
    port?: number;
    pid?: number;
    app?: string;
    token?: string;
    output?: string;
    display?: string;
    fps?: number;
    duration?: number;
    selector?: string;
    maxDepth?: number;
    window?: number;
    props?: string[];
    timeout?: number;
    count?: number;
    kinds?: EventKind[];
    baseline?: string;
    updateBaseline: boolean;
    threshold?: number;
    waypoints?: string;
    noRelease: boolean;
    text?: string;
    verbose: boolean;
    help: boolean;
  };
}

function parseArgs(argv: string[]): ParsedArgs {
  const result: ParsedArgs = {
    subcommand: null,
    positional: [],
    flags: { help: false, verbose: false, updateBaseline: false, noRelease: false },
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      result.flags.help = true;
      continue;
    }
    if (a === "--verbose") {
      result.flags.verbose = true;
      continue;
    }
    if (a === "--port") {
      const v = argv[++i];
      if (v === undefined) throw new ArgvError("--port requires a value");
      const n = Number.parseInt(v, 10);
      if (!Number.isFinite(n) || n <= 0)
        throw new ArgvError(`--port: not a positive integer: ${v}`);
      result.flags.port = n;
      continue;
    }
    if (a === "--pid") {
      const v = argv[++i];
      if (v === undefined) throw new ArgvError("--pid requires a value");
      const n = Number.parseInt(v, 10);
      if (!Number.isFinite(n) || n <= 0) throw new ArgvError(`--pid: not a positive integer: ${v}`);
      result.flags.pid = n;
      continue;
    }
    if (a === "--app") {
      const v = argv[++i];
      if (v === undefined) throw new ArgvError("--app requires a value");
      result.flags.app = v;
      continue;
    }
    if (a === "--token") {
      const v = argv[++i];
      if (v === undefined) throw new ArgvError("--token requires a value");
      result.flags.token = v;
      continue;
    }
    if (a === "--output") {
      const v = argv[++i];
      if (v === undefined) throw new ArgvError("--output requires a value");
      result.flags.output = v;
      continue;
    }
    if (a === "--display") {
      const v = argv[++i];
      if (v === undefined) throw new ArgvError("--display requires a value");
      result.flags.display = v;
      continue;
    }
    if (a === "--fps") {
      const v = argv[++i];
      if (v === undefined) throw new ArgvError("--fps requires a value");
      const n = Number.parseInt(v, 10);
      if (!Number.isFinite(n) || n <= 0) throw new ArgvError(`--fps: not a positive integer: ${v}`);
      result.flags.fps = n;
      continue;
    }
    if (a === "--duration") {
      const v = argv[++i];
      if (v === undefined) throw new ArgvError("--duration requires a value");
      const n = Number.parseInt(v, 10);
      if (!Number.isFinite(n) || n <= 0)
        throw new ArgvError(`--duration: not a positive integer: ${v}`);
      result.flags.duration = n;
      continue;
    }
    if (a === "--waypoints") {
      const v = argv[++i];
      if (v === undefined) throw new ArgvError("--waypoints requires a JSON value");
      result.flags.waypoints = v;
      continue;
    }
    if (a === "--no-release") {
      result.flags.noRelease = true;
      continue;
    }
    if (a === "--selector") {
      const v = argv[++i];
      if (v === undefined) throw new ArgvError("--selector requires a value");
      result.flags.selector = v;
      continue;
    }
    if (a === "--text") {
      const v = argv[++i];
      if (v === undefined) throw new ArgvError("--text requires a value");
      result.flags.text = v;
      continue;
    }
    if (a === "--max-depth") {
      const v = argv[++i];
      if (v === undefined) throw new ArgvError("--max-depth requires a value");
      const n = Number.parseInt(v, 10);
      if (!Number.isFinite(n) || n < 0)
        throw new ArgvError(`--max-depth: not a non-negative integer: ${v}`);
      result.flags.maxDepth = n;
      continue;
    }
    if (a === "--window") {
      const v = argv[++i];
      if (v === undefined) throw new ArgvError("--window requires a value");
      const n = Number.parseInt(v, 10);
      if (!Number.isFinite(n) || n < 0)
        throw new ArgvError(`--window: not a non-negative integer: ${v}`);
      result.flags.window = n;
      continue;
    }
    if (a === "--props") {
      const v = argv[++i];
      if (v === undefined) throw new ArgvError("--props requires a value");
      // Comma-separated; mirrors the GET /test/elements?props= wire format.
      // Empty segments (`--props ''`, `--props 'a,,b'`, trailing comma) are
      // silently dropped so the user can compose without sentinel filtering.
      const names = v
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      if (names.length === 0) {
        throw new ArgvError("--props requires at least one name (got empty list)");
      }
      result.flags.props = names;
      continue;
    }
    if (a === "--timeout") {
      const v = argv[++i];
      if (v === undefined) throw new ArgvError("--timeout requires a value");
      const n = Number.parseInt(v, 10);
      if (!Number.isFinite(n) || n <= 0)
        throw new ArgvError(`--timeout: not a positive integer: ${v}`);
      result.flags.timeout = n;
      continue;
    }
    if (a === "--count") {
      const v = argv[++i];
      if (v === undefined) throw new ArgvError("--count requires a value");
      const n = Number.parseInt(v, 10);
      if (!Number.isFinite(n) || n <= 0)
        throw new ArgvError(`--count: not a positive integer: ${v}`);
      result.flags.count = n;
      continue;
    }
    if (a === "--kinds") {
      const v = argv[++i];
      if (v === undefined) throw new ArgvError("--kinds requires a value");
      // Comma-separated EventKind filter; mirrors the WS ?kinds= wire format.
      // Empty segments are dropped (same forgiving split as --props).
      const names = v
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      if (names.length === 0) {
        throw new ArgvError("--kinds requires at least one name (got empty list)");
      }
      result.flags.kinds = names as EventKind[];
      continue;
    }
    if (a === "--baseline") {
      const v = argv[++i];
      if (v === undefined) throw new ArgvError("--baseline requires a value");
      result.flags.baseline = v;
      continue;
    }
    if (a === "--update-baseline") {
      result.flags.updateBaseline = true;
      continue;
    }
    if (a === "--threshold") {
      const v = argv[++i];
      if (v === undefined) throw new ArgvError("--threshold requires a value");
      const n = Number.parseFloat(v);
      if (!Number.isFinite(n) || n < 0 || n > 1)
        throw new ArgvError(`--threshold: not in [0.0, 1.0]: ${v}`);
      result.flags.threshold = n;
      continue;
    }
    if (a.startsWith("--")) {
      throw new ArgvError(`unknown flag: ${a}`);
    }
    if (result.subcommand === null) {
      result.subcommand = a;
    } else {
      result.positional.push(a);
    }
  }

  // Cross-flag validation (centralized here to keep `runScreenshot` from
  // re-checking; see plan §2.1.5). `--update-baseline` only makes sense in
  // diff mode, which requires `--baseline`. Guarded by subcommand so other
  // subcommands ignore the flag like they ignore other unrelated flags.
  if (
    result.subcommand === "screenshot" &&
    result.flags.updateBaseline === true &&
    result.flags.baseline === undefined
  ) {
    throw new ArgvError("--update-baseline requires --baseline <path>");
  }

  return result;
}

class ArgvError extends Error {}

async function buildClient(parsed: ParsedArgs): Promise<E2EClient> {
  if (parsed.flags.port !== undefined) {
    return new E2EClient({
      baseUrl: `http://127.0.0.1:${parsed.flags.port}`,
      token: parsed.flags.token,
    });
  }
  // Fall back to discover().
  const matches = await discover({
    pid: parsed.flags.pid,
    appName: parsed.flags.app,
  });
  if (matches.length === 0) {
    throw new DiscoveryError("no gtk4-e2e instance found via local registry; try --port");
  }
  const sorted = [...matches].sort((a, b) =>
    a.started_at < b.started_at ? 1 : a.started_at > b.started_at ? -1 : 0,
  );
  const newest = sorted[0];
  return new E2EClient({
    baseUrl: `http://127.0.0.1:${newest.port}`,
    token: parsed.flags.token,
  });
}

function parseTapTarget(arg: string): string | { x: number; y: number } {
  if (/^\d+,\d+$/.test(arg)) {
    const [x, y] = arg.split(",").map((s) => Number.parseInt(s, 10));
    return { x, y };
  }
  return arg;
}

async function runInfo(parsed: ParsedArgs): Promise<void> {
  const client = await buildClient(parsed);
  const info = await client.getInfo();
  process.stdout.write(`${JSON.stringify(info, null, 2)}\n`);
}

async function runTap(parsed: ParsedArgs): Promise<void> {
  if (parsed.positional.length === 0) {
    throw new ArgvError("tap requires a target (<selector> or <x,y>)");
  }
  const target = parseTapTarget(parsed.positional[0]);
  // issue #20: `--text` turns the selector into a scope and taps the descendant
  // whose label text matches — for unnamed labelled widgets (StackSwitcher tabs).
  if (parsed.flags.text !== undefined) {
    if (typeof target !== "string") {
      throw new ArgvError("--text requires a selector target, not coordinates");
    }
    const client = await buildClient(parsed);
    await client.tap({ selector: target, text: parsed.flags.text });
    return;
  }
  const client = await buildClient(parsed);
  await client.tap(target);
}

async function runType(parsed: ParsedArgs): Promise<void> {
  if (parsed.positional.length < 2) {
    throw new ArgvError("type requires <selector> <text>");
  }
  const [selector, text] = parsed.positional;
  const client = await buildClient(parsed);
  await client.type(selector, text);
}

async function runFocus(parsed: ParsedArgs): Promise<void> {
  if (parsed.positional.length < 1) {
    throw new ArgvError("focus requires <selector>");
  }
  const [selector] = parsed.positional;
  const client = await buildClient(parsed);
  await client.focus(selector);
}

function parseSwipeXY(arg: string): { x: number; y: number } {
  if (!/^\d+,\d+$/.test(arg)) {
    throw new ArgvError(`swipe: expected non-negative "x,y", got: ${arg}`);
  }
  const [x, y] = arg.split(",").map((s) => Number.parseInt(s, 10));
  return { x, y };
}

async function runSwipe(parsed: ParsedArgs): Promise<void> {
  if (parsed.positional.length < 2) {
    throw new ArgvError("swipe requires <x1,y1> <x2,y2>");
  }
  const from = parseSwipeXY(parsed.positional[0]);
  const to = parseSwipeXY(parsed.positional[1]);
  const durationMs = parsed.flags.duration ?? 300;
  const client = await buildClient(parsed);
  await client.swipe(from, to, durationMs);
}

function parsePinchScale(arg: string): number {
  const n = Number.parseFloat(arg);
  if (!Number.isFinite(n) || n <= 0) {
    throw new ArgvError(`pinch: expected positive scale, got: ${arg}`);
  }
  return n;
}

async function runPinch(parsed: ParsedArgs): Promise<void> {
  if (parsed.positional.length < 2) {
    throw new ArgvError("pinch requires <x,y> <scale>");
  }
  const center = parseSwipeXY(parsed.positional[0]);
  const scale = parsePinchScale(parsed.positional[1]);
  const durationMs = parsed.flags.duration ?? 300;
  const client = await buildClient(parsed);
  await client.pinch(center, scale, durationMs);
}

function parseHoldMs(arg: string): number {
  if (!/^\d+$/.test(arg)) {
    throw new ArgvError(`press: expected non-negative integer hold_ms, got: ${arg}`);
  }
  return Number.parseInt(arg, 10);
}

async function runPress(parsed: ParsedArgs): Promise<void> {
  if (parsed.positional.length < 2) {
    throw new ArgvError("press requires <selector|x,y> <hold_ms>");
  }
  const target = parseTapTarget(parsed.positional[0]);
  const holdMs = parseHoldMs(parsed.positional[1]);
  const client = await buildClient(parsed);
  const opts =
    typeof target === "string"
      ? { selector: target, hold_ms: holdMs }
      : { xy: target, hold_ms: holdMs };
  await client.press(opts);
}

async function runKey(parsed: ParsedArgs): Promise<void> {
  if (parsed.positional.length < 1) {
    throw new ArgvError("key requires <key> (MVP: Escape)");
  }
  const client = await buildClient(parsed);
  await client.key(parsed.positional[0]);
}

function parseWaypoints(arg: string | undefined): Array<{ dx: number; dy: number }> {
  if (arg === undefined) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(arg);
  } catch {
    throw new ArgvError(`touch-drag: --waypoints must be JSON, got: ${arg}`);
  }
  if (!Array.isArray(parsed)) {
    throw new ArgvError("touch-drag: --waypoints must be a JSON array of {dx,dy}");
  }
  return parsed.map((w, idx) => {
    const obj = w as Record<string, unknown>;
    const dx = obj?.dx;
    const dy = obj?.dy;
    if (typeof dx !== "number" || typeof dy !== "number") {
      throw new ArgvError(`touch-drag: waypoint[${idx}] must be {dx:number, dy:number}`);
    }
    return { dx, dy };
  });
}
async function runTouchDrag(parsed: ParsedArgs): Promise<void> {
  if (parsed.positional.length < 2) {
    throw new ArgvError("touch-drag requires <selector|x,y> <hold_ms>");
  }
  const target = parseTapTarget(parsed.positional[0]);
  const holdMs = parseHoldMs(parsed.positional[1]);
  const waypoints = parseWaypoints(parsed.flags.waypoints);
  const release = !parsed.flags.noRelease;
  const client = await buildClient(parsed);
  const base = { holdMs, waypoints, release };
  await client.touchDrag(
    typeof target === "string" ? { selector: target, ...base } : { xy: target, ...base },
  );
}

async function runElements(parsed: ParsedArgs): Promise<void> {
  const client = await buildClient(parsed);
  const resp = await client.elements({
    selector: parsed.flags.selector,
    maxDepth: parsed.flags.maxDepth,
    props: parsed.flags.props,
  });
  process.stdout.write(`${JSON.stringify(resp, null, 2)}\n`);
}

// `value` positionals are JSON when parseable (so `true` / `42` / `"x"` /
// `{"a":1}` round-trip to their real types) and fall back to the raw string
// otherwise (so `hello` doesn't need shell-escaped quotes). `WaitCondition`
// values are `unknown`, so either shape is wire-valid.
function parseJsonOrString(arg: string): unknown {
  try {
    return JSON.parse(arg);
  } catch {
    return arg;
  }
}

function buildWaitCondition(parsed: ParsedArgs): WaitCondition {
  const action = parsed.positional[0];
  switch (action) {
    case "visible": {
      const selector = parsed.positional[1];
      if (selector === undefined) throw new ArgvError("wait visible requires <selector>");
      return { kind: "selector_visible", selector };
    }
    case "state-eq": {
      const [, selector, property, value] = parsed.positional;
      if (selector === undefined || property === undefined || value === undefined) {
        throw new ArgvError("wait state-eq requires <selector> <property> <value>");
      }
      return { kind: "state_eq", selector, property, value: parseJsonOrString(value) };
    }
    case "app-state-eq": {
      const [, path, value] = parsed.positional;
      if (path === undefined || value === undefined) {
        throw new ArgvError("wait app-state-eq requires <path> <value>");
      }
      return { kind: "app_state_eq", path, value: parseJsonOrString(value) };
    }
    case undefined:
      throw new ArgvError("wait requires a condition: visible | state-eq | app-state-eq");
    default:
      throw new ArgvError(
        `unknown wait condition: ${action} (expected visible | state-eq | app-state-eq)`,
      );
  }
}

async function runWait(parsed: ParsedArgs): Promise<void> {
  const condition = buildWaitCondition(parsed);
  const client = await buildClient(parsed);
  const result = await client.wait(condition, { timeoutMs: parsed.flags.timeout });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

async function runEvents(parsed: ParsedArgs): Promise<void> {
  const client = await buildClient(parsed);
  // `--timeout` caps the stream by aborting the underlying socket; the SDK
  // treats an aborted signal as a clean end-of-iteration (not an error), so
  // we exit 0 with whatever arrived. SIGINT/SIGTERM map to the same abort.
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (parsed.flags.timeout !== undefined) {
    timer = setTimeout(() => controller.abort(), parsed.flags.timeout);
  }
  const onSignal = () => controller.abort();
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  const limit = parsed.flags.count;
  let seen = 0;
  try {
    const stream = await client.events({ kinds: parsed.flags.kinds, signal: controller.signal });
    for await (const env of stream) {
      // NDJSON: one compact envelope per line so downstream `jq -c` / `read`
      // loops can consume the stream incrementally.
      process.stdout.write(`${JSON.stringify(env)}\n`);
      seen += 1;
      if (limit !== undefined && seen >= limit) break;
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    controller.abort();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

async function runScreenshot(parsed: ParsedArgs): Promise<number> {
  if (parsed.positional.length === 0) {
    throw new ArgvError("screenshot requires <out.png> or <name> --baseline <path>");
  }
  const positional = parsed.positional[0];
  const client = await buildClient(parsed);

  // issue #7: `--selector` / `--window` target a non-active window or popover.
  const target = { selector: parsed.flags.selector, window: parsed.flags.window };

  // Save mode: backward-compatible (positional is treated as the output path).
  const baseline = parsed.flags.baseline;
  if (baseline === undefined) {
    const path = await client.screenshot(positional, target);
    process.stdout.write(`${path}\n`);
    return 0;
  }

  // Diff mode: positional is the SDK `name`; `--baseline <path>` supplies
  // only the directory (its basename / suffix is intentionally ignored — see
  // plan §Q1 sub-decision).
  //
  // CLI semantics (T020-C): baseline 不在は **常に** VisualDiffError として
  // 扱い exit 7。意図的に baseline を作成 / 更新するのは `--update-baseline`
  // 経由のみ (`opts.updateBaseline=true` は failOnMissing より優先される)。
  // T020-B の SDK auto-save 挙動 (CI 未検出時の暗黙作成) は CLI からは封じる。
  const baselineDir = dirname(resolve(process.cwd(), baseline));
  const result = await client.expectScreenshot(positional, {
    baselineDir,
    threshold: parsed.flags.threshold,
    updateBaseline: parsed.flags.updateBaseline,
    failOnMissing: true,
    selector: target.selector,
    window: target.window,
  });
  process.stdout.write(`${JSON.stringify({ name: positional, ...result }, null, 2)}\n`);
  return result.match ? 0 : 1;
}

function buildRecorderFromEnv(parsed: ParsedArgs, output: string): Recorder {
  // GTK4_E2E_RECORDER_BIN lets tests stand in `sleep` for ffmpeg without
  // touching X11 or installing ffmpeg. In production the env is unset and
  // the default ("ffmpeg") is used.
  const ffmpegBin = process.env.GTK4_E2E_RECORDER_BIN;
  // GTK4_E2E_RECORDER_FAKE_ARGS short-circuits ffmpeg-style args (which
  // sleep wouldn't accept). When the test env asks for a fake spawn, build
  // an args list the fake bin can actually run.
  const fakeArgs = process.env.GTK4_E2E_RECORDER_FAKE_ARGS === "1";
  const spawnFn = fakeArgs
    ? (_cmd: string[]) =>
        Bun.spawn([ffmpegBin ?? "sleep", "60"], {
          stdout: "ignore",
          stderr: "ignore",
        })
    : undefined;
  return new Recorder({
    output,
    display: parsed.flags.display,
    fps: parsed.flags.fps,
    ffmpegBin,
    spawn: spawnFn,
    verbose: parsed.flags.verbose,
  });
}

async function runRecord(parsed: ParsedArgs): Promise<number> {
  const action = parsed.positional[0];
  if (action === undefined) {
    throw new ArgvError("record requires a sub-action: start | stop | status");
  }
  switch (action) {
    case "start": {
      const out = parsed.flags.output;
      if (out === undefined) throw new ArgvError("record start requires --output <path>");
      const r = buildRecorderFromEnv(parsed, out);
      await r.start();
      return 0;
    }
    case "stop": {
      // The output isn't needed at stop time — Recorder reads the PID file.
      // Pass a placeholder.
      const r = buildRecorderFromEnv(parsed, parsed.flags.output ?? "");
      await r.stop();
      return 0;
    }
    case "status": {
      const r = buildRecorderFromEnv(parsed, parsed.flags.output ?? "");
      const s = r.status();
      process.stdout.write(`${JSON.stringify(s, null, 2)}\n`);
      return 0;
    }
    default:
      throw new ArgvError(`unknown record sub-action: ${action} (expected start | stop | status)`);
  }
}

async function main(argv: string[]): Promise<number> {
  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    if (err instanceof ArgvError) {
      process.stderr.write(`${err.message}\n\n${USAGE}`);
      return 2;
    }
    throw err;
  }

  if (parsed.flags.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  if (parsed.subcommand === null) {
    process.stderr.write(`missing subcommand\n\n${USAGE}`);
    return 2;
  }

  try {
    switch (parsed.subcommand) {
      case "info":
        await runInfo(parsed);
        return 0;
      case "tap":
        await runTap(parsed);
        return 0;
      case "type":
        await runType(parsed);
        return 0;
      case "focus":
        await runFocus(parsed);
        return 0;
      case "swipe":
        await runSwipe(parsed);
        return 0;
      case "pinch":
        await runPinch(parsed);
        return 0;
      case "press":
        await runPress(parsed);
        return 0;
      case "touch-drag":
        await runTouchDrag(parsed);
        return 0;
      case "key":
        await runKey(parsed);
        return 0;
      case "screenshot":
        return await runScreenshot(parsed);
      case "elements":
        await runElements(parsed);
        return 0;
      case "wait":
        await runWait(parsed);
        return 0;
      case "events":
        await runEvents(parsed);
        return 0;
      case "record":
        return await runRecord(parsed);
      default:
        process.stderr.write(`unknown subcommand: ${parsed.subcommand}\n\n${USAGE}`);
        return 2;
    }
  } catch (err) {
    if (err instanceof ArgvError) {
      process.stderr.write(`${err.message}\n\n${USAGE}`);
      return 2;
    }
    if (err instanceof NotImplementedError) {
      process.stderr.write(`${err.message}\n`);
      return 3;
    }
    if (err instanceof DiscoveryError) {
      process.stderr.write(`${err.message}\n`);
      return 4;
    }
    if (err instanceof HttpError) {
      process.stderr.write(`${err.message}\n`);
      return 5;
    }
    if (err instanceof RecorderError) {
      process.stderr.write(`${err.message}\n`);
      return 6;
    }
    if (err instanceof VisualDiffError) {
      process.stderr.write(`${err.message}\n`);
      return 7;
    }
    if (err instanceof WaitTimeoutError) {
      process.stderr.write(`${err.message}\n`);
      return 8;
    }
    if (err instanceof EventStreamError) {
      process.stderr.write(`${err.message}\n`);
      return 9;
    }
    if (err instanceof E2EError) {
      process.stderr.write(`${err.message}\n`);
      return 1;
    }
    process.stderr.write(`unexpected error: ${String(err)}\n`);
    return 1;
  }
}

if (import.meta.main) {
  const code = await main(process.argv.slice(2));
  process.exit(code);
}
