# gtk4-e2e

E2E test framework for **GTK4 + Rust** applications, providing Playwright-equivalent capabilities for Native GUI apps where browser-based test tools are unsuitable (GPU-accelerated camera pipelines, AI inference, kiosk-mode rendering, etc.).

## Architecture (high level)

Three packages, two languages:

| Package | Language | Role |
|---|---|---|
| `packages/server` | Rust crate | HTTP / WebSocket server, embedded **in-process** in the GTK4 app via Cargo feature flag (debug builds only) |
| `packages/client` | Bun / TypeScript | SDK + CLI + recorder + Claude Code plugin, runs as an external test client |
| `packages/demo` | Rust binary | Minimal GTK4 app embedding the server, used for development and CI regression testing without depending on any specific consumer |

Rust → JSON Schema → TypeScript codegen pipeline keeps protocol types in sync (Rust is the SSOT, TS types are auto-generated, `.gen.ts` files are gitignored).

## Why a separate repo

Originally proposed inside the Brainship project (private), this framework was extracted as an independent OSS effort because:

- Largely independent from any single consumer (designed against the demo, integrated into consumers later)
- Reusable for any GTK4+Rust application
- Independent CI / Issue board / release cadence

## Status

**Round 4 quick-win cleanup complete** (Step 0–21 + ADR-0002 promoted to Accepted, ADR governance documented). Per-round status reports live under [`docs/reports/`](docs/reports/) — see [`docs/reports/README.md`](docs/reports/README.md) for the index, [`docs/seed.md`](docs/seed.md) for the initial Claude Code scaffolding instructions, and [`docs/adr/`](docs/adr/) for architectural decisions.

## Capabilities

Each capability is advertised in `GET /test/info` and exposed both as an HTTP/WebSocket endpoint and a CLI subcommand. The SDK (`E2EClient`) has one method per capability; full CLI usage is in `bunx gtk4-e2e --help` and the [SKILL](packages/client/claude-plugin/skills/gtk4-e2e/SKILL.md).

| Capability | Endpoint | CLI | Purpose |
|---|---|---|---|
| `info`       | `GET /test/info`        | `info`                       | Instance metadata + advertised capabilities |
| `tap`        | `POST /test/tap`        | `tap <selector\|x,y>`        | Click/activate a widget (Button / Switch / CheckButton / ToggleButton); xy taps retarget to the nearest activatable ancestor, so a tap on a button's label / a StackSwitcher tab works. `{selector, text}` scopes to `selector` and taps the descendant whose label text equals `text` — reaches unnamed labelled widgets like StackSwitcher tabs (issue #20) |
| `type`       | `POST /test/type`       | `type <selector> <text>`     | Replace text content of an Editable / TextView |
| `focus`      | `POST /test/focus`      | `focus <selector>`           | `grab_focus()` a widget so `:focus` / `:focus-within` CSS renders for screenshot checks |
| `swipe`      | `POST /test/swipe`      | `swipe <x1,y1> <x2,y2>`      | Animate a scroll gesture over the nearest `ScrolledWindow` |
| `pinch`      | `POST /test/pinch`      | `pinch <x,y> <scale>`        | Drive a `GestureZoom` (zoom in/out) |
| `press`      | `POST /test/press`      | `press <selector\|x,y> <hold_ms>` | Fire a `GestureLongPress` (press→hold→release) |
| `touch_drag` | `POST /test/touch-drag` | `touch-drag <selector\|x,y> <hold_ms> [--waypoints '<json>'] [--no-release]` | Held touch sequence (press-hold → drag through waypoints → release) as one `GtkGestureDrag`, for custom radial / pie menus |
| `set_value`  | `POST /test/set-value`  | —                            | Drive a `GtkRange` (GtkScale / GtkScrollbar) to a value via `Range::set_value` |
| `key`        | `POST /test/key`        | `key <Escape>`               | Deliver a key to the active window (MVP: `Escape` → `popdown()` the open autohide popover) |
| `screenshot` | `GET /test/screenshot`  | `screenshot <out\|--baseline> [--selector\|--window]` | Capture the active window — or a `--selector` widget / `--window` toplevel (non-active窓・popover も撮れる) — as PNG / visual-regression diff |
| `elements`   | `GET /test/elements`    | `elements [--selector …]`    | Walk the widget tree (+ opt-in GObject property read) |
| `wait`       | `POST /test/wait`       | `wait visible\|state-eq\|app-state-eq` | Long-poll until a condition holds |
| `events`     | `WS /test/events`       | `events`                     | Subscribe to a state-change / property / log NDJSON stream |
| `state`      | `GET /test/state`       | —                            | App-defined state snapshot (read by `wait app-state-eq`) |

## Quick start

Launch the demo GTK4 app with the in-process e2e server enabled:

```bash
cargo run -p gtk4-e2e-demo --features e2e
```

The `e2e` feature is intended for **debug / CI builds only**. Production consumer builds should leave it off (default), so the server crate is fully excluded from the dependency graph.

### System dependencies

`gtk4-rs` links against system `libgtk-4` via `pkg-config`.

- macOS: `brew install gtk4`
- Ubuntu/Debian: `sudo apt install libgtk-4-dev pkg-config`

### Verify the server (separate terminal)

```bash
# Pick the registry directory for the current platform
#   macOS (XDG_RUNTIME_DIR unset): "$TMPDIR/gtk4-e2e/" (e.g. /var/folders/.../T/gtk4-e2e/)
#   Linux:                         "$XDG_RUNTIME_DIR/gtk4-e2e/"
REG_DIR="${XDG_RUNTIME_DIR:-${TMPDIR%/}}/gtk4-e2e"

# 1. Confirm the registry file is present while the demo runs
ls "$REG_DIR" | grep '^instance-[0-9]\+\.json$'

# 2. Pull the bound port out of the registry file and hit /test/info
PORT=$(jq -r .port "$REG_DIR"/instance-*.json | head -1)
curl -sf "http://127.0.0.1:$PORT/test/info" | jq .

# 3. After closing the window, the registry file should be gone
ls "$REG_DIR" 2>/dev/null | grep '^instance-' || echo "OK: cleaned up"
```

The demo also prints the URL to stderr at startup:

```
[gtk4-e2e-demo] server up on http://127.0.0.1:<port>/test/info
```

### Lint / Format / Type-check (TS side)

```bash
bun install                                  # devDeps (biome, typescript)
bun run lint                                 # biome lint  → packages/client 配下
bun run fmt:check                            # biome format (差分があれば fail)
(cd packages/client && bunx tsc --noEmit)    # 型チェック (要 types.gen.ts 生成)
```

整形を当てるにはリポジトリ root で:

```bash
bunx biome format --write .
bunx biome lint --write .
```

`types.gen.ts` は gitignored なので、ローカルで `tsc --noEmit` を初めて走らせるときは
先に `bun packages/client/scripts/gen-types.ts` で生成しておく
(Rust toolchain 不要、committed JSON Schema から生成される)。
CI は同じ手順を `tsc --noEmit` の前段に組み込み済み。

## Widget tree query (`GET /test/elements`)

`E2EClient.elements()` walks the GTK widget tree and returns a JSON
snapshot. Without options it returns one `roots[]` entry per active
window with the full subtree; with `selector` (`#name` or `.class`) it
returns one entry per matching widget (empty `roots: []` on a clean
miss, still HTTP 200). `maxDepth` caps the depth of each subtree
(`0` = root only).

Each node carries a fixed schema (`ElementInfo` in
`packages/server/src/proto.rs`):

| Field | Source | Notes |
|---|---|---|
| `id` | DFS pre-order index (`e0`, `e1`, …) | Walk-local; never use across requests |
| `kind` | `widget.type_().name()` | GType name, e.g. `GtkEntry` |
| `widget_name` | `widget.widget_name()` | The `#name` selector value (`None` when unset) |
| `css_classes` | `widget.css_classes()` | `.class` selector values |
| `visible` | `widget.is_visible()` | **Computed** — effective visibility (parent AND child) |
| `sensitive` | `widget.is_sensitive()` | **Computed** — effective sensitivity |
| `bounds` | `widget.compute_bounds(window_root)` | **Computed** — post-layout window-local rect in CSS pixels; `None` when unrealized/unmapped |
| `properties` | opt-in via `props=` | See below |
| `children` | recursive | Capped by `maxDepth` |

### Opt-in GObject property read-through (`props=`)

Pass `props` to read named GObject properties off each matched widget
in the same response:

```ts
const r = await client.elements({
  selector: "#entry1",
  props: ["text", "placeholder-text"],
});
// r.roots[0].properties → { "text": "hello", "placeholder-text": "..." }
```

Equivalent HTTP: `GET /test/elements?selector=%23entry1&props=text,placeholder-text`
(comma-separated; repeated `props=` keys also accumulate).

The read path is shared with `wait({ kind: "state_eq", property })`
(`wait.rs::read_property_as_json`) — **MVP type coverage is
`String` / `bool` / `i32` / `f64`**. Failure modes surface as sentinel
objects under the requested key so the wire format stays a flat map:

- `{"$missing": true}` — the widget exposes no such GObject property.
- `{"$unsupported": "GdkRGBA"}` — the property exists but its value
  type is outside the MVP set (enums, flags, boxed types, object
  references; extend `read_property_as_json` to add coverage).

When `props` is omitted (or empty) the `properties` field is **absent**
from each node — the legacy response shape is preserved.

The literal token `"*"` is the wildcard: the server expands it to
every readable GObject property advertised by the matched widget's
class (`list_properties()` filtered on `ParamFlags::READABLE`).
Properties whose value type is outside the MVP set surface as
`{"$unsupported": "..."}` so the key is still present in the map.

```ts
const r = await client.elements({ selector: "#entry1", props: ["*"] });
// r.roots[0].properties → {
//   "name": "entry1",
//   "visible": true,
//   "sensitive": true,
//   "width-request": -1,
//   "text": "...",
//   ...every other readable property on GtkEntry's class...
// }
```

Mixing `"*"` with specific names is allowed; explicitly-named values
win over the wildcard expansion (useful when you want a typed read
plus a complete dump for triage).

**What `elements()` does *not* expose** (by design / GTK4 limit):

- CSS computed style (color/font/padding actually applied) — GTK4 has
  no public API for this; only the declared `css_classes` are
  readable.
- State flags (`GTK_STATE_FLAG_*`), accessible role/state — not in
  `ElementInfo` today. Out-of-band: read individual GObject properties
  with `props=`, or `wait({ kind: "state_eq", ... })` for a polling
  read.

## Recording (MVP: X11)

Local screen recording is driven by `ffmpeg` and tracked via a single PID
file under the runtime directory (one host = one recording in MVP). It is
client-side only — no protocol endpoint is involved.

```bash
# Requires `ffmpeg` on PATH and an X11 server (`$DISPLAY` set).
bunx gtk4-e2e record start --output run.mp4
# ... drive the app via tap / scenarios ...
bunx gtk4-e2e record stop
bunx gtk4-e2e record status   # JSON: { running, output, pid, startedAt, elapsedMs }
```

Wayland sessions, macOS, and headless environments are out of MVP scope and
exit with code 6 (`RecorderError`). Install ffmpeg via `apt install ffmpeg` /
`brew install ffmpeg` / `dnf install ffmpeg`.

For a full-run recording that drives all demo scenarios end-to-end, see
the [Recorded demo run](#recorded-demo-run) section below.

The `Recorder` class is also exported from the SDK:

```ts
import { Recorder } from "gtk4-e2e";
const r = new Recorder({ output: "run.mp4" });
await r.start();
// ...
await r.stop();
```

## Visual regression (screenshot diff)

Compare a freshly-captured screenshot against a baseline PNG using pixelmatch
(see ADR-0003). Threshold defaults to 0.1 (pixelmatch native).

```bash
# Diff against a baseline. Exits 0 on match, 1 on mismatch.
# The baseline file actually consulted is `<dirname(<path>)>/<name>.png`.
bunx gtk4-e2e screenshot main-window --baseline ./baselines/main-window.png

# Override the per-pixel YIQ threshold (0.0 = strict, 1.0 = lenient; both bounds inclusive).
bunx gtk4-e2e screenshot main-window --baseline ./baselines/x.png --threshold 0.2

# Create or overwrite the baseline with the current screenshot.
bunx gtk4-e2e screenshot main-window --baseline ./baselines/x.png --update-baseline

# Target a non-active window or popover (issue #7).
# --selector: 全窓 (popover 含む) を横断して widget を解決し WidgetPaintable で撮る。
bunx gtk4-e2e screenshot drawer --selector '#settings-drawer' --baseline ./baselines/drawer.png
# --window: トップレベル窓を index (app.windows() 生成順) で指定。--selector 優先。
bunx gtk4-e2e screenshot win1 --window 1 --baseline ./baselines/win1.png
```

The `<path>` argument supplies **only the directory** that holds baselines.
The actual file consulted is `<dirname(<path>)>/<name>.png`, where `<name>` is
the positional. So `--baseline ./baselines/foo.png main-window` looks for
`./baselines/main-window.png` and ignores the `foo.png` part. If you don't have
a strong opinion on the path, pass `./baselines/<name>.png` (or any sibling
filename in the right directory).

The CLI prints a JSON report (the SDK's `VisualDiffResult` plus the `name` you
passed) to stdout. On mismatch, `<dir>/<name>.actual.png` and (when sizes
match) `<dir>/<name>.diff.png` are written next to the baseline.

Exit codes specific to this subcommand:

- `0` match
- `1` mismatch
- `2` invalid argv (missing `--baseline` value, `--threshold` out of range, `--update-baseline` without `--baseline`, ...)
- `5` HttpError (server failed to capture a screenshot)
- `7` VisualDiffError (baseline missing without `--update-baseline`, or PNG decode failure)

## Recorded demo run

A full-run recording drives all demo scenarios end-to-end and writes the
result to `artifacts/demo-run.mp4` (gitignored). Recording is **local-only**
— there is no CI job that publishes this mp4 as a workflow artifact, so
generate it on demand when you need to share or review behavior.

### Requirements

- Linux X11 session (`$DISPLAY` set; Xvfb is fine — see the example below)
- `ffmpeg` on PATH — `apt install ffmpeg` / `dnf install ffmpeg` / `brew install ffmpeg`
- `xvfb-run` if you want a headless run on Linux (`apt install xvfb`)
- A working build environment for the demo (GTK4 system deps, Rust toolchain, Bun)

### Generate the recording

```bash
# On a graphical Linux X11 host (uses your active display)
bash packages/demo/scripts/record-run.sh

# Or headless via Xvfb (matches the historical CI resolution of 1280x720)
xvfb-run -a --server-args="-screen 0 1280x720x24" \
  bash packages/demo/scripts/record-run.sh

# → artifacts/demo-run.mp4
```

### Platform support

macOS and Wayland sessions are not supported by the recorder (T009 MVP)
and will exit with code 6 (`RecorderError`). Run on a Linux X11 host (or
Xvfb) to produce the mp4.

## Visual regression baseline (`__screenshots__/` 規約)

`E2EClient.expectScreenshot(name, opts?)` で取得した PNG は scenario と同階層の `__screenshots__/<scenario_basename>-<name>.png` に baseline として配置されます (例: `packages/demo/scenarios/__screenshots__/screenshot.spec.ts-main-window.png`)。詳細は [ADR-0003](docs/adr/0003-visual-regression-engine.md) を参照。

- **初回実行**: baseline 不在時は default で **auto-save** され `match: true` を返します (Playwright 同等)。`process.env.CI === "true"` の場合のみ `VisualDiffError("baseline_missing")` を throw します。
- **commit 推奨**: ローカルで auto-save された baseline は **必ず commit** してください。commit せずに push すると CI で baseline 不在 → fail のチェーンが起きます。`__screenshots__/` は **gitignore に入れない** こと。
- **更新**: 意図的に baseline を更新する場合は `expectScreenshot(name, { updateBaseline: true })` (CI / env を問わず最優先で上書き) を使い、PR に baseline diff を含めてレビューします。
- **env override**: `GTK4_E2E_BASELINE_DIR` を export すると baseline ディレクトリ全体を別パスへ切り替えられます (CI で OS/matrix 別に baseline 群を集約したい場合の一時的 override 用)。
- **`opts.baselineDir` 明示時**: ファイル名から `<scenario_basename>-` prefix が外れ `<baselineDir>/<name>.png` になります (CLI `bunx gtk4-e2e screenshot <name> --baseline <path>` のようにファイル名まで呼び出し側が決め打つケース向け)。`opts.testFile` 経由や stack 推定経由の解決では prefix は維持されます。

`process.env.CI` は `"true"` (文字列一致) のみ判定。Travis 旧設定の `CI=1` は意図的に取りこぼします — CI 側で `CI=true` を export するか `opts.failOnMissing` で明示してください。

- **CI 失敗時の確認方法**: GitHub Actions の `scenarios` job が visual regression で fail した場合、`__screenshots__/<name>.actual.png` と `__screenshots__/<name>.diff.png` が `visual-regression-diff` という artifact (retention 7 日) として upload されます。Actions ページの "Artifacts" から download して、ローカルの baseline (`<name>.png`) と並べて目視で diff を確認できます。
- **baseline 追加 / 更新 PR は明示する**: `__screenshots__/*.png` (baseline) を新規追加 / 上書きする PR は、説明欄に「visual regression baseline の追加 / `updateBaseline: true` 経由の更新」である旨を記載してください。レビュアーが PNG diff を画像として確認するきっかけになります (テキスト diff では検出できないため)。
- **demo scenarios の baseline 運用**: `packages/demo/scenarios/visual-regression.spec.ts` の baseline (`packages/demo/scenarios/__screenshots__/visual-regression.spec.ts-main-window.png`) は **repo に commit** してあり、CI (`scenarios` job; ubuntu-latest + xvfb 1280x720x24) と pixel-exact 一致を要求します。意図的に更新する場合は `bash packages/demo/scripts/gen-visual-baseline.sh` (Docker 必須) で再生成し、**baseline PNG の差分を含む明示的な PR** でレビューしてください。手元で auto-save された baseline をそのまま push しないこと (OS / backend 差で必ず CI が落ちます)。
- **macOS dev 注意**: 上記 spec は `process.platform !== "linux"` で skip されます (macOS Quartz backend は Linux+xvfb と pixel 一致しないため)。手元での視覚 regression check が欲しい場合は CI の PR check を待つか、`gen-visual-baseline.sh` を Docker で叩いて `git diff` で差分を確認してください。

## Claude Code integration

A Claude Code plugin lives under `packages/client/claude-plugin/` with
three slash commands and an auto-triggering SKILL:

| Slash command | Purpose |
|---|---|
| `/gtk4-e2e:e2e-tap`      | Tap a widget by selector, coordinates, or `--text` within a selector scope |
| `/gtk4-e2e:e2e-record`   | Manage screen recording (start / stop / status) |
| `/gtk4-e2e:e2e-scenario` | Run a `bun test` scenario file |

The SKILL (`skills/gtk4-e2e/SKILL.md`) auto-triggers on phrases like
"gtk4-e2e", "demo を tap", "画面を録画", "scenario を流す" and routes them
to the underlying `bunx gtk4-e2e ...` calls.

Local install (linked from this checkout — recommended for development):

```bash
# from the repo root
mkdir -p ~/.claude/plugins/local
ln -snf "$(pwd)/packages/client/claude-plugin" ~/.claude/plugins/local/gtk4-e2e
```

Then enable it via `/plugin` inside Claude Code. The plugin manifest
follows the current `.claude-plugin/plugin.json` convention; the older
`manifest.json` filename is no longer used.

## License

MIT — see [LICENSE](LICENSE).
