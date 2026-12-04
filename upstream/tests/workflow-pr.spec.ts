import { describe, expect, it } from 'vitest'
import { applyPrAction, applyPrReceipt, newPrState, observeWorkflowPull, type PrContext, type PrState, type PrAction } from '../src/workflow/pr.ts'
import type { GithubReceipt, PullFact } from '../src/workflow/github.ts'

const v1 = '1'.repeat(64), v2 = '2'.repeat(64), sha = 'a'.repeat(40), nextSha = 'b'.repeat(40)
const initial: PullFact = { number: 8, repository: 'team/repo', headRepository: 'team/repo', branch: 'agent/subject',
  author: 'worker-bot', sha, state: 'open' }
const ctx: PrContext = { ticketId: 't1', repository: 'team/repo', issue: 7, bot: 'worker-bot', branch: 'agent/subject',
  specVersion: v1, eventId: 'e1', actor: 'worker-bot', assignmentId: 'a1', at: '2030-01-01T01:00:00Z', maintainerLogin: 'alice' }
const good = { status: 'pass' as const, detail: 'internal http://private/log. Credential: DO-NOT-PUBLISH' }
const checks = { cases: good, code: good, security: { ...good, introducedSevere: false } }
const review = (partial: Partial<Extract<PrAction, { kind: 'acceptance' }>> = {}): Extract<PrAction, { kind: 'acceptance' }> =>
  ({ kind: 'acceptance', sha, specVersion: v1, checks, ...partial })
const accepted = (state: PrState, action = review(), fact = initial, context = ctx) => applyPrAction(state, context, action, fact, 'acceptance')
function submitted(): PrState {
  const state = newPrState()
  expect(applyPrAction(state, ctx, { kind: 'development', specVersion: v1, number: 8 }, initial, 'development').step).toBe('acceptance')
  return state
}
function receipt(state: PrState, purpose: 'review' | 'related-issue', fact = initial, context = ctx) {
  const effect = state.effects.findLast(row => row.purpose === purpose)!
  const number = effect.action.kind === 'issue' ? 10 : effect.action.number
  const remote: GithubReceipt = { repository: ctx.repository, number, id: 333, url: `https://github.com/team/repo/issues/${number}` }
  return applyPrReceipt(state, context, effect.id, remote, fact)
}
const linked = (blocking: boolean): Extract<PrAction, { kind: 'linked-issue' }> => ({ kind: 'linked-issue', finding: 'config-validation',
  specVersion: v1, basis: 'Internal finding http://internal/findings/71', blocking, introducedSevere: false, owner: 'user', assignee: 'bob' })
const classify = (state: PrState, blocking: boolean) => applyPrAction(state, ctx, linked(blocking), undefined, 'main')
const disposition = (state: PrState, status: 'suspended' | 'resolved' | 'clarification', actor = 'bob') =>
  applyPrAction(state, { ...ctx, actor }, { kind: 'linked-status', finding: 'config-validation', number: 10, status, detail: 'Disposition.' }, undefined, 'human')

describe('original PR development and independent acceptance', () => {
  it('refuses substitution of the PR, fork, author, branch, role, expired Spec, and an unchanged implementation repair', () => {
    const state = submitted()
    const dev = (fact: PullFact, role: 'spec' | 'development' = 'development', version = v1) =>
      applyPrAction(state, ctx, { kind: 'development', specVersion: version, number: fact.number }, fact, role)
    for (const change of [{ number: 99 }, { headRepository: 'fork/repo' }, { author: 'other' }, { branch: 'feature/other' }])
      expect(() => dev({ ...initial, ...change })).toThrow()
    expect(() => dev(initial, 'spec')).toThrow()
    expect(() => dev(initial, 'development', v2)).toThrow()
    expect(accepted(state, review({ checks: { ...checks, cases: { ...good, status: 'fail' } } })).step).toBe('development')
    expect(() => dev(initial)).toThrow(/Push/)
    expect(dev({ ...initial, sha: nextSha }).step).toBe('acceptance')
    expect(state.pull).toMatchObject({ number: 8, branch: ctx.branch, sha: nextSha })
  })
  it('publishes a redacted per-check explanation and waits for its exact receipt before awaiting merge', () => {
    const state = submitted()
    expect(accepted(state).step).toBe('waiting')
    const report = state.reports[0]!
    expect(report).toMatchObject({ sha, specVersion: v1, assignmentId: 'a1', checks })
    const action = state.effects[0]!.action
    expect(action).toMatchObject({ kind: 'review', sha, number: 8 })
    for (const token of [sha, v1, 'Acceptance cases', 'Code review', 'Security review']) expect(action.text).toContain(token)
    expect(action.text).not.toMatch(/internal|DO-NOT-PUBLISH/)
    expect(receipt(state, 'review').step).toBe('awaiting-merge')
    expect(receipt(state, 'review').step).toBeUndefined()
  })
  it('keeps old receipts historical when either the Spec or PR moves during publication', () => {
    const state = submitted()
    accepted(state)
    expect(receipt(state, 'review', initial, { ...ctx, specVersion: v2 }).step).toBeUndefined()
    const concurrent = submitted()
    accepted(concurrent)
    expect(receipt(concurrent, 'review', { ...initial, sha: nextSha }).step).toBe('acceptance')
    expect(() => accepted(concurrent, review(), { ...initial, sha: nextSha })).toThrow(/expired/)
  })
  it('routes a business-rule conflict to design and blocks a severe introduced defect even when cases passed', () => {
    const state = submitted()
    expect(accepted(state, review({ failure: 'spec', checks: { ...checks, code: { ...good, status: 'fail' } } })).step).toBe('design')
    const severe = submitted()
    expect(accepted(severe, review({ failure: 'spec', checks: { ...checks, security: { ...good, introducedSevere: true } } })).step).toBe('development')
    expect(receipt(severe, 'review').step).toBeUndefined()
  })
  it.each(['direct', 'issue'] as const)('repairs unavailable tools via %s then independently retests the same target', route => {
    const state = submitted()
    expect(accepted(state, review({ repair: route, checks: { cases: good, code: good } })).step).toBe(route === 'issue' ? 'waiting' : 'repair')
    const first = state.reports[0]!
    expect(first.outcome).toBe('incomplete')
    expect(state.effects.some(e => e.action.kind === 'comment' && e.action.number === 7 && e.action.text.includes('已挂起'))).toBe(true)
    if (route === 'issue') {
      expect(state.effects.find(e => e.purpose === 'related-issue')?.action.text).toContain('#7')
      expect(receipt(state, 'related-issue').step).toBe('repair')
      expect(state.effects.some(e => e.purpose === 'notice' && e.action.text.includes('#10'))).toBe(true)
    }
    const repaired = { ...ctx, eventId: 'returned', assignmentId: 'repair1' }
    expect(applyPrAction(state, repaired, { kind: 'repair', detail: 'Tool restored' }, initial, 'repair').step).toBe('acceptance')
    expect(state.reports).toHaveLength(1)
    expect(accepted(state, review({ checks: { security: checks.security } }), initial, { ...ctx, eventId: 'retested', assignmentId: 'a2' }).step).toBe('waiting')
    expect(state.reports.at(-1)).toMatchObject({ outcome: 'passed', checks })
    expect(state.effects.some(e => e.purpose === 'notice' && e.action.text.includes('复验通过'))).toBe(true)
    expect(receipt(state, 'review').step).toBe('awaiting-merge')
  })
  it.each(['head', 'spec'] as const)('invalidates all reusable checks after a %s change during repair', changed => {
    const state = submitted()
    accepted(state, review({ checks: { cases: good, code: good } }))
    const fact = { ...initial, sha: changed === 'head' ? nextSha : sha }
    const context = { ...ctx, specVersion: changed === 'spec' ? v2 : v1, eventId: 'retest', assignmentId: 'a2' }
    applyPrAction(state, context, { kind: 'repair', detail: 'Recovered.' }, fact, 'repair')
    accepted(state, review({ sha: fact.sha, specVersion: context.specVersion, checks: { security: checks.security } }), fact, context)
    expect(state.reports.at(-1)).toMatchObject({ outcome: 'incomplete', checks: { security: checks.security } })
    expect(state.reports.at(-1)!.checks.cases).toBeUndefined()
  })
  it('keeps the original Issue and PR updated when repair exposes a failing security check', () => {
    const state = submitted()
    accepted(state, review({ checks: { cases: good, code: good } }))
    applyPrAction(state, ctx, { kind: 'repair', detail: 'Recovered.' }, initial, 'repair')
    expect(accepted(state, review({ checks: { security: { ...good, introducedSevere: true } } }), initial, { ...ctx, eventId: 'r2' }).step).toBe('development')
    expect(state.effects.some(e => e.action.kind === 'comment' && e.action.text.includes('复验未通过'))).toBe(true)
    expect(state.effects.filter(e => e.action.kind === 'review')).toHaveLength(2)
  })
})

describe('related Issue and repository facts', () => {
  it.each([true, false])('classifies a suspended or clarification issue for the current Spec (blocking=%s)', blocking => {
    const state = submitted()
    classify(state, blocking)
    classify(state, blocking)
    expect(state.effects.filter(e => e.purpose === 'related-issue')).toHaveLength(1)
    expect(() => disposition(state, 'suspended')).toThrow(/receipt/)
    receipt(state, 'related-issue')
    expect(() => disposition(state, 'suspended', 'stranger')).toThrow(/assignee/)
    disposition(state, 'clarification')
    disposition(state, 'suspended')
    accepted(state)
    expect(state.reports.at(-1)!.outcome).toBe(blocking ? 'blocked' : 'passed')
    expect(receipt(state, 'review').step).toBe(blocking ? undefined : 'awaiting-merge')
    if (blocking) {
      expect(disposition(state, 'resolved').step).toBe('acceptance')
      accepted(state, review(), initial, { ...ctx, eventId: 'r2' })
      expect(receipt(state, 'review').step).toBe('awaiting-merge')
    }
  })
  it('withdraws awaiting-merge immediately when a new blocking finding invalidates the current pass', () => {
    const state = submitted()
    accepted(state)
    expect(receipt(state, 'review').step).toBe('awaiting-merge')
    expect(classify(state, true).step).toBe('waiting')
    expect(state.reports.at(-1)?.invalidated).toBe(true)
    receipt(state, 'related-issue')
    expect(disposition(state, 'resolved').step).toBe('acceptance')
    expect(observeWorkflowPull(state, ctx, { ...initial, state: 'merged' }).step).toBe('acceptance')
  })
  it('escalates an existing independent finding under the same Spec on new severe evidence and reuses its original Issue', () => {
    const state = submitted()
    classify(state, false)
    receipt(state, 'related-issue')
    accepted(state)
    expect(receipt(state, 'review').step).toBe('awaiting-merge')
    const escalation = { ...linked(false), basis: 'A new internal audit confirmed a credential leak.', introducedSevere: true }
    expect(applyPrAction(state, ctx, escalation, undefined, 'main').step).toBe('waiting')
    expect(applyPrAction(state, ctx, escalation, undefined, 'main').step).toBeUndefined()
    expect(state.issues).toHaveLength(1)
    expect(state.issues[0]).toMatchObject({ revision: 1, blocking: true, introducedSevere: true })
    expect(state.effects.filter(e => e.purpose === 'related-issue')).toHaveLength(1)
    expect(state.effects.filter(e => e.action.kind === 'comment' && e.action.number === 10)).toHaveLength(1)
  })
  it('records actual closed-unmerged and merged states separately from acceptance', () => {
    const closed = submitted()
    expect(observeWorkflowPull(closed, ctx, { ...initial, state: 'closed' }).step).toBe('closed')
    expect(closed.mergeFollowup).toBeUndefined()
    const ready = submitted()
    accepted(ready)
    receipt(ready, 'review')
    expect(observeWorkflowPull(ready, ctx, { ...initial, state: 'merged' }).step).toBe('merged')
    expect(ready.mergeFollowup).toBeUndefined()
  })
  it.each(['post-check', 'risk'] as const)('tracks an early merge through %s without rewriting old reports', end => {
    const state = submitted()
    accepted(state)
    receipt(state, 'review')
    const merged: PullFact = { ...initial, sha: nextSha, state: 'merged' }
    expect(observeWorkflowPull(state, ctx, merged).step).toBe('acceptance')
    expect(observeWorkflowPull(state, ctx, merged).step).toBeUndefined()
    expect(state.effects.filter(e => e.action.text.includes('@alice'))).toHaveLength(1)
    expect(state.mergeFollowup?.status).toBe('pending')
    if (end === 'post-check') {
      accepted(state, review({ sha: nextSha }), merged, { ...ctx, assignmentId: 'a3' })
      expect(receipt(state, 'review', merged).step).toBe('merged')
      expect(state.mergeFollowup?.status).toBe('verified')
    } else {
      const action = { kind: 'accept-risk' as const, sha: nextSha, detail: 'Reviewed outstanding risk and owner.' }
      expect(() => applyPrAction(state, ctx, action, undefined, 'human')).toThrow()
      expect(() => applyPrAction(state, { ...ctx, maintainer: true }, { ...action, sha }, undefined, 'human')).toThrow()
      expect(applyPrAction(state, { ...ctx, maintainer: true, actor: 'alice' }, action, undefined, 'human').step).toBe('merged')
      expect(state.mergeFollowup).toMatchObject({ status: 'risk-accepted', actor: 'alice', sha: nextSha, detail: action.detail })
      expect(state.reports).toHaveLength(1)
    }
  })
})
