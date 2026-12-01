import { describe, it, expect } from 'vitest'
import {
  InvalidTurnTransitionError,
  canTransition,
  createTurnState,
  finishTurn,
  transition,
} from '../../../src/runtime/loop/turn-machine.js'

describe('Turn 状态机', () => {
  it('完整 happy path', () => {
    let state = createTurnState()
    state = transition(state, { type: 'start' })
    state = transition(state, { type: 'append' })
    state = transition(state, { type: 'stepStart' })
    expect(state.step).toBe(1)
    state = transition(state, { type: 'request' })
    state = transition(state, { type: 'batch' })
    state = transition(state, { type: 'act' })
    state = transition(state, { type: 'end' })
    state = transition(state, { type: 'continue' })
    state = transition(state, { type: 'stepStart' })
    expect(state.step).toBe(2)
    state = transition(state, { type: 'request' })
    state = transition(state, { type: 'end' })
    state = finishTurn(state, 'done')

    expect(state.phase).toBe('finished')
    expect(state.outcome).toBe('done')
  })

  it('无工具路径：request → end → finish', () => {
    let state = createTurnState()
    state = transition(state, { type: 'start' })
    state = transition(state, { type: 'append' })
    state = transition(state, { type: 'stepStart' })
    state = transition(state, { type: 'request' })
    state = transition(state, { type: 'end' })
    state = transition(state, { type: 'finish', outcome: 'done' })
    expect(state.phase).toBe('finished')
    expect(state.outcome).toBe('done')
  })

  it('abort：requesting → aborting → finished', () => {
    let state = createTurnState()
    state = transition(state, { type: 'start' })
    state = transition(state, { type: 'append' })
    state = transition(state, { type: 'stepStart' })
    state = transition(state, { type: 'request' })
    state = transition(state, { type: 'abort', reason: 'user' })
    expect(state.phase).toBe('aborting')
    expect(state.outcome).toBe('aborted')
    state = transition(state, { type: 'finish', outcome: 'aborted', reason: 'user' })
    expect(state.phase).toBe('finished')
  })

  it('steer：requesting → steering → finished', () => {
    let state = createTurnState()
    state = transition(state, { type: 'start' })
    state = transition(state, { type: 'append' })
    state = transition(state, { type: 'stepStart' })
    state = transition(state, { type: 'request' })
    state = transition(state, { type: 'steer' })
    expect(state.phase).toBe('steering')
    state = transition(state, { type: 'finish', outcome: 'done', reason: 'steered' })
    expect(state.phase).toBe('finished')
    expect(state.reason).toBe('steered')
  })

  it('非法迁移抛错', () => {
    const state = createTurnState()
    expect(() => transition(state, { type: 'request' })).toThrow(InvalidTurnTransitionError)
    expect(canTransition('created', 'requesting')).toBe(false)
    expect(canTransition('created', 'starting')).toBe(true)
  })

  it('finished 后不能继续迁移', () => {
    const finished = finishTurn(createTurnState(), 'done')
    expect(finished.phase).toBe('finished')
    expect(() => transition(finished, { type: 'start' })).toThrow(InvalidTurnTransitionError)
  })
})
