import { type Key, useApp, useInput } from "ink";
import { type RefObject, useEffect, useRef, useState } from "react";
import {
  type ChatHost,
  type ChatMode,
  cycleEffort,
  EFFORT_LEVELS,
  modelEffort,
  nextChatMode,
  withEffort,
} from "@/chat";

type QueuedSwitch = { mode?: ChatMode; model?: string };

const DOUBLE_INTERRUPT_MS = 2_000;
export const _chatKeyDeps = { now: () => Date.now() };

/** A pending timer's handle, held in a ref so any render path can clear it. */
type TimerRef = { current: ReturnType<typeof setTimeout> | undefined };

/**
 * Clear a pending timer, if there is one. Every way an arm ends — `finishTurn`, unmount, a
 * re-arm — goes through here, so a cleared arm can never redraw the footer later.
 */
function clearTimer(handle: TimerRef): void {
  if (handle.current === undefined) return;
  clearTimeout(handle.current);
  handle.current = undefined;
}

/**
 * An idle ctrl-c that armed a discard: when it was pressed, and the draft it saw. The identity
 * is what makes an edit — or a send, or a picture attached since — the end of that gesture.
 */
interface DraftExit {
  readonly at: number;
  readonly identity: string;
}

interface ChatKeysOptions {
  host: ChatHost;
  running: RefObject<boolean>;
  refresh(): void;
  onError(error: unknown): void;
  onNotice?: (text: string) => void;
  /** Diagnostic frames retain Ctrl-C only; no hidden control shortcut may act. */
  active?: () => boolean;
  /**
   * Offered ctrl-c before the interrupt: true means something else took it (the agent view,
   * which it closes) and the key does nothing more.
   */
  takeCtrlC?: () => boolean;
  /**
   * The unsent draft standing in the composer at this keypress, as an identity — the prompt's
   * text and the pictures attached to it — or undefined when the composer holds nothing. The
   * screen supplies it rather than moving the draft here: read synchronously, because a key can
   * be delivered in the same batch as the typing that filled or emptied the prompt, and the
   * render before that batch is a frame behind.
   */
  unsentDraft?: () => string | undefined;
  /**
   * Whether an ask card stands open right now. A pending approval owns the focus ahead of the
   * mode controls (US-003), so a preview armed before it appeared is spent the moment it
   * becomes true rather than left to confirm a widening the user never saw out.
   */
  approvalPending?: boolean;
}

export function useChatKeys({
  host,
  running,
  refresh,
  onError,
  onNotice,
  active,
  takeCtrlC,
  unsentDraft,
  approvalPending,
}: ChatKeysOptions): {
  locked: boolean;
  /**
   * True while a ctrl-c that cancelled a turn is still within the double-interrupt window:
   * a second ctrl-c now quits, so the footer offers it. Read on the render the first ctrl-c's
   * `refresh()` schedules, and again on the one its expiry schedules.
   */
  quitArmed(): boolean;
  /**
   * True while an idle ctrl-c is waiting for its second press to discard the unsent draft, so
   * the footer can offer it. It reads the composer as it stands, not as it was drawn: the
   * warning ends by itself as soon as the draft it was armed on changes, and when its window
   * lapses. It is a window of its own — the running-turn quit above never arms it.
   */
  draftExitArmed(): boolean;
  /**
   * End the idle discard gesture now. The screen calls this on every edit of the prompt, so
   * an arm the user has already moved past cannot come back by typing a character and deleting
   * it again: the same text is not the same draft.
   */
  disarmDraftExit(): void;
  /**
   * True while a shift+tab has armed a widening preview and nothing has spent it: the screen
   * draws the preview of what full mode means, and the footer offers the confirming press
   * (US-003). It ends with the window — two seconds from the arming press — as well as with a
   * confirming press, an escape, a printed key, a settlement, and an approval taking focus.
   */
  wideningArmed(): boolean;
  /**
   * The mode a shift+tab pressed during the running turn will apply when it ends, or undefined
   * when no mode switch waits — including when the one waiting is the mode the session already
   * has, which the footer must draw exactly as it draws the mode today. Read from the queue
   * rather than from state of its own, so the queue stays the one record of a pending switch.
   */
  queuedMode(): ChatMode | undefined;
  /**
   * The synchronous control guard `runControl` applies: false once close has begun and while
   * confirming a close or a control action is in flight. It reads refs, not state, so a key
   * handler can ask before acting — a `locked` render can lag a keypress by one, and a teardown must never be handed
   * a fresh `host.cancel()`: the host marks itself closed immediately, so the call would throw
   * `CHAT_HOST_CLOSED` in the middle of a normal exit.
   */
  canControl(): boolean;
  finishTurn(): Promise<void>;
  close(): Promise<void>;
  runControl(task: () => Promise<void>): Promise<boolean>;
} {
  const { exit } = useApp();
  const queued = useRef<QueuedSwitch | undefined>(undefined);
  const interruptedAt = useRef<number | undefined>(undefined);
  /** The armed quit's expiry — a `setTimeout` handle, because it is cleared mid-flight. */
  const quitExpiry = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const switching = useRef<Promise<void> | undefined>(undefined);
  const closing = useRef(false);
  const confirming = useRef(false);
  /** The idle discard waiting for its second press, and the expiry that redraws it away. */
  const draftExit = useRef<DraftExit | undefined>(undefined);
  const discardExpiry = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /**
   * When a widening shift+tab armed its preview (US-003). A second press inside the window
   * confirms it and this clears; the arm is spent by anything that makes the second press a
   * different gesture, so no window survives one.
   */
  const wideningAt = useRef<number | undefined>(undefined);
  const wideningExpiry = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [locked, setLocked] = useState(false);

  /**
   * Arm a window's expiry for `DOUBLE_INTERRUPT_MS` and redraw when it lapses, so the footer's
   * hint disappears on its own — the window `quitArmed` reports is the one the ctrl-c handler
   * closes on. `setInterval` could not be stopped by a cleanup before its next tick, which
   * is why every timer in the chat screen is a `setTimeout` chain.
   */
  function armExpiry(expiry: TimerRef): void {
    clearTimer(expiry);
    expiry.current = setTimeout(() => {
      expiry.current = undefined;
      refresh();
    }, DOUBLE_INTERRUPT_MS);
  }

  // A pending expiry must not outlive the screen.
  useEffect(
    () => () => {
      clearTimer(quitExpiry);
      clearTimer(discardExpiry);
      clearTimer(wideningExpiry);
    },
    [],
  );

  // An ask card taking the focus spends an armed widening preview: the approval is what the
  // next key belongs to, so the press after the card goes must arm a preview of its own
  // rather than confirm one raised before the card was there (US-003).
  useEffect(() => {
    if (approvalPending !== true) return;
    wideningAt.current = undefined;
    clearTimer(wideningExpiry);
  }, [approvalPending]);

  function quitArmed(): boolean {
    const armedAt = interruptedAt.current;
    return armedAt !== undefined && _chatKeyDeps.now() - armedAt < DOUBLE_INTERRUPT_MS;
  }

  /**
   * End the idle discard gesture: the press that spends it, an edit of the draft, an escape,
   * a close, or a turn boundary. The arm itself goes, not just its visibility — an edited draft
   * typed back to its old text is a new draft, and must not revive a warning the user moved on
   * from (the next ctrl-c arms a fresh one instead).
   */
  function disarmDraftExit(): void {
    draftExit.current = undefined;
    clearTimer(discardExpiry);
  }

  function draftExitArmed(): boolean {
    const armed = draftExit.current;
    if (armed === undefined) return false;
    // The draft as it stands, not as it was drawn: an edit ends the gesture before it redraws.
    return _chatKeyDeps.now() - armed.at < DOUBLE_INTERRUPT_MS && unsentDraft?.() === armed.identity;
  }

  /**
   * Spend the widening preview: the confirming press, an escape, a printed key, a ctrl-c, a
   * settlement, a close. The arm goes, not just its visibility — a preview the user has moved
   * past must not come back and confirm itself on the next press — and a spent preview is
   * redrawn away, because a key that only cancels one changes nothing else the frame is built
   * from.
   */
  function disarmWidening(): void {
    const armed = wideningAt.current !== undefined;
    wideningAt.current = undefined;
    clearTimer(wideningExpiry);
    if (armed) refresh();
  }

  /**
   * The preview a first shift+tab armed, while its two-second window still stands. A card that
   * took the focus since hides it: the approval is what the next key belongs to (US-003).
   */
  function wideningArmed(): boolean {
    if (approvalPending === true) return false;
    const armedAt = wideningAt.current;
    return armedAt !== undefined && _chatKeyDeps.now() - armedAt < DOUBLE_INTERRUPT_MS;
  }

  /**
   * An idle ctrl-c. With nothing unsent it is the close path the screen always had; with a
   * draft standing it only arms the warning, and the second press on that same draft — within
   * `DOUBLE_INTERRUPT_MS` and with nothing typed or attached since — is the one that closes.
   * Anything else is a fresh warning, so a draft is never discarded by a press that was not
   * offering it while the content stood as the user last saw it.
   */
  function idleCtrlC(now: number): void {
    const pending = unsentDraft?.();
    if (pending === undefined) {
      void close();
      return;
    }
    const armed = draftExit.current;
    if (armed !== undefined && armed.identity === pending && now - armed.at < DOUBLE_INTERRUPT_MS) {
      void close();
      return;
    }
    draftExit.current = { at: now, identity: pending };
    armExpiry(discardExpiry);
    refresh();
  }

  /** The queued mode, unless none waits or the one waiting is the mode the session already has. */
  function queuedMode(): ChatMode | undefined {
    const mode = queued.current?.mode;
    return mode === undefined || mode === host.current().mode ? undefined : mode;
  }

  /** The guard every control path shares; see the interface note on `canControl`. */
  function canControl(): boolean {
    return !closing.current && !confirming.current && switching.current === undefined;
  }

  async function switchMode(mode: ChatMode): Promise<void> {
    await runControl(() => host.switchTo({ mode }));
  }

  /**
   * Apply a mode the screen has decided on: queued while a turn runs — the footer names the
   * waiting switch as soon as the key is pressed, not at the next redraw, because a queue
   * write alone changes no state — and switched on the host while idle.
   */
  function applyMode(mode: ChatMode): void {
    if (running.current) {
      queued.current = { ...queued.current, mode };
      refresh();
      return;
    }
    void switchMode(mode);
  }

  /**
   * shift+tab (US-003). Narrowing — anything that lands on `guarded` — stays immediate, because
   * it takes permission away. Widening is previewed first: the first press only arms, and the
   * second, strictly inside the window, is the one that applies it. Nothing is queued or
   * switched by the arming press, so a preview that expires, is escaped, or is settled away
   * before its confirmation changes nothing at all.
   *
   * A pending approval owns the focus ahead of these controls: the key answers nothing, and an
   * arm already standing is spent rather than left to confirm itself behind the card.
   */
  function cycleMode(): void {
    if (host.asks.pending().length > 0) {
      disarmWidening();
      return;
    }
    const mode = nextChatMode(queued.current?.mode ?? host.current().mode);
    if (mode !== "full") {
      disarmWidening();
      applyMode(mode);
      return;
    }
    const now = _chatKeyDeps.now();
    const armedAt = wideningAt.current;
    if (armedAt !== undefined && now - armedAt < DOUBLE_INTERRUPT_MS) {
      disarmWidening();
      applyMode(mode);
      return;
    }
    wideningAt.current = now;
    armExpiry(wideningExpiry);
    refresh();
  }
  function cycleModelEffort(): void {
    const model = queued.current?.model ?? host.current().model;
    const levels = host.effortLevels?.(model) ?? EFFORT_LEVELS;
    const next = withEffort(model, cycleEffort(modelEffort(model), 1, levels));
    if (running.current) queued.current = { ...queued.current, model: next };
    else void runControl(() => host.switchTo({ model: next }));
  }
  async function runControl(action: () => Promise<void>): Promise<boolean> {
    if (!canControl()) return false;
    setLocked(true);
    try {
      const task = action();
      switching.current = task;
      await task;
      refresh();
      return !closing.current;
    } catch (error) {
      onError(error);
      return false;
    } finally {
      switching.current = undefined;
      setLocked(closing.current);
    }
  }
  async function close(): Promise<void> {
    if (closing.current || confirming.current) return;
    // The warning is spent by this close, whether it goes through or is refused: a later press
    // starts a new one rather than closing on a gesture the user cannot see any more.
    disarmDraftExit();
    if (host.confirmBeforeClose) {
      confirming.current = true;
      try {
        // Keep the ask card answerable: closing/locked are only set after confirmation.
        if ((await host.confirmBeforeClose()) === false) {
          // The press that armed a warning spent it, so the footer must stop offering it.
          refresh();
          return;
        }
      } catch (error) {
        onError(error);
        return;
      } finally {
        confirming.current = false;
      }
    }
    closing.current = true;
    queued.current = undefined;
    disarmWidening();
    setLocked(true);
    try {
      // A reopen must settle before close releases the resulting session's lock.
      // switchMode already surfaces a rejection; close still needs to run on rollback.
      await switching.current?.catch(() => {});
      await host.close();
      exit();
    } catch (error) {
      closing.current = false;
      setLocked(false);
      onError(error);
    }
  }
  function moveForeground(): void {
    if (!host.tasks?.moveForeground()) onNotice?.("no running command to move to the background");
  }
  /**
   * Ctrl-c, in its two windows: an idle screen guards the unsent draft (see `idleCtrlC`),
   * while a running turn keeps the cancellation window it always had — the first press cancels
   * the turn and the second, inside `DOUBLE_INTERRUPT_MS`, quits. The two are separate arms, so
   * one never spends the other: a turn settled after a cancel leaves the next press to protect
   * whatever is still unsent.
   */
  function interrupt(): void {
    const now = _chatKeyDeps.now();
    if (!running.current) {
      idleCtrlC(now);
      return;
    }
    if (interruptedAt.current !== undefined && now - interruptedAt.current <= DOUBLE_INTERRUPT_MS) {
      void close();
      return;
    }
    interruptedAt.current = now;
    armExpiry(quitExpiry);
    host.cancel();
    refresh();
  }
  /** Whether a key is the widening chord: shift+tab, with no other modifier. */
  function isWideningKey(key: Key): boolean {
    return Boolean(key.shift && key.tab && !key.ctrl && !key.meta);
  }
  /** The chords that act on the session — ctrl+b, ctrl+t, shift+tab — each behind `canControl`. */
  function sessionChord(input: string, key: Key): void {
    if (key.ctrl && input === "b" && canControl()) moveForeground();
    else if (key.ctrl && input === "t" && canControl()) cycleModelEffort();
    else if (isWideningKey(key) && canControl()) cycleMode();
  }
  useInput((input, key) => {
    if (closing.current) return;
    // A ctrl-c is not the widening chord either: it spends an unconfirmed preview before it is
    // dispatched, whether this screen answers it or another surface takes it (US-003). Left
    // standing, the press that cancelled a turn would be the one that confirms full.
    if (key.ctrl && input === "c") {
      disarmWidening();
      if (takeCtrlC?.() !== true) interrupt();
      return;
    }
    if (active?.() === false) return;
    // An escape leaves the idle discard gesture behind however it is answered: the warning is
    // spent, so the next ctrl-c offers it afresh rather than closing on a press it stopped showing.
    if (key.escape) disarmDraftExit();
    else sessionChord(input, key);
    // A key that is not the widening chord spends an unconfirmed preview (US-003): an escape
    // was answered above, and every other key goes on to the prompt exactly as it always did.
    if (!isWideningKey(key)) disarmWidening();
  });
  return {
    locked,
    close,
    quitArmed,
    draftExitArmed,
    disarmDraftExit,
    wideningArmed,
    queuedMode,
    canControl,
    runControl,
    async finishTurn() {
      // A turn boundary ends every gesture: the cancellation window, any discard warning armed
      // before the turn — what is still unsent afterwards is protected from a fresh press — and
      // a widening preview armed while the turn ran, which no longer has a turn to confirm in.
      interruptedAt.current = undefined;
      clearTimer(quitExpiry);
      disarmDraftExit();
      disarmWidening();
      const next = queued.current;
      queued.current = undefined;
      if (next !== undefined && !closing.current) await runControl(() => host.switchTo(next));
    },
  };
}
