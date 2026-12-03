import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { createInitialState } from '@ruin/engine';
import type { GameState, GameEvent } from '@ruin/engine';
import type { StreamEvent } from '../../api/sse.js';

// ── Mock the SSE module so tests drive event delivery directly ───────────────
let deliver: ((e: StreamEvent) => void) | null = null;
let cleanupCalled = false;

vi.mock('../../api/sse.js', () => ({
  connectGameStream: (
    _gameId: string,
    onEvent: (e: StreamEvent) => void,
  ): (() => void) => {
    deliver = onEvent;
    cleanupCalled = false;
    return () => { cleanupCalled = true; deliver = null; };
  },
}));

// Import after mock so the hook resolves to the mocked module.
import { useGameStream } from '../useGameStream.js';

// ── Tiny helpers ─────────────────────────────────────────────────────────────

/** A stand-in for a real GameState. The hook only passes it through to
 *  setState; the engine's applyEvent will throw on these synthetic events,
 *  but the hook catches and logs the event anyway. */
const fakeState = (): GameState => ({} as unknown as GameState);

/** Build a battle-kill event (counts as a normal log entry). */
const evKill = (id = 'gormen_warrior_2'): GameEvent => ({
  type: 'battle_kill',
  regionId: 'toscavar',
  attacker: 'xarm',
  targetPower: 'gormen',
  targetClass: 'warrior',
  targetId: id,
});

const evRegionStart = (): GameEvent => ({
  type: 'battle_region_start',
  regionId: 'toscavar',
});

const evPhase = (phase: GameState['phase']): GameEvent => ({
  type: 'phase_start',
  phase,
  round: 1,
});

const evCorruptionPlacement = (): GameEvent => ({
  type: 'corruption_placement',
  regionId: 'toscavar',
  power: 'lasha',
  tokens: 1,
});

beforeEach(() => {
  vi.useFakeTimers();
  deliver = null;
  cleanupCalled = false;
});

afterEach(() => {
  vi.useRealTimers();
});

// ─────────────────────────────────────────────────────────────────────────────

describe('useGameStream.syncAfterAction', () => {
  test('HTTP-first: action events animate through the queue into the log', () => {
    const { result } = renderHook(() => useGameStream('g1'));
    act(() => deliver!({ type: 'history', state: fakeState(), events: [], chat: [] }));

    const actionEvents = [evKill(), evKill('gormen_warrior_3')];
    act(() => result.current.syncAfterAction(fakeState(), 5, actionEvents));
    // processNext runs on timers; advance to let the queue drain.
    act(() => { vi.advanceTimersByTime(10000); });

    expect(result.current.events.map((e) => e.type))
      .toEqual(['battle_kill', 'battle_kill']);
  });

  test('HTTP-first: cross-phase batch still pauses at corruption', () => {
    // This is the scenario the user reported: the action returned a batch
    // spanning battle → corruption → end → world in one response. Routing
    // the events through the animation queue (instead of log-appending)
    // lets the corruption pause banner still fire.
    const { result } = renderHook(() => useGameStream('g1'));
    act(() => deliver!({ type: 'history', state: fakeState(), events: [], chat: [] }));

    const batch: GameEvent[] = [
      evRegionStart(),           // hadBattle=true
      evKill('k1'),
      evPhase('corruption'),     // processNext should pause here
      evCorruptionPlacement(),
      evPhase('end'),
    ];
    act(() => result.current.syncAfterAction(fakeState(), 10, batch));
    act(() => { vi.advanceTimersByTime(10000); });

    // Battle events processed; queue paused before the corruption phase.
    expect(result.current.events.map((e) => e.type))
      .toEqual(['battle_region_start', 'battle_kill']);
    expect(result.current.paused).toBe(true);

    // User clicks Continue → queue drains the rest.
    act(() => { result.current.resume(); });
    act(() => { vi.advanceTimersByTime(10000); });
    expect(result.current.events.map((e) => e.type)).toEqual([
      'battle_region_start', 'battle_kill',
      'phase_start', 'corruption_placement', 'phase_start',
    ]);
  });

  test('SSE-first fully processed: syncAfterAction is a no-op (no duplicates)', () => {
    const { result } = renderHook(() => useGameStream('g1'));
    act(() => deliver!({ type: 'history', state: fakeState(), events: [], chat: [] }));

    const events = [evKill(), evKill('gormen_warrior_3')];
    act(() => deliver!({ type: 'events', events, seq: 5 }));
    act(() => { vi.advanceTimersByTime(10000); });

    expect(result.current.events.map((e) => e.type)).toEqual(['battle_kill', 'battle_kill']);

    // HTTP response arrives with the same batch + seq. syncAfterAction
    // detects sseBuffer has seq=5 and skips the queueing path; no dupes.
    act(() => result.current.syncAfterAction(fakeState(), 5, events));
    act(() => { vi.advanceTimersByTime(10000); });
    expect(result.current.events.map((e) => e.type)).toEqual(['battle_kill', 'battle_kill']);
  });

  test('REGRESSION: SSE-first paused at corruption, HTTP arrives — no duplicates, tail still animates on resume', () => {
    const { result } = renderHook(() => useGameStream('g1'));
    act(() => deliver!({ type: 'history', state: fakeState(), events: [], chat: [] }));

    const batch: GameEvent[] = [
      evRegionStart(),
      evKill(),
      evPhase('corruption'),
      evCorruptionPlacement(),
      evCorruptionPlacement(),
      evPhase('end'),
    ];
    act(() => deliver!({ type: 'events', events: batch, seq: 10 }));
    act(() => { vi.advanceTimersByTime(10000); });

    expect(result.current.events.map((e) => e.type)).toEqual([
      'battle_region_start', 'battle_kill',
    ]);
    expect(result.current.paused).toBe(true);

    // HTTP response for the same batch. syncAfterAction should NOT re-queue
    // (queue already holds the unprocessed tail).
    act(() => result.current.syncAfterAction(fakeState(), 10, batch));
    // Before resume, state hasn't changed — still paused with same log.
    expect(result.current.events.map((e) => e.type)).toEqual([
      'battle_region_start', 'battle_kill',
    ]);

    // Resume; tail animates through the queue once.
    act(() => { result.current.resume(); });
    act(() => { vi.advanceTimersByTime(10000); });
    expect(result.current.events.map((e) => e.type)).toEqual([
      'battle_region_start', 'battle_kill',
      'phase_start', 'corruption_placement', 'corruption_placement', 'phase_start',
    ]);
  });

  test('REGRESSION: SSE action batch + ahead AI batch pre-HTTP — events logged exactly once', () => {
    // Server broadcasts the action's events (seq=N), then continueInBackground
    // broadcasts AI follow-up events (seq=M > N). Both arrive before the
    // HTTP response. Used to duplicate the AI chunk because drain-then-
    // requeue ran both paths.
    const { result } = renderHook(() => useGameStream('g1'));
    act(() => deliver!({ type: 'history', state: fakeState(), events: [], chat: [] }));

    const actionBatch: GameEvent[] = [
      evRegionStart(),
      evKill('kill_a'),
      evPhase('corruption'),
      evCorruptionPlacement(),
    ];
    const aiBatch: GameEvent[] = [
      evKill('ai_kill_1'),
      evKill('ai_kill_2'),
    ];
    act(() => deliver!({ type: 'events', events: actionBatch, seq: 10 }));
    act(() => deliver!({ type: 'events', events: aiBatch, seq: 20 }));
    act(() => { vi.advanceTimersByTime(10000); });

    expect(result.current.events.map((e) => e.type)).toEqual([
      'battle_region_start', 'battle_kill',
    ]);
    expect(result.current.paused).toBe(true);

    // HTTP arrives with the action seq=10. With sseBatchedThis=true it must
    // be a no-op — don't re-queue ahead batches.
    act(() => result.current.syncAfterAction(fakeState(), 10, actionBatch));
    act(() => { result.current.resume(); });
    act(() => { vi.advanceTimersByTime(10000); });

    expect(result.current.events.map((e) => e.type)).toEqual([
      'battle_region_start', 'battle_kill',
      'phase_start', 'corruption_placement',
      'battle_kill', 'battle_kill',
    ]);
    const aiKills = result.current.events
      .filter((e) => e.type === 'battle_kill' && (e as { targetId: string }).targetId.startsWith('ai_kill_'));
    expect(aiKills.map((e) => (e as { targetId: string }).targetId))
      .toEqual(['ai_kill_1', 'ai_kill_2']);
  });

  test('REGRESSION: own Teleport commit coalesces play_card + card_effect without reverting figure position', () => {
    const base = createInitialState({
      gameId: 'g1',
      activePowers: ['xarm', 'gormen', 'tenzen', 'lasha'],
      playerTypes: { xarm: 'ai', gormen: 'ai', tenzen: 'human', lasha: 'ai' },
      seed: 1,
    });
    const tenzen = base.powers.tenzen!;
    const cultist = tenzen.followers.find((f) => f.class === 'cultist')!;
    const initial: GameState = {
      ...base,
      phase: 'summoning',
      pendingAction: { waitingFor: 'tenzen', actionKind: 'summoning_action', context: {} },
      powers: {
        ...base.powers,
        tenzen: {
          ...tenzen,
          hand: ['tenzen_teleport'],
          followers: tenzen.followers.map((f) =>
            f.id === cultist.id ? { ...f, regionId: 'mittelreich' } : f,
          ),
        },
      },
    };

    const { result } = renderHook(() => useGameStream('g1', { myPowers: ['tenzen'] }));
    act(() => deliver!({ type: 'history', state: initial, events: [], chat: [] }));

    const batch: GameEvent[] = [
      { type: 'action_applied', actionCount: 1 },
      { type: 'play_card', power: 'tenzen', cardId: 'tenzen_teleport', cardName: 'Teleport', toRegion: 'mittelreich', slotIndex: 0, cost: 1 },
      { type: 'awaiting_action', power: 'tenzen', actionKind: 'card_on_play_choice', context: { cardId: 'tenzen_teleport', regionId: 'mittelreich' }, description: 'choose' },
      { type: 'action_applied', actionCount: 2 },
      { type: 'card_effect', subtype: 'teleport', power: 'tenzen', targetPower: 'tenzen', followerId: cultist.id, followerClass: 'cultist', fromRegion: 'mittelreich', toRegion: 'normagne' },
      { type: 'awaiting_action', power: 'lasha', actionKind: 'summoning_action', context: {}, description: 'lasha turn' },
    ];

    // Before any timer fires, state must already reflect BOTH the played card
    // and the teleported figure (never paused in the half-applied pre-teleport state).
    act(() => result.current.syncAfterAction(initial, 3, batch));
    const moved = result.current.state!.powers.tenzen!.followers.find((f) => f.id === cultist.id)!;
    expect(moved.regionId).toBe('normagne');
    expect(result.current.state!.regions.mittelreich!.chaosCards[0]?.cardId).toBe('tenzen_teleport');
    // Next player's turn still waits for the pacing timer.
    expect(result.current.state!.pendingAction).toBeNull();

    act(() => { vi.advanceTimersByTime(2000); });
    expect(result.current.state!.pendingAction?.waitingFor).toBe('lasha');
  });

  test('opponent Teleport still paces play_card before teleport effect', () => {
    const base = createInitialState({
      gameId: 'g1',
      activePowers: ['xarm', 'gormen', 'tenzen', 'lasha'],
      playerTypes: { xarm: 'human', gormen: 'ai', tenzen: 'ai', lasha: 'ai' },
      seed: 1,
    });
    const tenzen = base.powers.tenzen!;
    const cultist = tenzen.followers.find((f) => f.class === 'cultist')!;
    const initial: GameState = {
      ...base,
      phase: 'summoning',
      powers: {
        ...base.powers,
        tenzen: {
          ...tenzen,
          hand: ['tenzen_teleport'],
          followers: tenzen.followers.map((f) =>
            f.id === cultist.id ? { ...f, regionId: 'mittelreich' } : f,
          ),
        },
      },
    };

    const { result } = renderHook(() => useGameStream('g1', { myPowers: ['xarm'] }));
    act(() => deliver!({ type: 'history', state: initial, events: [], chat: [] }));

    const batch: GameEvent[] = [
      { type: 'action_applied', actionCount: 1 },
      { type: 'play_card', power: 'tenzen', cardId: 'tenzen_teleport', cardName: 'Teleport', toRegion: 'mittelreich', slotIndex: 0, cost: 1 },
      { type: 'card_effect', subtype: 'teleport', power: 'tenzen', targetPower: 'tenzen', followerId: cultist.id, followerClass: 'cultist', fromRegion: 'mittelreich', toRegion: 'normagne' },
    ];

    act(() => deliver!({ type: 'events', events: batch, seq: 3 }));
    // Card is on the table, but figure has not teleported yet until play_card finishes pacing.
    expect(result.current.state!.regions.mittelreich!.chaosCards[0]?.cardId).toBe('tenzen_teleport');
    expect(result.current.state!.powers.tenzen!.followers.find((f) => f.id === cultist.id)!.regionId).toBe('mittelreich');

    act(() => { vi.advanceTimersByTime(1000); });
    expect(result.current.state!.powers.tenzen!.followers.find((f) => f.id === cultist.id)!.regionId).toBe('normagne');
  });

  test('pauseMode="phase" pauses before each phase_start after activity and resumes cleanly', async () => {
    const { result } = renderHook(() => useGameStream('g1', { pauseMode: 'phase' }));
    act(() => deliver!({ type: 'history', state: fakeState(), events: [], chat: [] }));

    const batch: GameEvent[] = [
      evPhase('corruption'),
      evCorruptionPlacement(),
      evPhase('end'),
      { type: 'dial_vp', power: 'xarm', vp: 4 },
      { type: 'round_start', round: 2 },
      { type: 'phase_start', phase: 'world', round: 2 },
    ];
    act(() => deliver!({ type: 'events', events: batch, seq: 10 }));
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); });

    // Paused before End phase after corruption activity.
    expect(result.current.paused).toBe(true);
    expect(result.current.pauseReason).toEqual({ kind: 'phase', nextPhase: 'end', round: 1 });
    expect(result.current.events.map((e) => e.type)).toEqual(['phase_start', 'corruption_placement']);

    // Resume → processes End phase, then pauses before Round 2 world phase.
    act(() => result.current.resume());
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
    expect(result.current.paused).toBe(true);
    expect(result.current.pauseReason).toEqual({ kind: 'phase', nextPhase: 'world', round: 2 });

    // Resume → finishes queue.
    act(() => result.current.resume());
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
    expect(result.current.paused).toBe(false);
    expect(result.current.pauseReason).toBeNull();
  });

  test('pauseMode="turn" pauses after opponent turns but hands directly to local player turn', async () => {
    const base = createInitialState({
      gameId: 'g1',
      activePowers: ['xarm', 'gormen', 'tenzen', 'lasha'],
      playerTypes: { xarm: 'ai', gormen: 'ai', tenzen: 'human', lasha: 'ai' },
      seed: 1,
    });
    const xarmFig = base.powers.xarm!.followers[0]!;
    const gormenFig = base.powers.gormen!.followers[0]!;
    const initial: GameState = { ...base, phase: 'summoning' };

    const { result, rerender } = renderHook(
      ({ pauseMode }: { pauseMode: 'off' | 'phase' | 'turn' }) =>
        useGameStream('g1', { myPowers: ['tenzen'], pauseMode }),
      { initialProps: { pauseMode: 'turn' as 'off' | 'phase' | 'turn' } },
    );
    act(() => deliver!({ type: 'history', state: initial, events: [], chat: [] }));

    const batch: GameEvent[] = [
      { type: 'action_applied', actionCount: 1 },
      { type: 'summon_figure', power: 'xarm', followerId: xarmFig.id, followerClass: xarmFig.class, fromRegion: null, toRegion: 'norrsund', cost: 1 },
      { type: 'awaiting_action', power: 'gormen', actionKind: 'summoning_action', context: {}, description: 'gormen' },
      { type: 'action_applied', actionCount: 2 },
      { type: 'summon_figure', power: 'gormen', followerId: gormenFig.id, followerClass: gormenFig.class, fromRegion: null, toRegion: 'talvimaa', cost: 1 },
      { type: 'awaiting_action', power: 'tenzen', actionKind: 'summoning_action', context: {}, description: 'tenzen' },
    ];
    act(() => deliver!({ type: 'events', events: batch, seq: 10 }));
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); });

    // Paused after Xarm's turn, before Gormen acts.
    expect(result.current.paused).toBe(true);
    expect(result.current.pauseReason).toEqual({ kind: 'turn', power: 'xarm' });
    expect(result.current.state!.powers.gormen!.followers.find((f) => f.id === gormenFig.id)!.regionId).toBeNull();

    // Resume → Gormen acts, then hands straight to Tenzen (local player) without a redundant pause.
    act(() => result.current.resume());
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
    expect(result.current.paused).toBe(false);
    expect(result.current.state!.powers.gormen!.followers.find((f) => f.id === gormenFig.id)!.regionId).toBe('talvimaa');
    expect(result.current.state!.pendingAction?.waitingFor).toBe('tenzen');

    // Switching pauseMode to 'off' while paused on a turn auto-resumes.
    const batch2: GameEvent[] = [
      { type: 'summoning_pass', power: 'lasha' },
      { type: 'awaiting_action', power: 'xarm', actionKind: 'summoning_action', context: {}, description: 'xarm' },
    ];
    act(() => deliver!({ type: 'events', events: batch2, seq: 11 }));
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
    expect(result.current.pauseReason).toEqual({ kind: 'turn', power: 'lasha' });

    rerender({ pauseMode: 'off' });
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
    expect(result.current.paused).toBe(false);
    expect(result.current.state!.pendingAction?.waitingFor).toBe('xarm');
  });

  test('cleanup runs when the hook unmounts', () => {
    const { unmount } = renderHook(() => useGameStream('g1'));
    expect(cleanupCalled).toBe(false);
    unmount();
    expect(cleanupCalled).toBe(true);
  });
});
