// Turn 状态机 —— 纯 reducer，不做 I/O
//
// 阶段对齐 Kimi Code / DeepSeek Harness：
//   created → starting → appending → stepStarting → requesting
//   → batching → acting → ending → continuing → stepStarting ...
//   → finishing → finished
// 旁路：aborting / steering

import type { TurnAction, TurnOutcome, TurnPhase, TurnState } from '../contracts.js'

const TRANSITIONS: Record<TurnPhase, readonly TurnPhase[]> = {
  created: ['starting', 'finished'],
  starting: ['appending', 'finishing', 'aborting', 'finished'],
  appending: ['stepStarting', 'finishing', 'aborting', 'finished'],
  stepStarting: ['requesting', 'finishing', 'aborting', 'steering', 'finished'],
  requesting: ['batching', 'ending', 'aborting', 'steering', 'finished'],
  batching: ['acting', 'aborting', 'finished'],
  acting: ['ending', 'aborting', 'finished'],
  ending: ['continuing', 'finishing', 'aborting', 'finished'],
  continuing: ['stepStarting', 'finishing', 'aborting', 'finished'],
  finishing: ['finished'],
  aborting: ['finished'],
  steering: ['finished'],
  finished: [],
}

export function createTurnState(turn = 1): TurnState {
  return { turn, step: 0, phase: 'created' }
}

export class InvalidTurnTransitionError extends Error {
  constructor(readonly from: TurnPhase, readonly to: TurnPhase) {
    super(`非法 Turn 状态迁移: ${from} → ${to}`)
    this.name = 'InvalidTurnTransitionError'
  }
}

export function canTransition(from: TurnPhase, to: TurnPhase): boolean {
  return TRANSITIONS[from].includes(to)
}

export function transition(state: TurnState, action: TurnAction): TurnState {
  const to = targetPhase(action)
  if (!canTransition(state.phase, to)) {
    throw new InvalidTurnTransitionError(state.phase, to)
  }

  const next: TurnState = { ...state, phase: to }

  if (action.type === 'stepStart') {
    next.step = state.step + 1
  }
  if (action.type === 'finish') {
    next.outcome = action.outcome
    next.reason = action.reason
  }
  if (action.type === 'abort') {
    next.outcome = 'aborted'
    next.reason = action.reason
  }

  return next
}

function targetPhase(action: TurnAction): TurnPhase {
  switch (action.type) {
    case 'start': return 'starting'
    case 'append': return 'appending'
    case 'stepStart': return 'stepStarting'
    case 'request': return 'requesting'
    case 'batch': return 'batching'
    case 'act': return 'acting'
    case 'end': return 'ending'
    case 'continue': return 'continuing'
    case 'finish': return 'finished'
    case 'abort': return 'aborting'
    case 'steer': return 'steering'
  }
}

/** 结束一个 Turn（直接进入 finished；保留 outcome/reason） */
export function finishTurn(state: TurnState, outcome: TurnOutcome, reason?: string): TurnState {
  return transition(state, { type: 'finish', outcome, reason })
}
