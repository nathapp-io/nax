# SPEC: Newline keys that work in every terminal in nax chat

## Summary

In `nax chat`, Shift+Enter is meant to add a newline to the prompt, but in most terminals it
submits instead: nax never asks the terminal to report modifiers on Enter, so Shift+Enter
arrives as the same bare `\r` as Enter. This feature makes the newline key work wherever the
terminal can support it, and gives every terminal a key that works without setup. The chat
screen asks the terminal for two richer key modes on mount (the kitty keyboard protocol and
xterm's modifyOtherKeys) and turns them off on exit; the chat's input stream translates xterm's
Enter form `ESC[27;<mod>;13~`, which Ink 6.7 does not decode, into the kitty form it does; and
Ctrl+J stays a newline once the kitty protocol is on (it then arrives as `ESC[106;5u`, which the
line editor ignores today). The keyboard help and the chat guide name the keys.
Terminals that support neither mode (Terminal.app, the 2026-11-29 repro, among them) keep
sending `\r` for Shift+Enter; there Ctrl+J, Alt+Enter or `\` then Enter add a newline.

## Motivation

- Live check 2026-11-29 (macOS Terminal.app, tmux 3.7c `extended-keys off`): Shift+Enter
  submits. Both send a bare `\r` for Shift+Enter. A user report on 2026-12-01: Shift+Enter does
  not add a newline in an Ubuntu terminal either.
- `returnResult` in `packages/nax/src/tui/chat/line-editor.ts` already inserts a newline for
  return with `key.shift` or `key.meta`. The keypress never carries the modifier because nax
  enables no key mode: `renderChat` in `packages/nax/src/tui/chat/index.ts` passes Ink no
  `kittyKeyboard` option and writes no key-mode request.
- Ink 6.7's `parseKeypress` decodes the kitty form `ESC[13;2u` as return with shift whether or
  not its `kittyKeyboard` option is set, and decodes kitty Alt as `option` (which `useInput`
  reports as `meta`). It does not decode xterm's modifyOtherKeys form `ESC[27;2;13~`: today that
  sequence types `[27;2;13~` into the prompt as text.
- Probe on 2026-11-29 (tmux 3.7c, `extended-keys on`, `extended-keys-format csi-u`): an app that
  writes `CSI > 4;1 m` (modifyOtherKeys mode 1) receives Shift+Enter as `ESC[13;2u`, which Ink
  decodes as shift+return. tmux's default `extended-keys-format` is `xterm`, which sends the same
  key as `ESC[27;2;13~`. Mode 2 is not used: under it Ctrl+letter keys arrive as
  `ESC[27;5;<code>~`, which Ink 6.7 does not decode, so Ctrl+C would stop working.
- Ctrl+J sends a line feed (`\n`) in every terminal. Ink names it `enter` with `key.return` false
  and passes the input text `"\n"` through, and `editLine` inserts it, so Ctrl+J already adds a
  newline today. Once the kitty protocol is requested, Ctrl+J arrives as `ESC[106;5u` (ctrl,
  input `j`) instead, and `ctrlResult` in `line-editor.ts` returns `IGNORED` for `j`: without a
  `j` case this feature would take the working Ctrl+J away.

## Design

### Integration

Symbols this feature only reads:

- `packages/nax/src/tui/chat/mouse-input.ts`: `createMouseInput(source): MouseInput` builds the
  stream Ink reads (`stdin`). Its `onData` decodes a chunk, removes SGR mouse reports with
  `filterReports`, holds a trailing `ESC` / `ESC[` for `ESC_FLUSH_MS`, and writes the remaining
  key text to the Ink stream. `ENABLE_MOUSE` / `DISABLE_MOUSE` are the mode strings `renderChat`
  writes.
- `packages/nax/src/tui/chat/index.ts`: `_renderChatDeps.write(text)` is the seam every terminal
  write in `renderChat` goes through; `restore()` runs once, from `unmount` or from the exit hook
  (`_renderChatDeps.onExit`).
- Ink 6.7 `parseKeypress`: `ESC[13;<m>u` -> name `return` with `shift` (m=2) / `option` (m=3);
  `ESC[106;5u` -> ctrl, name `j`; `ESC[27u` -> `escape`; `ESC[99;5u` -> ctrl, name `c`.

The baselines below exist only to locate the code; they are never the interface to implement.

- `ctrlResult(state, input)` in `packages/nax/src/tui/chat/line-editor.ts`.
  Baseline: cases `a`, `e`, `u`, `k`, `w`; any other letter returns `IGNORED`.
  Target: adds case `j`, which inserts one newline at the cursor exactly as shift+return does
  (the kitty form of Ctrl+J; the legacy line feed keeps reaching the editor as text).
- `onData` in `createMouseInput` (`mouse-input.ts`).
  Baseline: forwards `result.keys` (minus a held suffix) to the Ink stream unchanged.
  Target: forwards `translateNewlineKeys(forward)` instead, where `translateNewlineKeys` is the
  new pure function in `packages/nax/src/tui/chat/newline-keys.ts` (below).
- `renderChat(props)` in `index.ts`.
  Baseline: on a TTY, after `render`, writes `ENABLE_MOUSE`, `PUSH_TITLE` and the title;
  `restore()` writes `DISABLE_MOUSE` (TTY only), `LEAVE_ALT_SCREEN`, and `POP_TITLE`.
  Target: on a TTY, writes `ENABLE_KEY_MODES` immediately after `ENABLE_MOUSE`; `restore()` writes
  `DISABLE_KEY_MODES` immediately before `DISABLE_MOUSE`, on a TTY only and once only. Like
  `DISABLE_MOUSE`, it is written on a TTY even when `render` threw before the enable was written.
- `CHAT_KEYBOARD_HELP` in `packages/nax/src/tui/chat/help-text.ts`.
  Baseline line 2: `enter  send · shift+enter / alt+enter  newline`.
  Target line 2: `enter  send · shift+enter / alt+enter / ctrl+j  newline`. Every other line is
  unchanged.

### New module

`packages/nax/src/tui/chat/newline-keys.ts`:

```ts
/** Ask for the kitty keyboard protocol (flag 1, disambiguate) and xterm modifyOtherKeys mode 1. */
export const ENABLE_KEY_MODES = "\u001b[>1u\u001b[>4;1m";
/** Pop the kitty flags pushed above and reset modifyOtherKeys to the terminal's default. */
export const DISABLE_KEY_MODES = "\u001b[<u\u001b[>4m";
/** xterm's modifyOtherKeys Enter form `ESC[27;<m>;13~`, global. */
const XTERM_ENTER = /\u001b\[27;(\d+);13~/g; // needs the biome-ignore for noControlCharactersInRegex, as mouse-input.ts does

export function translateNewlineKeys(keys: string): string;
```

`translateNewlineKeys` rules:

1. Every occurrence of xterm's modifyOtherKeys Enter form `ESC[27;<m>;13~` (`<m>` one or more
   digits) is replaced by the kitty form `ESC[13;<m>u` with the same `<m>`. Shift (2) and Alt
   (3) then decode as shift+return and meta+return (newline); Ctrl (5) decodes as ctrl+return,
   which `returnResult` submits like Enter.
2. Everything else is returned unchanged, including `\r`, a line feed `\n`, other
   `ESC[27;<m>;<code>~` keys, and mouse reports (already removed before this function runs).

### Approach

nax writes the key-mode strings itself from `renderChat`, beside the mouse modes, instead of
using Ink's `kittyKeyboard` render option: the restore then runs on the same paths as the mouse
and alternate-screen restore, including the exit hook, and xterm's mode (which Ink has no option
for) is requested in the same write. No terminal detection or query is made: a terminal that
supports neither mode is expected to ignore both requests (they are private-mode sequences, marked
with `>` or `<`) and keeps sending `\r`, where Ctrl+J, Alt+Enter and `\` then Enter still add a
newline. A terminal that ignored the `>` marker would read `CSI > 4;1 m` as an SGR attribute
change (bold and underline) that persists; that risk is accepted, since every current terminal
that implements CSI parsing treats `>` as a private-mode marker. With the kitty disambiguate flag, unmodified Enter, Tab and
Backspace keep their legacy bytes, so the existing editing keys are unaffected; Esc and Ctrl/Alt
combinations arrive in kitty form, which Ink 6.7 already decodes.

### Failure Handling

| Condition | Behaviour |
|:---|:---|
| stdin is not a TTY | Neither `ENABLE_KEY_MODES` nor `DISABLE_KEY_MODES` is written. |
| The terminal supports neither mode | Nothing to handle: it ignores both requests; Shift+Enter still submits there, and Ctrl+J / Alt+Enter / `\`+Enter add a newline. |
| `unmount` and the exit hook both run | `DISABLE_KEY_MODES` is written once (restore is idempotent today). |
| `render` throws on a TTY, before `ENABLE_KEY_MODES` was written | `restore()` still writes `DISABLE_KEY_MODES` before `DISABLE_MOUSE`, as it does for the mouse: the writes are `[ENTER_ALT_SCREEN, DISABLE_KEY_MODES, DISABLE_MOUSE, LEAVE_ALT_SCREEN]`. |

## Out of Scope

- nax does not use Ink's `kittyKeyboard` render option; it writes `ENABLE_KEY_MODES` / `DISABLE_KEY_MODES` itself from `renderChat`.
- No terminal detection or capability query (`CSI ? u`, DA1) is made before requesting the key modes; a terminal that ignores them keeps today's behaviour.
- No per-terminal configuration is written or suggested by nax (Terminal.app key bindings, tmux `extended-keys`, GNOME Terminal settings); terminals that support neither mode rely on Ctrl+J, Alt+Enter or `\` then Enter.
- An xterm `ESC[27;<m>;13~` sequence split across two reads after its `ESC[` prefix is not reassembled; it reaches Ink as two partial chunks (a split at `ESC` or `ESC[` is already held and joined by `createMouseInput`).
- modifyOtherKeys mode 2 and kitty flags other than disambiguate (1) are not requested.
- Re-requesting the key modes after the process is suspended and resumed (Ctrl+Z, `fg`) is not handled.
- Shift+Enter, Alt+Enter and Ctrl+J in pickers, the slash menu and question cards keep those components' existing handling of a shifted or ctrl return; only the prompt editor's newline is in scope.
- xterm Enter forms with a Ctrl modifier (`ESC[27;5;13~`) become ctrl+return and submit like Enter; no separate Ctrl+Enter binding is added.
- The footer's idle hint is unchanged; the newline keys are documented in the keyboard help and the chat guide only.

## Stories

### US-001: Newline-key translation and Ctrl+J in the prompt editor

No dependencies. Workdir: `packages/nax`.

Add `newline-keys.ts` with `translateNewlineKeys` and the two constants, apply the translation
in `createMouseInput`'s `onData` to the key text it forwards to Ink, add the kitty Ctrl+J (`j`)
case to the line editor's ctrl table, and update the keyboard help line.

### US-002: Request the key modes on mount and restore them on exit

Depends on US-001. Workdir: `packages/nax`.

`renderChat` writes `ENABLE_KEY_MODES` (imported from `newline-keys.ts`) right after
`ENABLE_MOUSE` on a TTY, and `restore()` writes `DISABLE_KEY_MODES` right before `DISABLE_MOUSE`
on a TTY, once. The story also pins, before the request goes out, that the kitty forms of the
keys nax binds (Esc, Ctrl+C, Shift+Tab, Alt+Enter) already work in `ChatApp`: these ACs are
characterization pins that pass today and guard the switch.

### US-003: Document the newline keys in the chat guide

Depends on US-001, US-002. Workdir: `.`.

**No-test:** prose change to the user guide only.

Update the keyboard table row for `enter` in `docs/guides/chat.md`.

### Context Files

**US-001**

- `packages/nax/src/tui/chat/mouse-input.ts` — `onData` forwards key text to Ink; the translation goes here
- `packages/nax/src/tui/chat/line-editor.ts` — `ctrlResult` and `returnResult`
- `packages/nax/src/tui/chat/help-text.ts` — `CHAT_KEYBOARD_HELP`
- `packages/nax/test/unit/tui/chat/mouse-input.test.ts` — how the stream is driven in tests
- `packages/nax/test/ui/chat/chat-app-keys.test.tsx` — the `mount()` / `press` / `type` / `submitTyped()` helpers for driving `ChatApp` with keys
- `packages/nax/test/unit/tui/chat/line-editor.test.ts` — how `editLine` cases are written

**US-002**

- `packages/nax/src/tui/chat/index.ts` — `renderChat`, `restore`
- `packages/nax/src/tui/chat/newline-keys.ts` — created by US-001, imported here
- `packages/nax/test/ui/chat/render-chat-harness.ts` — `MOUNT_WRITES`, `RESTORE_WRITES`, `stubScreen`
- `packages/nax/test/ui/chat/chat-app-keys.test.tsx` — the `mount()` / `press` / `started()` / `submitTyped()` helpers, the two-press Esc (AC-1) and running-turn Ctrl+C (AC-13) patterns
- `packages/nax/test/ui/chat/effort-keys.test.tsx` — `mountChatPicker` with a `switchTo` that updates `current()`, so a mode switch shows in the footer

**US-003**

- `docs/guides/chat.md` — keyboard table

### Creates

**US-001**

- `packages/nax/src/tui/chat/newline-keys.ts`
- `packages/nax/test/unit/tui/chat/newline-keys.test.ts` — the `translateNewlineKeys`, constants and `createMouseInput` stream ACs
- `packages/nax/test/ui/chat/chat-app-newline-keys.test.tsx` — the `ChatApp` newline ACs

**US-002**

- `packages/nax/test/ui/chat/chat-app-kitty-keys.test.tsx` — the characterization ACs; the mount and restore write ACs go in `test/ui/chat/index.test.tsx`

### Modifies

**US-001**

- `packages/nax/test/unit/tui/chat/line-editor.test.ts` — additive: the two `editLine` ctrl+j ACs are added beside the existing ctrl-chord cases; no existing assertion changes.
- `packages/nax/test/unit/tui/chat/help-text.test.ts` — TARGET_KEYBOARD_HELP pins line 2 as "enter  send · shift+enter / alt+enter  newline"; it becomes "enter  send · shift+enter / alt+enter / ctrl+j  newline", every other line unchanged.

**US-002**

- `packages/nax/test/ui/chat/render-chat-harness.ts` — `MOUNT_WRITES` is `[ENTER_ALT_SCREEN, ENABLE_MOUSE, PUSH_TITLE, IDLE_TITLE]` and `RESTORE_WRITES` pins the restore order; on a TTY `ENABLE_KEY_MODES` now follows `ENABLE_MOUSE` and `DISABLE_KEY_MODES` now precedes `DISABLE_MOUSE`.
- `packages/nax/test/ui/chat/index.test.tsx` — the TTY literals pin the mount and restore writes: the `screen.order` lists, the `[ENTER_ALT_SCREEN, ENABLE_MOUSE, PUSH_TITLE, ...]` literal, the cases comparing to `[...MOUNT_WRITES, ...RESTORE_WRITES]`, and AC-17's render-throws literal `[ENTER_ALT_SCREEN, DISABLE_MOUSE, LEAVE_ALT_SCREEN]`; each gains `ENABLE_KEY_MODES` right after `ENABLE_MOUSE` and `DISABLE_KEY_MODES` right before `DISABLE_MOUSE` (AC-17 becomes `[ENTER_ALT_SCREEN, DISABLE_KEY_MODES, DISABLE_MOUSE, LEAVE_ALT_SCREEN]`); the non-TTY arrays stay unchanged.

**US-003**

None. The guide row is prose; no test pins it.

### Seams

- US-001 -> chat input: `createMouseInput`'s Ink stream applies `translateNewlineKeys`, proven by
  driving a `createMouseInput` source and reading what its Ink stream receives (not by calling the
  function). That `renderChat` hands Ink this stream is already pinned by
  `test/ui/chat/index.test.tsx` (`createMouse` called with the source, `render` given
  `screen.mouse.stdin`); the prompt's handling of the translated form is proven on `ChatApp`.
- US-001 -> US-002: `renderChat` writes the `ENABLE_KEY_MODES` / `DISABLE_KEY_MODES` constants
  US-001 exports, proven by the mount and restore write order on a stubbed screen.

## Acceptance Criteria

### US-001

- [unit] `translateNewlineKeys("\u001b[27;2;13~")` returns `"\u001b[13;2u"`.
- [unit] `translateNewlineKeys("\u001b[27;3;13~")` returns `"\u001b[13;3u"`, keeping the modifier number.
- [unit] `translateNewlineKeys("a\u001b[27;2;13~b\u001b[27;2;13~")` returns `"a\u001b[13;2ub\u001b[13;2u"`, replacing every occurrence.
- [unit] `translateNewlineKeys("\n")` returns `"\n"` unchanged.
- [unit] `translateNewlineKeys("\r")` returns `"\r"` unchanged.
- [unit] `translateNewlineKeys("\u001b[27;5;105~")` returns it unchanged: only the Enter code (13) is rewritten.
- [unit] `ENABLE_KEY_MODES` equals `"\u001b[>1u\u001b[>4;1m"` and `DISABLE_KEY_MODES` equals `"\u001b[<u\u001b[>4m"`.
- [unit] A `createMouseInput` source that emits `"\u001b[27;2;13~"` makes its Ink stream receive `"\u001b[13;2u"`.
- [unit] A `createMouseInput` source that emits an SGR mouse report followed by `"\u001b[27;2;13~"` in one chunk emits the mouse event and makes its Ink stream receive only `"\u001b[13;2u"`.
- [unit] A `createMouseInput` source that emits `"\n"` makes its Ink stream receive `"\n"` unchanged.
- [unit] `editLine` on text `"ab"` with the cursor at 1 and the key `{ ctrl: true }` with input `"j"` returns an edit whose text is `"a\nb"` and whose cursor is 2.
- [unit] `editLine` with the key `{ ctrl: true }` and input `"j"` on an empty prompt returns an edit with text `"\n"`, not a submit.
- [integration] With `ChatApp` mounted as in `chat-app-keys.test.tsx`, typing `hello`, writing the kitty Ctrl+J form `"\u001b[106;5u"`, typing `x` and then submitting with `submitTyped()` calls `host.send` once with `"hello\nx"`.
- [integration] With `ChatApp` mounted as in `chat-app-keys.test.tsx`, typing `hello`, writing `"\u001b[13;2u"` (the translated xterm Shift+Enter), typing `x` and then submitting with `submitTyped()` calls `host.send` once with `"hello\nx"`.
- [integration] With `ChatApp` mounted as in `chat-app-keys.test.tsx`, typing `hello`, writing a lone `"\n"` (legacy Ctrl+J), typing `x` and then submitting with `submitTyped()` calls `host.send` once with `"hello\nx"`.
- [integration] With `ChatApp` mounted as in `chat-app-keys.test.tsx`, typing `hello` then writing `"\r"` calls `host.send` once with `hello`.
- [unit] Line 2 of `CHAT_KEYBOARD_HELP` is `enter  send · shift+enter / alt+enter / ctrl+j  newline`, and every other line is unchanged.

### US-002

- [integration] `renderChat` on a TTY stub writes `ENABLE_KEY_MODES` immediately after `ENABLE_MOUSE` during mount, and nowhere else during mount.
- [integration] Unmounting a `renderChat` mounted on a TTY stub writes `DISABLE_KEY_MODES` immediately before `DISABLE_MOUSE`.
- [integration] When the exit hook fires and `unmount` is then called on a TTY mount, `DISABLE_KEY_MODES` is written exactly once.
- [integration] `renderChat` on a non-TTY stub writes neither `ENABLE_KEY_MODES` nor `DISABLE_KEY_MODES`, through mount and unmount.
- [integration] When `render` throws on a TTY stub, the writes are exactly `[ENTER_ALT_SCREEN, DISABLE_KEY_MODES, DISABLE_MOUSE, LEAVE_ALT_SCREEN]`.
- [integration] (characterization, passes before the change) With `ChatApp` mounted as in `chat-app-keys.test.tsx` and a turn running (`turn_start` emitted), two writes of the kitty Esc form `"\u001b[27u"` call `host.cancel` once.
- [integration] (characterization) With `ChatApp` mounted and a turn running, one write of the kitty Ctrl+C form `"\u001b[99;5u"` calls `host.cancel` once and the footer reads `press ctrl-c again to quit`.
- [integration] (characterization) With `ChatApp` mounted through `mountChatPicker` from `@test/helpers` with a `switchTo` that applies the switch to `current()` (as `effort-keys.test.tsx` does), idle in `guarded`, writing the legacy shift+tab form `"\u001b[Z"` makes the footer's mode read `full`, and then writing the kitty form `"\u001b[9;2u"` makes it read `guarded`.
- [integration] (characterization) With `ChatApp` mounted, typing `hello`, writing the kitty Alt+Enter form `"\u001b[13;3u"`, typing `x` and then submitting with `submitTyped()` calls `host.send` once with `"hello\nx"`.

### US-003

**No-test:** prose change to the user guide only.

- [review] In `docs/guides/chat.md`, the keyboard table row for `enter` says that `shift+enter`, `alt+enter` and `ctrl+j` add a newline.
- [review] The same row says that `shift+enter` needs a terminal that supports the kitty keyboard protocol or xterm's modifyOtherKeys, and that `ctrl+j`, `alt+enter` or `\` then `enter` work in any terminal.
