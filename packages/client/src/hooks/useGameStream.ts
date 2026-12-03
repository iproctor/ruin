import { useEffect, useState, useCallback, useRef } from 'react';
import type { GameState, GameEvent, Phase, Power } from '@ruin/engine';
import { applyEvent } from '@ruin/engine';
import { connectGameStream } from '../api/sse.js';
import type { ChatMessage, StreamEvent } from '../api/sse.js';
import type { PauseMode } from '../contexts/SettingsContext.js';

export type { ChatMessage };

// ── Animation durations per event type (ms) ──────────────────────────────────

const DEBUG_MULTIPLIER = 1;

const BATTLE_EVENTS = new Set([
  'battle_region_start', 'battle_roll', 'battle_kill', 'peasant_claimed',
  'rapture_control', 'heartrippers_corruption', 'war_frenzy_partial',
  'figure_removed', 'battle_cleanup', 'protected_cleared', 'control_released',
]);
const CORRUPTION_EVENTS = new Set([
  'domination_result', 'domination_failed', 'corruption_placement',
  'war_cry_block', 'deaths_perfume', 'vile_consumption',
  'ruination', 'ruination_blocked', 'dial_counter', 'provender_score',
  'ruination_scoring',
]);

function getEventDuration(event: GameEvent): number {
  const base = (() => {
    switch (event.type) {
      case 'phase_start':       return 1500;
      case 'summon_figure':     return 800;
      case 'play_card':         return 800;
      case 'card_effect':
        if (event.subtype === 'call_to_war' || event.subtype === 'teleport') return 800;
        return 200;
      case 'summoning_pass':    return 0;
      case 'battle_region_start': return 500;
      case 'battle_roll':       return 700;
      case 'battle_kill':       return 250;
      case 'peasant_claimed':   return 300;
      case 'domination_result': return event.conquered ? 600 : 0;
      case 'domination_failed': return 0;
      case 'corruption_placement': return 300;
      case 'ruination':         return 1000;
      case 'ruination_scoring': return 600;
      case 'dial_advance':      return 400;
      case 'dial_vp':           return 300;
      case 'hero_removal':      return 500;
      case 'game_over':         return 2000;
      case 'awaiting_action':   return 0;
      default:                  return 0;
    }
  })();
  const phaseMultiplier = BATTLE_EVENTS.has(event.type) ? 2
    : CORRUPTION_EVENTS.has(event.type) ? 3
    : 1;
  return base * phaseMultiplier * DEBUG_MULTIPLIER;
}

export type EventListener = (event: GameEvent, stateAfter: GameState | null) => void;

export type PauseReason =
  | { kind: 'aftermath' }
  | { kind: 'phase'; nextPhase: Phase; round: number }
  | { kind: 'turn'; power: Power };

export interface GameStreamOptions {
  /** Override per-event pacing (ms to wait after applying the event). */
  eventDuration?: (event: GameEvent) => number;
  /** Local player powers whose staged summoning actions (e.g. play_card +
   *  card_on_play_choice teleport) should coalesce their immediate follow-ups
   *  into one state update so the board never reverts to pre-effect state. */
  myPowers?: Power[];
  /** Optional pause cadence: 'off' (battle aftermath only), 'phase', or 'turn'. */
  pauseMode?: PauseMode;
}

/** True if `event` is an immediate follow-up of `power`'s own summoning play
 *  or summon (e.g. Teleport, Call to War, Apprentice Chaos Stone carry). */
function isOwnSummoningFollowUp(event: GameEvent, prev: GameEvent, power: Power): boolean {
  switch (event.type) {
    case 'card_effect':
    case 'apprentice_choice':
    case 'narcotic_release':
      return true;
    case 'awaiting_action':
      return event.actionKind === 'card_on_play_choice' && event.power === power;
    case 'action_applied':
      return prev.type === 'awaiting_action' && prev.actionKind === 'card_on_play_choice' && prev.power === power;
    default:
      return false;
  }
}

export interface GameStreamResult {
  state: GameState | null;
  events: GameEvent[];
  lastEvent: GameEvent | null;
  chat: ChatMessage[];
  connected: boolean;
  /** Call after submitting an action — syncs state and skips redundant SSE events. */
  syncAfterAction: (state: GameState, seq: number, events?: GameEvent[]) => void;
  /** True when the queue is paused (aftermath, phase boundary, or turn boundary). */
  paused: boolean;
  /** Why the queue is currently paused, or null when running. */
  pauseReason: PauseReason | null;
  /** Resume the queue after a pause. */
  resume: () => void;
  /** Called synchronously for every event as the queue applies it (never batched). */
  subscribe: (listener: EventListener) => () => void;
  /** Fast-forward the animations currently queued (until the queue drains). */
  hurry: () => void;
}

export function useGameStream(gameId: string, options?: GameStreamOptions): GameStreamResult {
  const durationRef = useRef(options?.eventDuration);
  durationRef.current = options?.eventDuration;
  const myPowersRef = useRef<Power[]>(options?.myPowers ?? []);
  myPowersRef.current = options?.myPowers ?? [];
  const pauseModeRef = useRef<PauseMode>(options?.pauseMode ?? 'off');
  pauseModeRef.current = options?.pauseMode ?? 'off';
  const listeners = useRef(new Set<EventListener>());
  const hurryRef = useRef(false);
  const [state, setState]         = useState<GameState | null>(null);
  const [events, setEvents]       = useState<GameEvent[]>([]);
  const [lastEvent, setLastEvent] = useState<GameEvent | null>(null);
  const [chat, setChat]           = useState<ChatMessage[]>([]);
  const [connected, setConn]      = useState(false);

  const stateRef = useRef<GameState | null>(null);
  stateRef.current = state;
  type QueueItem = { kind: 'event'; event: GameEvent } | { kind: 'sync'; state: GameState };
  const queue = useRef<QueueItem[]>([]);
  const processing = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const knownSeq = useRef(0);
  // Buffer of SSE event batches, kept so syncAfterAction can replay events
  // that arrived before the HTTP response.
  const sseBuffer = useRef<{ seq: number; events: GameEvent[] }[]>([]);
  const [pauseReason, setPauseReason] = useState<PauseReason | null>(null);
  const pauseReasonRef = useRef<PauseReason | null>(null);
  const pausedRef = useRef(false);
  const hadBattle = useRef(false);
  const hadActivitySincePause = useRef(false);
  const pendingTurnPause = useRef<Power | null>(null);

  const processNext = useCallback(() => {
    if (queue.current.length === 0) {
      processing.current = false;
      hurryRef.current = false;
      return;
    }

    const peek = queue.current[0];

    // 1) Pause before corruption phase — always active if battles happened.
    if (peek && peek.kind === 'event' && peek.event.type === 'phase_start' && peek.event.phase === 'corruption' && !pausedRef.current && hadBattle.current) {
      pausedRef.current = true;
      const reason: PauseReason = { kind: 'aftermath' };
      pauseReasonRef.current = reason;
      setPauseReason(reason);
      pendingTurnPause.current = null;
      return;
    }

    // 2) Phase boundary pause (when Pause = Phase or Turn).
    if (
      pauseModeRef.current !== 'off' &&
      !pausedRef.current &&
      hadActivitySincePause.current &&
      peek &&
      peek.kind === 'event' &&
      peek.event.type === 'phase_start'
    ) {
      pausedRef.current = true;
      const reason: PauseReason = { kind: 'phase', nextPhase: peek.event.phase, round: peek.event.round };
      pauseReasonRef.current = reason;
      setPauseReason(reason);
      pendingTurnPause.current = null;
      return;
    }

    // 3) Per-faction turn pause (when Pause = Turn): pause once an opponent's
    //    summoning action and its immediate follow-up effects finish, right
    //    before the next opponent acts. Skip pausing when handing control to
    //    the local player (the game already stops for your input).
    if (
      pauseModeRef.current === 'turn' &&
      !pausedRef.current &&
      pendingTurnPause.current !== null &&
      peek &&
      peek.kind === 'event'
    ) {
      const nextEv =
        peek.event.type === 'action_applied' && queue.current[1]?.kind === 'event'
          ? queue.current[1].event
          : peek.event;

      const stillSameTurn =
        nextEv.type === 'card_effect' ||
        nextEv.type === 'apprentice_choice' ||
        nextEv.type === 'narcotic_release' ||
        nextEv.type === 'forced_discard' ||
        (nextEv.type === 'awaiting_action' &&
          nextEv.actionKind === 'card_on_play_choice' &&
          nextEv.power === pendingTurnPause.current);

      if (!stillSameTurn) {
        const handingToMe =
          nextEv.type === 'awaiting_action' &&
          myPowersRef.current.includes(nextEv.power);
        const isPhaseBoundary = nextEv.type === 'phase_start' || nextEv.type === 'round_start';
        const isGameOver = nextEv.type === 'game_over';

        if (handingToMe || isGameOver) {
          pendingTurnPause.current = null;
        } else if (!isPhaseBoundary) {
          pausedRef.current = true;
          const reason: PauseReason = { kind: 'turn', power: pendingTurnPause.current };
          pauseReasonRef.current = reason;
          setPauseReason(reason);
          pendingTurnPause.current = null;
          return;
        }
      }
    }

    const item = queue.current.shift()!;

    if (item.kind === 'sync') {
      setState(item.state);
      stateRef.current = item.state;
      Promise.resolve().then(processNext);
      return;
    }

    // Coalesce one logical step of events before updating React state:
    //  1) Leading `action_applied` bookkeeping coalesces with the action event
    //     immediately after it so `pendingAction` does not clear a frame before
    //     the action's effect applies.
    //  2) The local player's own `play_card` / `summon_figure` coalesces with
    //     its immediate on-play follow-ups (Teleport, Call to War, Apprentice
    //     carry, etc.) so the board never flickers back to pre-effect state
    //     while pacing between `play_card` and `card_effect`.
    const stepEvents: GameEvent[] = [item.event];

    while (
      stepEvents[stepEvents.length - 1]!.type === 'action_applied' &&
      queue.current.length > 0 &&
      queue.current[0]!.kind === 'event' &&
      !(queue.current[0]!.event.type === 'phase_start' && queue.current[0]!.event.phase === 'corruption' && !pausedRef.current && hadBattle.current)
    ) {
      stepEvents.push((queue.current.shift() as { kind: 'event'; event: GameEvent }).event);
    }

    const lead = stepEvents[stepEvents.length - 1]!;
    const ownPower =
      (lead.type === 'play_card' || lead.type === 'summon_figure') &&
      myPowersRef.current.includes(lead.power)
        ? lead.power
        : null;
    if (ownPower) {
      while (
        queue.current.length > 0 &&
        queue.current[0]!.kind === 'event' &&
        isOwnSummoningFollowUp(queue.current[0]!.event, stepEvents[stepEvents.length - 1]!, ownPower)
      ) {
        stepEvents.push((queue.current.shift() as { kind: 'event'; event: GameEvent }).event);
      }
    }

    let nextState = stateRef.current;
    let stateUpdated = false;
    let maxDelay = 0;

    for (const event of stepEvents) {
      // Track whether battles happened this round
      if (event.type === 'battle_region_start') hadBattle.current = true;
      if (event.type === 'round_start') hadBattle.current = false;

      // Track whether meaningful events occurred in this phase (so empty
      // phases don't trigger redundant phase-boundary pauses).
      if (
        event.type !== 'action_applied' &&
        event.type !== 'awaiting_action' &&
        event.type !== 'round_start' &&
        event.type !== 'phase_start'
      ) {
        hadActivitySincePause.current = true;
      }

      // Track opponent summoning turns so `pauseMode === 'turn'` pauses once
      // their move (and any immediate card effects) finishes.
      if (event.type === 'phase_start') {
        pendingTurnPause.current = null;
      } else if (
        (event.type === 'summon_figure' || event.type === 'play_card' || event.type === 'summoning_pass') &&
        !myPowersRef.current.includes(event.power)
      ) {
        pendingTurnPause.current = event.power;
      } else if (
        (event.type === 'summon_figure' || event.type === 'play_card' || event.type === 'summoning_pass') &&
        myPowersRef.current.includes(event.power)
      ) {
        pendingTurnPause.current = null;
      }

      if (nextState) {
        try {
          nextState = applyEvent(nextState, event);
          stateRef.current = nextState;
          stateUpdated = true;
        } catch (err) {
          console.error('[event] applyEvent failed, skipping:', event.type, err);
        }
      }

      for (const l of listeners.current) {
        try { l(event, stateRef.current); } catch (err) { console.error('[event] listener failed', err); }
      }

      const base = durationRef.current ? durationRef.current(event) : getEventDuration(event);
      const delay = hurryRef.current ? Math.round(base * 0.15) : base;
      if (delay > maxDelay) maxDelay = delay;
    }

    if (stateUpdated && nextState) setState(nextState);
    setEvents(prev => [...prev, ...stepEvents]);
    setLastEvent(stepEvents[stepEvents.length - 1]!);

    if (maxDelay > 0) {
      timerRef.current = setTimeout(processNext, maxDelay);
    } else {
      Promise.resolve().then(processNext);
    }
  }, []);

  const startProcessing = useCallback(() => {
    if (processing.current) return;
    processing.current = true;
    processNext();
  }, [processNext]);

  const handleEvent = useCallback((ev: StreamEvent) => {
    if (ev.type === 'history') {
      queue.current = [];
      sseBuffer.current = [];
      if (timerRef.current) clearTimeout(timerRef.current);
      processing.current = false;
      pausedRef.current = false;
      pauseReasonRef.current = null;
      setPauseReason(null);
      hadActivitySincePause.current = false;
      pendingTurnPause.current = null;

      setState(ev.state);
      stateRef.current = ev.state;
      setEvents(ev.events ?? []);
      setChat(ev.chat);
      setConn(true);
    } else if (ev.type === 'sync') {
      // Queue the authoritative state swap so it lands after any in-flight
      // animations play out — otherwise cross-round syncs (AI-only battle →
      // new summoning) snap past the intervening events.
      queue.current.push({ kind: 'sync', state: ev.state });
      startProcessing();
    } else if (ev.type === 'events') {
      // Skip events the client already has from the action response or from
      // an earlier batch (dedup on reconnect resume + action-response races).
      if (ev.seq !== undefined && ev.seq <= knownSeq.current) return;
      // Buffer for potential replay by syncAfterAction
      if (ev.seq !== undefined) {
        sseBuffer.current.push({ seq: ev.seq, events: ev.events });
        knownSeq.current = ev.seq;
      }
      for (const event of ev.events) queue.current.push({ kind: 'event', event });
      startProcessing();
    } else if (ev.type === 'chat') {
      setChat(prev => [...prev, ev.message]);
    }
  }, [startProcessing]);

  const resume = useCallback(() => {
    const wasAftermath = pauseReasonRef.current?.kind === 'aftermath';
    pausedRef.current = false;
    pauseReasonRef.current = null;
    if (wasAftermath) hadBattle.current = false;
    hadActivitySincePause.current = false;
    pendingTurnPause.current = null;
    setPauseReason(null);
    processNext();
  }, [processNext]);

  // If the user relaxes Pause mode while currently paused on a phase or turn
  // boundary, resume automatically so the game doesn't stay stuck.
  useEffect(() => {
    const mode = options?.pauseMode ?? 'off';
    const cur = pauseReasonRef.current;
    if (!cur) return;
    if (mode === 'off' && (cur.kind === 'phase' || cur.kind === 'turn')) {
      resume();
    } else if (mode === 'phase' && cur.kind === 'turn') {
      resume();
    }
  }, [options?.pauseMode, resume]);

  /** Called by GamePage after a successful action POST.
   *
   *  Routes the action's events through the animation queue so phase banners
   *  fire and the log populates in step with per-event animations. State
   *  evolves via `processNext` and converges to `actionState`.
   *
   *  Two races are handled:
   *  - **SSE-first** (the batch with `seq` is already in the buffer): the
   *    queue is the source of truth — processNext is mid-flight or paused
   *    at a phase boundary with the tail still pending. Do nothing; just
   *    advance `knownSeq` past every buffered seq and drop the buffer.
   *  - **HTTP-first**: the action's SSE batch hasn't arrived yet. Queue
   *    `actionEvents` so they animate on top of the current (pre-action)
   *    state, with a trailing `sync` to `actionState` as a safety net in
   *    case `applyEvent` skipped anything. */
  const syncAfterAction = useCallback((actionState: GameState, seq: number, actionEvents?: GameEvent[]) => {
    const sseBatchedThis = sseBuffer.current.some((b) => b.seq === seq);

    if (!sseBatchedThis && actionEvents && actionEvents.length > 0) {
      for (const event of actionEvents) queue.current.push({ kind: 'event', event });
      queue.current.push({ kind: 'sync', state: actionState });
    }

    // Advance knownSeq past the action seq and every buffered seq so future
    // SSE messages for those batches (shouldn't normally happen, but
    // harmless) are correctly skipped.
    const maxBufSeq = sseBuffer.current.reduce((m, b) => Math.max(m, b.seq), seq);
    knownSeq.current = maxBufSeq;
    sseBuffer.current = [];

    // Nudge the processor in case it was idle.
    if (!processing.current && queue.current.length > 0 && !pausedRef.current) {
      startProcessing();
    }
  }, [startProcessing]);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  useEffect(() => {
    setConn(false);
    queue.current = [];
    sseBuffer.current = [];
    if (timerRef.current) clearTimeout(timerRef.current);
    processing.current = false;
    knownSeq.current = 0;

    // On reconnect, resume from the highest seq we've seen so the server can
    // skip sending the full history again. Returns null on the first connect.
    const getSinceSeq = () => (knownSeq.current > 0 ? knownSeq.current : null);

    const cleanup = connectGameStream(gameId, handleEvent, getSinceSeq);
    return cleanup;
  }, [gameId, handleEvent]);

  const hurry = useCallback(() => {
    if (processing.current) hurryRef.current = true;
  }, []);

  const subscribe = useCallback((listener: EventListener) => {
    listeners.current.add(listener);
    return () => { listeners.current.delete(listener); };
  }, []);

  return { state, events, lastEvent, chat, connected, syncAfterAction, paused: pauseReason !== null, pauseReason, resume, subscribe, hurry };
}
