import { describe, expect, it } from 'vitest'
import { applySpecAction, applySpecHandback, applySpecReply, emptySpec, securityCriterion, versionSpec, type ReviewReceipt, type SpecDocument, type SpecState } from '../src/core/workflow-spec.ts'

const ctx = { ticketId: 't1', assignmentId: 'spec-1', issue: 'org/repo#1', proposer: 'Alice', at: '2026-01-01T00:00:00Z' }
const base: SpecDocument = { path: 'spec.md', scope: 'checkout', businessRules: 'fail on timeout', acceptanceCriteria: 'show error', content: 'Checkout design' }
const submit = (state: SpecState | undefined, document = base, review = false, change?: 'material' | 'editorial') => applySpecAction(state, ctx, { kind: 'spec.submit', rationale: 'Issue establishes checkout behavior.', document, review, change })
function receipt(state: SpecState, content: string): ReviewReceipt {
  const { ticketId, problemId, operationId, round, assignee, document } = state.rounds.at(-1)!.request
  const { fingerprint, ...fields } = document
  return { ticketId, problemId, operationId, round, assignee, sentFingerprint: fingerprint, receiptId: 'receipt-'+round, revision: 2, document: versionSpec({ ...fields, content }) }
}
describe('Spec collaboration', () => {
  it('hands the original ticket to development when scope and criteria are settled', () => {
    const final = submit(undefined)
    expect(final.outcome).toBe('develop'); expect(final.state.delivered?.acceptanceCriteria).toContain(securityCriterion); expect(final.state.rounds).toEqual([])
  })
  it('delivers the exact current approved document and refuses missing, pending or stale handbacks', () => {
    const waiting = submit(undefined,base,true).state
    const returned = receipt(waiting,base.content)
    const approved = applySpecHandback(waiting,ctx,returned).state
    const action = { kind:'spec.finalize-reviewed' as const, receiptId:returned.receiptId, fingerprint:returned.document.fingerprint, rationale:'Ready for development.' }
    const context = { ...ctx, returnedReceiptId:returned.receiptId }
    const final = applySpecAction(approved,context,action)
    expect(final.outcome).toBe('develop')
    expect(final.state.delivered).toEqual(returned.document)
    expect(final.state.rounds).toHaveLength(1)
    expect(final.inputs).toContain(returned.receiptId)
    expect(() => applySpecAction(waiting,context,action)).toThrow(/current returned review/)
    expect(() => applySpecAction(approved,ctx,action)).toThrow(/current returned review/)
    expect(() => applySpecAction(approved,context,{ ...action, fingerprint:'f'.repeat(64) })).toThrow(/current returned review/)
    const another = submit(approved,{ ...base, scope:'new scope' },true).state
    expect(() => applySpecAction(another,context,action)).toThrow(/current returned review/)
  })
  it('waits for the assigned proposer to answer this question in its original Issue and consumes the natural reply only once', () => {
    const waiting = applySpecAction(undefined, ctx, { kind: 'spec.ask', questionId: 'retry', rationale: 'Business choice', question: 'Retry or fail?' })
    expect(waiting.publicQuestion).toContain('@Alice'); expect(() => submit(waiting.state)).toThrow(/clarification/)
    const reply = { eventId: 'e2', author: 'alice', issue: ctx.issue, text: 'Retry once.', at: '2026-01-01T00:01:00Z', questionSentAt: '2026-01-01T00:00:30Z' }
    for (const overrides of [{ author:'bob' }, { issue:'org/repo#2' }, { text:'/answer stale yes' }, { text:'> Previous question\nRetry' }, { at:ctx.at }]) expect(applySpecReply(waiting.state, ctx, {...reply,...overrides}).outcome).toBe('ignored')
    const resolved = applySpecReply(waiting.state,ctx,reply)
    expect(resolved.outcome).toBe('resume'); expect(resolved.state.questions[0]?.answer?.text).toBe('Retry once.'); expect(applySpecReply(resolved.state,ctx,reply).outcome).toBe('ignored')
  })
  it('publishes an ordinary business question without its private rationale, agent-selected identifier or embedded sensitive material', () => {
    const privateRationale = 'Details at https://logs.internal/r/43 and /var/log/worker.'
    const ask = (question: string) => applySpecAction(undefined,ctx,{ kind:'spec.ask',questionId:'private-case-id',question,rationale:privateRationale })
    const transition = ask('超时后应当重试一次，还是立即返回失败？')
    for (const ordinary of ['密码长度至少需要多少位？', 'Should access tokens expire after 30 minutes?', 'Retry on 429: once, twice, or until timeout?', 'Should the /login route return 401?', 'What is the retention period for logs?']) expect(ask(ordinary).publicQuestion).toContain(ordinary)
    expect(transition.rationale).toBe(privateRationale)
    expect(transition.publicQuestion).toContain('超时后应当重试一次，还是立即返回失败？')
    expect(transition.publicQuestion).not.toMatch(/logs|var|private-case/)
    const publicId = /\/answer ([a-f0-9]{12})/.exec(transition.publicQuestion!)![1]
    expect(applySpecReply(transition.state,ctx,{eventId:'reply',author:'alice',issue:ctx.issue,text:`/answer ${publicId} Retry once.`}).outcome).toBe('resume')
    for (const question of ['Can you check https://logs.internal/r/43?', 'Use 10.0.0.7?', 'Should logs.internal retry?', 'Use /var/log/review?', 'Use Bearer secrethere?', 'Use ghp_examplecredential?', 'Password: demoCredential?', '令牌：demoCredential?', 'Traceback follows. Retry once?']) {
      expect(() => ask(question)).toThrow(/public business question/)
    }
  })
  it.each(['scope','businessRules','acceptanceCriteria'] as const)('compares material %s edits to the delivered Spec then to the actual reviewed revision in one problem', key => {
    const final = submit(undefined)
    const first = submit(final.state,{ ...base, [key]: 'retry once' })
    expect(first.outcome).toBe('wait'); expect(first.state.rounds[0]!.request.baseline).toEqual(final.state.delivered)
    const approved = applySpecHandback(first.state,ctx,receipt(first.state,'Reviewer edited the document.'))
    const updated = submit(approved.state, { ...base, [key]:'retry twice' })
    expect(updated.state.rounds[1]!.request.problemId).toBe(first.state.rounds[0]!.request.problemId)
    expect(updated.state.rounds[1]!.request.baseline?.content).toBe('Reviewer edited the document.')
    const edited = submit(final.state,{...base, content:'Better punctuation.'},false,'editorial')
    expect(edited.outcome).toBe('develop'); expect(edited.inputs).toContain(final.state.delivered!.fingerprint)
  })
  it('rejects forged bindings, retains late history and never reopens a consumed receipt', () => {
    const first = submit(emptySpec(),base,true), second = submit(first.state,{ ...base, scope:'extended scope' },true)
    const old = receipt(first.state,'Old edit'), current = receipt(second.state,'Current edit')
    expect(applySpecHandback(second.state,ctx,{ ...current, assignee:'bob' }).state).toBe(second.state)
    const late = applySpecHandback(second.state,ctx,old)
    expect(late.state.rounds[0]?.receipt).toEqual(old); expect(late.state.pending).toEqual(second.state.pending)
    const done = applySpecHandback(late.state,ctx,current)
    expect(done.outcome).toBe('resume'); expect(done.state.reviewed?.content).toBe('Current edit')
    expect(applySpecHandback(done.state,ctx,current).outcome).toBe('ignored')
  })
})
