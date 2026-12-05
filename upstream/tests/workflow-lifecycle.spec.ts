import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { WorkflowRuntime } from '../src/app/workflow-runtime.ts'
import { Engine, type EngineOptions, type Ticket } from '../src/core/index.ts'
import { issueTrigger, commentTrigger } from '../src/sources/github-trigger.ts'
import { roleDirectory, roleSession, prepareAcceptance, requiredSkills, verifySkills } from '../src/executor/workflow-role.ts'
import { workflowSpecSkill } from '../src/app/skill-files.ts'
import { gitEnv } from './fixtures/git.ts'
import { githubRepository } from './fixtures/workflow-github.ts'

const dirs: string[] = []
const stores: Store[] = []
afterEach(() => { for (const store of stores.splice(0)) store.close(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
const directory = () => { const dir = mkdtempSync(join(tmpdir(), 'issue-workflow-')); dirs.push(dir); return dir }
const open = (path: string) => { const store = new Store(path); stores.push(store); return store }
const close = (store: Store) => { stores.splice(stores.indexOf(store), 1); store.close() }
const source = githubRepository('agent/review-work', 'a'.repeat(40))
const repo = source.deployment.repository
const bot = source.deployment.github.login
const at = '2026-11-30T00:00:00Z'
const issue = (author: string, body: string, number = 7) => issueTrigger({
  number, title: 'Catalog change', body, user: { login: author },
  created_at: at, html_url: `https://github.com/${repo}/issues/${number}`
}, bot)
const comment = (author: string, body: string, id: number, number = 7) => commentTrigger({
  id, body, user: { login: author }, created_at: at,
  html_url: `https://github.com/${repo}/issues/${number}#issuecomment-${id}`
}, { number, isPr: false }, 'conversation', bot)
const document = { path: 'specs/catalog/spec.md', content: 'Show items in order.', scope: 'Catalog', businessRules: 'Sort by ID.', acceptanceCriteria: 'Sorted results.' }
function harness(store: Store, enabled = true) {
  const start = vi.fn()
  const options: EngineOptions = {
    repo: store, now: () => at, scope: { scope: () => ({ listened: true, observed: false }) },
    policy: () => ({
      version: 'v1', paused: false, evalTimeoutMs: 1000, admitsInferred: () => false, revalidate: () => true,
      gate: t => t.actor.id === 'alice' && !!t.addressed ? { admissible: true, strength: 'explicit', basis: { via: 'addressed', addressed: t.addressed } } :
        { admissible: false, reason: 'notAuthorized' }
    }), executor: { start, stop: vi.fn(), deliver: vi.fn() }, assessor: { request: vi.fn() },
    outbox: { send: vi.fn(), status: vi.fn(), withdraw: vi.fn() }, reviewedPr: () => ({ enabled, repository: source.deployment.repository, bot, allowed: t => t.actor.id === 'alice' }),
    prepareTicket: ticket => ({ ...ticket, execution: { name: 'review-work', directory: '/work/root', assignment: '' } })
  }
  const engine = new Engine(options)
  const runtime = new WorkflowRuntime(store, engine, source.connect())
  const receive = async (t: ReturnType<typeof comment>) => engine.receive(t, await runtime.permissionFor(t))
  return { engine, runtime, start, receive }
}
it('opens the explicit authorized Issue once, waits for repository maintainer on the external Issue and preserves the original proposer', async () => {
  const store = open(join(directory(), 'state.sqlite'))
  const h = harness(store)
  const direct = issue('alice', '/develop Build a catalog')
  await h.receive(direct); await h.receive(direct)
  expect(h.start).toHaveBeenCalledTimes(1)
  expect(store.tickets.list()[0]?.workflow).toMatchObject({ issue: 7, role: 'spec', proposer: 'alice' })
  const guest = issue('contributor', 'Please add a list of items.', 9)
  await h.receive(guest); await h.receive(guest)
  expect(store.read.subscribedThreads('github').map(row => row.key)).toContain('github:9')
  expect(store.threads.get('github:9')?.workflowIntake?.decisions.map(row => row.outcome)).toEqual(['awaiting-acceptance'])
  await h.receive(comment('contributor', '/accept', 2, 9))
  expect(h.start).toHaveBeenCalledTimes(1)
  await h.receive(comment('alice', '/accept', 3, 9)); await h.receive(comment('alice', '/accept', 4, 9))
  const accepted = store.tickets.list()[0]!
  expect(h.start).toHaveBeenCalledTimes(2)
  expect(accepted.workflow).toMatchObject({ repository: repo, issue: 9, proposer: 'contributor', maintainer: 'alice', role: 'spec' })
  expect(accepted.workflow!.decisions.map(row => row.rule)).toEqual(['maintainer-acceptance', 'maintainer-acceptance', 'accepted', 'dispatch'])
  const natural = issue('alice', `@${bot} Add a button to the catalog`, 11)
  await h.receive(natural)
  const routed = h.engine.decide(natural.id, { kind: 'accept', scope: 'Catalog button', title: 'Catalog button', reason: 'explicit', name: 'catalog-button' })
  expect(store.tickets.get(routed.ticketId!)?.workflow?.role).toBe('spec')
})
it('restores legacy and workflow tickets from SQLite; only the assigned answer resumes and stale reports remain with original assignment', async () => {
  const path = join(directory(), 'state.sqlite')
  let store = open(path)
  const old = harness(store, false)
  const legacy = issue('alice', `@${bot} Build an index`, 4)
  await old.receive(legacy)
  const legacyId = old.engine.decide(legacy.id, { kind: 'accept', title: 'Legacy', scope: 'Build', reason: 'request', name: 'build-index' }).ticketId!
  const before = store.tickets.get(legacyId)
  let h = harness(store)
  await h.receive(issue('sam', 'Add a catalog')); await h.receive(comment('alice', '/accept', 51))
  const id = store.threads.get('github:7')!.workflowIntake!.ticketId!
  let root = store.tickets.get(id)!
  const initial = root.workflow!.activeAssignmentId!
  await h.runtime.report(id, initial, { eventId: 'ask', action: { kind: 'spec.ask', questionId: 'sort', question: 'Which order?', rationale: 'Business order unclear.' } })
  const notice = store.tickets.get(id)!.workflow!.notices[0]!
  close(store); store = open(path); h = harness(store, false)
  expect(store.tickets.get(legacyId)).toEqual(before)
  expect(store.tickets.get(id)?.workflow?.phase).toBe('awaiting-answer')
  await h.receive(comment('mallory', '/answer sort descending', 52))
  expect(h.start).toHaveBeenCalledTimes(0)
  // Remote comment succeeded before its receipt arrived; the answer is delivered first.
  const answer = comment('sam', 'Use ascending ID order.', 61)
  await h.receive(answer)
  expect(h.start).toHaveBeenCalledTimes(0)
  h.engine.workflow.githubReceipt(id, notice.effect.id, { repository: repo, number: 7, id: 60, url: 'https://github.com/repo/notice' })
  await h.receive(answer)
  expect(h.start).toHaveBeenCalledTimes(1)
  root = store.tickets.get(id)!
  expect(root.workflow!.spec?.questions[0]?.answer?.text).toBe('Use ascending ID order.')
  const active = root.workflow!.activeAssignmentId!
  const submit = { eventId: 'finalize', action: { kind: 'spec.submit' as const, document, rationale: 'Order is settled.' } }
  await h.runtime.report(id, active, submit); await h.runtime.report(id, active, submit)
  await h.runtime.report(id, initial, { ...submit, eventId: 'late' })
  root = store.tickets.get(id)!
  expect(root.ended).toBeUndefined()
  expect(root.workflow!.role).toBe('development')
  expect(root.workflow!.decisions.at(-1)).toMatchObject({ assignmentId: initial, eventId: 'late', outcome: 'history' })
  expect(root.assignments.map(row => row.role)).toEqual(['spec', 'spec', 'development'])
  expect(h.start).toHaveBeenCalledTimes(2)
  expect(() => h.engine.report(id, { state: 'ready', summary: 'bypass' })).toThrow('Inactive workflow assignment')
  expect(new Set(root.workflow!.decisions.map(row => row.id)).size).toBe(root.workflow!.decisions.length)
  for (const row of root.workflow!.decisions) expect(row).toMatchObject({ at: expect.any(String), actor: expect.any(String), rule: expect.any(String), inputs: expect.any(Array), source: `${repo}#7` })
})
it('isolates acceptance session and verifies a clean real git checkout of the designated SHA independently of developer files', async () => {
  const base = directory()
  const git = (args: string[], cwd: string) => execFileSync('git', args, { cwd, encoding: 'utf8', env: gitEnv(), stdio: ['ignore', 'pipe', 'pipe'] })
  git(['init', '--quiet'], base)
  writeFileSync(join(base, 'feature.txt'), 'original reviewed content')
  git(['add', 'feature.txt'], base); git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture'], base)
  const sha = git(['rev-parse', 'HEAD'], base).trim()
  writeFileSync(join(base, 'feature.txt'), 'developer uncommitted changes')
  const assign = { id: 'a', role: 'acceptance' as const, state: 'pending' as const, createdAt: at, sha }
  const development = { ...assign, role: 'development' as const, id: 'd' }
  const ticket = { id: 'root', execution: { directory: base } } as Ticket
  const workspace = roleDirectory(ticket, assign)
  dirs.push(workspace)
  const run = async (args: string[], cwd: string) => {
    if (args[0] === 'fetch') return git(['fetch', '--no-tags', '--depth=1', base, sha], cwd)
    return git(args, cwd)
  }
  await prepareAcceptance(workspace, repo, sha, run)
  expect(roleSession(ticket.id, assign)).not.toBe(roleSession(ticket.id, development))
  expect(workspace).not.toBe(roleDirectory(ticket, development))
  expect(readFileSync(join(workspace, 'feature.txt'), 'utf8')).toBe('original reviewed content')
  expect(git(['rev-parse', 'HEAD'], workspace).trim()).toBe(sha)
  writeFileSync(join(workspace, 'untracked.tmp'), 'dirty')
  await expect(prepareAcceptance(workspace, repo, sha, run)).rejects.toThrow('clean checkout')
  expect(readFileSync(join(base, 'feature.txt'), 'utf8')).toBe('developer uncommitted changes')
})
it('requires the built-in Spec skill and can retry the same role after an unavailable configured skill is restored', async () => {
  expect(requiredSkills('spec', '')).toEqual([workflowSpecSkill.name])
  expect(workflowSpecSkill.content).toContain('WHEN and THEN')
  const required = requiredSkills('development', '{"development":["omo"]}')
  expect(() => verifySkills(required, [])).toThrow('Missing required workflow skills: omo')
  const store = open(join(directory(), 'state.sqlite')), h = harness(store)
  await h.receive(issue('alice', '/develop Add a list'))
  const ticket = store.tickets.list()[0]!, previous = ticket.workflow!.activeAssignmentId!
  h.engine.report(ticket.id, { assignmentId: previous, state: 'failed', summary: 'Missing configured skill' })
  const resumed = h.engine.retryTicket(ticket.id)
  expect(resumed.workflow!.role).toBe('spec')
  expect(resumed.workflow!.activeAssignmentId).not.toBe(previous)
  expect(() => verifySkills(required, ['omo'])).not.toThrow()
})

it('delivers the registered Spec skill and assignment-scoped report tool through the normal DSH runtime, and exposes the pending decision on the operator Issue page', async () => {
  vi.stubEnv('SUPERAGENT_REVIEWED_PR', '1')
  const { startRuntime } = await import('./fixtures/host.ts')
  const h = await startRuntime()
  try {
    h.runtime.receive(issue('external', 'Please add pagination.', 34))
    await h.runtime.idle()
    const detail = await h.api('GET', 'threads/github%3A34')
    expect(detail.status).toBe(200)
    expect(detail.body.workflowDecisions).toEqual([expect.objectContaining({ outcome: 'awaiting-acceptance', source: 'acme/widgets#34' })])
    h.runtime.receive(issue('alice', '/develop Implement a catalog', 36))
    await h.runtime.idle()
    const id = h.runtime.store.threads.get('github:36')!.workflowIntake!.ticketId!
    const root = h.runtime.store.tickets.get(id)!
    const spec = root.assignments[0]!
    const sessionId = roleSession(id, spec)
    expect(spec.state).toBe('running')
    expect(h.relays(sessionId)[0]).toMatchObject({ role: 'spec', assignmentId: spec.id, skills: [workflowSpecSkill.name] })
    expect([...h.tools.get(sessionId)!.keys()]).toEqual(['orchestrator_stage_report'])
    await h.runTool(sessionId, 'orchestrator_stage_report', { eventId: 'finish-spec', action: { kind: 'spec.submit', document, rationale: 'Scope settled' } })
    await h.runtime.idle()
    const rootAfter = h.runtime.store.tickets.get(id)!
    const developer = rootAfter.assignments.at(-1)!
    expect(rootAfter.ended).toBeUndefined()
    expect(developer.role).toBe('development')
    expect(h.relays(roleSession(id, developer))[0]).toMatchObject({ role: 'development', workflow: { spec: { delivered: { scope: 'Catalog' } } } })
  } finally { await h.stop(); vi.unstubAllEnvs() }
})

it('reminds a developer once to deliver the PR and reports a concrete blocker if the follow-up ends without a verified handoff', async () => {
  vi.stubEnv('SUPERAGENT_REVIEWED_PR', '1')
  const { startRuntime } = await import('./fixtures/host.ts')
  const h = await startRuntime()
  try {
    h.runtime.receive(issue('alice', '/develop Improve homepage', 38))
    await h.runtime.idle()
    const id = h.runtime.store.threads.get('github:38')!.workflowIntake!.ticketId!
    const get = () => h.runtime.store.tickets.get(id)!
    await h.runTool(roleSession(id, get().assignments[0]), 'orchestrator_stage_report', {
      eventId: 'finish-spec', action: { kind: 'spec.submit', document, rationale: 'Scope settled' },
    })
    await h.runtime.idle()
    const dev = get().assignments.at(-1)!, sessionId = roleSession(id, dev)
    const assignment = h.relays(sessionId)[0]!
    expect(assignment.instruction).toContain(assignment.branch)
    expect(assignment.instruction).toContain(`Deliver Spec ${dev.spec}`)
    expect(assignment.instruction).toContain('"number":PR_NUMBER')
    expect(assignment.instruction).toContain('acme/widgets')
    const agent = h.agents.get(sessionId)!
    const endTurn = () => {
      agent.status = 'idle'
      h.ctx.emit('agent/status', { agent, status: 'idle' } as never)
    }
    const reminders = () => get().inputs.filter(input => input.kind === 'note' && input.text.includes('PR_NUMBER'))
    endTurn()
    await vi.waitFor(() => expect(reminders()[0]).toMatchObject({ readAt: expect.any(String) }))
    expect(get().workflow!.decisions.filter(d => d.rule === 'development.handoff-reminder')).toHaveLength(1)
    expect(get().workflow!.phase).toBe('development')
    h.runtime.engine.requestDevelopmentHandoff(id, dev.id, 'duplicate reminder')
    expect(reminders()).toHaveLength(1)
    endTurn()
    await vi.waitFor(() => expect(get().assignments.at(-1)!.report).toMatchObject({
      state: 'blocked', summary: expect.stringContaining('verified open PR'),
    }))
    h.runtime.engine.assignmentInterrupted(id, dev.id)
    endTurn()
    await h.runtime.idle()
    expect(reminders()).toHaveLength(1)
    expect(get().workflow!.role).toBe('development')
    expect(get().workflow!.pr?.pull).toBeUndefined()
  } finally { await h.stop(); vi.unstubAllEnvs() }
})

it('authenticates linked Issue changes and post-merge risk decisions; independent findings can finish after the parent closes', async () => {
  const store = open(join(directory(), 'state.sqlite')), h = harness(store)
  await h.receive(issue('alice', '/develop Add list'))
  const id = store.tickets.list()[0]!.id
  const current = () => store.tickets.get(id)!.workflow!
  await h.runtime.report(id, current().activeAssignmentId!, { eventId: 'spec', action: { kind: 'spec.submit', document, rationale: 'Ready.' } })
  const specVersion = current().spec!.delivered!.fingerprint
  const developerId = current().activeAssignmentId!
  h.engine.assignmentStarted(id, developerId)
  h.engine.requestDevelopmentHandoff(id, developerId, 'Submit the existing PR')
  const reminderId = store.tickets.get(id)!.inputs.at(-1)!.id
  expect(store.tickets.get(id)!.undelivered).toContain(reminderId)
  h.engine.inputsDelivered(id, developerId, [reminderId])
  // A crash before the worker reads its reminder recovers the same durable input.
  h.engine.assignmentInterrupted(id, developerId)
  expect(store.tickets.get(id)!.undelivered).toContain(reminderId)
  await h.runtime.report(id, current().activeAssignmentId!, { eventId: 'deliver', action: { kind: 'development', number: 8, specVersion } })
  expect(current().role).toBe('acceptance')
  expect(store.tickets.get(id)!.undelivered).not.toContain(reminderId)
  h.engine.workflow.prAction(id, undefined, 'improve', {
    kind: 'linked-issue', finding: 'later', specVersion, basis: 'Separate follow-up',
    blocking: false, introducedSevere: false, assignee: 'sam', owner: 'user'
  })
  await h.runtime.sync()
  const number = current().pr!.issues[0]!.receipt!.number
  await h.receive(comment('sam', '/suspend Follow up later', 111, number))
  expect(current().pr!.issues[0]!.status).toBe('suspended')
  const oldRepo = source.deployment.repository
  try {
    source.deployment.repository = 'other/repo'
    const switched = harness(store)
    await switched.receive(comment('alice', '/resolve unrelated change', 112, number))
    expect(current().pr!.issues[0]!.status).toBe('suspended')
  } finally { source.deployment.repository = oldRepo }
  const fact = current().pr!.pull!
  h.engine.workflow.observePull(id, { ...fact, state: 'merged' })
  expect(current().pr!.mergeFollowup?.status).toBe('pending')
  await h.receive(comment('sam', `/accept-risk ${fact.sha} unauthorized`, 113))
  expect(store.tickets.get(id)?.ended).toBeUndefined()
  await h.receive(comment('alice', `/accept-risk ${fact.sha} maintainer follow-up recorded`, 114))
  expect(store.tickets.get(id)?.ended?.outcome).toBe('merged')
  expect(current().pr!.mergeFollowup).toMatchObject({ status: 'risk-accepted', actor: 'alice' })
  await h.receive(comment('sam', '/resolve Independent change delivered', 115, number))
  expect(current().pr!.issues[0]!.status).toBe('resolved')
  expect(store.tickets.get(id)?.ended?.outcome).toBe('merged')
})

it('resolves required skills in the real DSH agent-scoped registry and detects a missing skill', async () => {
  const { Context } = await import('@deepseek-ai/cordis')
  const { createScope } = await import('@deepseek-ai/dsh-scope')
  const { SkillRegistry } = await import('@deepseek-ai/dsh-skill')
  const { verifyRoleSkills } = await import('../src/executor/workflow-role.ts')
  const host = new Context()
  const registry = host.plugin(SkillRegistry, {})
  await registry
  const role = createScope(host, {})
  const signal = new AbortController().signal
  try {
    await role.ctx.inject(['skills'], async ctx => {
      ctx.skills.register({ name: workflowSpecSkill.name, description: workflowSpecSkill.description, content: workflowSpecSkill.content, source: 'runtime' })
      await verifyRoleSkills(ctx, requiredSkills('spec', ''), directory(), signal)
      await expect(verifyRoleSkills(ctx, ['missing'], directory(), signal)).rejects.toThrow('Missing required workflow skills')
    })
  } finally { await role.dispose(); await registry.dispose() }
})
