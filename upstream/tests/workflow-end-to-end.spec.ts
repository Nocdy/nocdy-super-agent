import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { z } from 'zod'
import { Store } from '../src/app/store.ts'
import { assignmentReportTool } from '../src/app/tools/executor.ts'
import { WorkflowRuntime, stageReportSchema, type StageReport } from '../src/app/workflow-runtime.ts'
import { Engine, key, type Trigger } from '../src/core/index.ts'
import { versionSpec, type ReviewReceipt, type ReviewRequest, type SpecDocument, type SpecVersion } from '../src/core/workflow-spec.ts'
import { prepareAcceptance, roleDirectory, roleInstructions, roleSession } from '../src/executor/workflow-role.ts'
import { settingsPolicy } from '../src/policy.ts'
import { commentTrigger, issueTrigger } from '../src/sources/github-trigger.ts'
import { gitEnv } from './fixtures/git.ts'
import { githubRepository } from './fixtures/workflow-github.ts'

const account = 'agent-bot', repository = 'acme/widgets', branch = 'agent/issue-7'
const issueUrl = 'https://github.com/acme/widgets/issues/7'
const scope = { scope: () => ({ listened: true as const, observed: true }) }
const now = () => new Date().toISOString()
const comment = (id: number, login: string, body: string, number = 7) => commentTrigger({ id, user: { login }, body,
  html_url: `https://github.com/${repository}/issues/${number}#issuecomment-${id}`, created_at: now() }, { number, isPr: false }, 'conversation', account)
function withoutFingerprint(version: SpecVersion): SpecDocument {
  const { fingerprint: _, ...document } = version
  return document
}
function workbench() {
  const rounds = new Map<string, ReviewRequest>()
  const returned = new Map<string, ReviewReceipt>()
  const edits = new Map<string, SpecVersion>()
  vi.stubEnv('CODE_VISUAL_REVIEW_URL', 'https://workbench.invalid')
  vi.stubEnv('CODE_VISUAL_REVIEW_SERVICE_TOKEN', 'isolated-test-service')
  vi.stubGlobal('fetch', async (url: URL | string, options: RequestInit) => {
    const request = new Request(url, options)
    expect(new URL(request.url).origin).toBe('https://workbench.invalid')
    expect(request.headers.get('authorization')).toBe('Bearer isolated-test-service')
    const path = /^\/api\/review\/rounds\/([a-f0-9]{64})(\/receipt)?$/.exec(new URL(request.url).pathname)!
    if (request.method === 'PUT') {
      const round: ReviewRequest = await request.json()
      expect(round.operationId).toBe(path[1])
      expect(round.assignee).toBe('contributor')
      expect(round.issue).toBe('acme/widgets#7')
      if (rounds.has(round.operationId)) expect(rounds.get(round.operationId)).toEqual(round)
      rounds.set(round.operationId, round)
      return Response.json({ operationId: round.operationId, problemId: round.problemId })
    }
    expect(path[2]).toBe('/receipt')
    const receipt = returned.get(path[1]!)
    return receipt ? Response.json(receipt) : new Response(null, { status: 204 })
  })
  function edit(request: ReviewRequest, content: string) {
    const document = versionSpec({ ...withoutFingerprint(request.document), content })
    edits.set(request.operationId, document)
    return document
  }
  function handback(request: ReviewRequest) {
    const document = edits.get(request.operationId)!
    const receipt: ReviewReceipt = { ticketId: request.ticketId, operationId: request.operationId, problemId: request.problemId, round: request.round,
      assignee: request.assignee, sentFingerprint: request.document.fingerprint, document, receiptId: String(request.round).repeat(64), revision: 2 }
    returned.set(request.operationId, receipt)
    return receipt
  }
  return { rounds, edit, handback }
}

it('drives Issue clarification, human document revisions, same-PR rework, restart, old-report fencing and manual merge through the runtime', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'reviewed-pr-e2e-'))
  const remote = join(directory, 'remote.git'), developer = join(directory, 'developer')
  const gh = githubRepository(branch, '0'.repeat(40), false)
  const bench = workbench()
  const time = vi.spyOn(Date, 'now')
  let tick = Date.now()
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: gitEnv({ GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'file' }) }).trim()
  function start() {
    const store = new Store(join(directory, 'workflow.sqlite'))
    const engine = new Engine({ repo: store, policy: () => settingsPolicy(store.settings(), scope), scope,
      reviewedPr: () => ({ enabled: true, bot: account, repository, allowed: t => t.actor.id === 'alice' }),
      executor: { start() {}, stop() {}, deliver() {} }, assessor: { request() { throw new Error('Unexpected generic assessment') } },
      outbox: { send() {}, withdraw() {}, status: () => undefined },
      prepareTicket: ticket => ({ ...ticket, execution: { name: 'issue-7', directory: developer, assignment: 'isolated' } }) })
    const runtime = new WorkflowRuntime(store, engine, gh.connect())
    return { store, engine, runtime }
  }
  let app = start()
  try {
    const receive = async (t: Trigger) => app.engine.receive(t, await app.runtime.permissionFor(t))
    const sync = async () => { time.mockReturnValue(tick += 61_000); await app.runtime.sync() }
    const id = key('reviewed-issue', repository, '7')
    const ticket = () => app.store.tickets.get(id)!
    const flow = () => ticket().workflow!
    const currentTool = () => {
      const assignment = ticket().assignments.at(-1)!
      const tool = assignmentReportTool(id, assignment, app.runtime.report.bind(app.runtime))
      return (eventId: string, action: unknown) =>
        tool.execute(tool.schema.parse({ eventId, action }), new AbortController().signal)
    }
    let event = 0
    const report = async (action: StageReport['action']) => {
      const active = flow().activeAssignmentId!
      expect(active).toBeTruthy()
      app.engine.assignmentStarted(id, active)
      return app.runtime.report(id, active, { eventId: `handoff-${++event}`, action })
    }
    const spec = () => flow().spec!.delivered!.fingerprint
    const pushChange = (value: number, note: string) => {
      writeFileSync(join(developer, 'result.cjs'), `module.exports = () => ${value}\n// ${note}\n`)
      git(developer, 'add', 'result.cjs')
      git(developer, '-c', 'user.name=Fixture Developer', '-c', 'user.email=developer@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', note)
      git(developer, 'push', 'origin', `HEAD:refs/heads/${branch}`)
      gh.pull.head.sha = git(remote, 'rev-parse', `refs/heads/${branch}`)
      return gh.pull.head.sha
    }
    async function checks(expected: number) {
      const active = ticket().assignments.at(-1)!
      expect(active).toMatchObject({ role: 'acceptance', sha: gh.pull.head.sha, spec: spec() })
      const cwd = roleDirectory(ticket(), active)
      await prepareAcceptance(cwd, repository, active.sha!, async (args, working) =>
        git(working, ...(args[0] === 'fetch' ? ['-c', `url.${remote}.insteadOf=https://github.com/${repository}.git`, ...args] : args)))
      expect(roleSession(id, active)).toContain(active.id)
      expect(git(cwd, 'rev-parse', 'HEAD')).toBe(active.sha)
      expect(git(cwd, 'branch', '--show-current')).toBe('')
      const run = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(require("./result.cjs")()))'], { cwd, encoding: 'utf8' })
      expect(run.status).toBe(0)
      const content = readFileSync(join(cwd, 'result.cjs'), 'utf8')
      const passed = Number(run.stdout) === expected
      return {
        cases: { status: passed ? 'pass' as const : 'fail' as const, detail: `node case returned ${run.stdout}; expected ${expected}` },
        code: { status: 'pass' as const, detail: `Inspected tracked files: ${git(cwd, 'ls-files')}` },
        security: { status: 'pass' as const, detail: 'Checked fixture code for credential logging and subprocess invocation.', introducedSevere: /console\.log|child_process/.test(content) },
      }
    }

    const opened = issueTrigger({ number: 7, title: 'Implement a numeric result', body: '/develop Implement the agreed return value',
      user: { login: 'contributor' }, html_url: issueUrl, created_at: now(), labels: [] }, account)
    expect(await receive(opened)).toBe('stored')
    expect(app.store.tickets.list()).toHaveLength(0)
    await receive(comment(1, 'alice', '/accept'))
    expect(flow().phase).toBe('spec')
    await report({ kind: 'spec.ask', questionId: 'value', question: 'Which value should be returned?', rationale: 'Expected value is undecided.' })
    await sync()
    const reply = comment(200, 'contributor', '/answer value Use 2.')
    await receive(reply)
    expect(await receive(reply)).toBe('duplicate')
    expect(flow().spec!.questions[0]!.answer?.text).toBe('Use 2.')

    const doc: SpecDocument = { path: 'spec/result.md', content: 'Return the agreed result.', scope: 'Result function',
      businessRules: 'All calls return 2. Fallback calls must return 1.', acceptanceCriteria: 'A direct call returns 2.' }
    await report({ kind: 'spec.submit', document: doc, review: true, rationale: 'Requester wants to review the document.' })
    await sync()
    const first = [...bench.rounds.values()][0]!
    const edited = bench.edit(first, 'User-approved result behavior.')
    await sync()
    expect(flow().phase).toBe('awaiting-document')
    const returned = bench.handback(first)
    await sync()
    expect(flow().spec!.reviewed).toEqual(edited)
    const count = ticket().assignments.length
    app.engine.workflow.handback(id, returned)
    expect(ticket().assignments).toHaveLength(count)
    const instructions = roleInstructions(ticket().assignments.at(-1)!, flow())
    expect(instructions).toContain('includes reviewer edits')
    const finalize = stageReportSchema.parse(JSON.parse(instructions.split('\n').find(line => line.startsWith('{"eventId":'))!))
    expect(finalize.action).toMatchObject({ kind: 'spec.finalize-reviewed', receiptId: returned.receiptId, fingerprint: edited.fingerprint })
    await app.runtime.report(id, flow().activeAssignmentId!, finalize)
    expect(flow().spec!.delivered).toEqual(edited)
    expect(bench.rounds.size).toBe(1)
    expect(flow().role).toBe('development')
    expect(ticket().ended).toBeUndefined()

    mkdirSync(developer)
    git(directory, 'init', '--bare', remote)
    git(developer, 'init', '-b', branch)
    git(developer, 'remote', 'add', 'origin', remote)
    const v1 = spec(), a = pushChange(1, 'Implement first draft')
    const created = await gh.connect().api(z.object({ number: z.number() }), 'pulls', '--method', 'POST', '-f', `head=${branch}`, '-f', 'base=main', '-f', 'title=Implement numeric result')
    const deliver = currentTool()
    expect(() => deliver('wrong-spec', { kind: 'development', number: created.number, specVersion: '0'.repeat(64) })).toThrow()
    await deliver('deliver-omitting-binding', { kind: 'development', number: created.number })
    const failed = await checks(2)
    expect(failed.cases.status).toBe('fail')
    const reviewInstructions = roleInstructions(ticket().assignments.at(-1)!, flow())
    for (const binding of [`${repository} PR #${created.number}`, v1, a, 'introducedSevere', '"unavailable"']) expect(reviewInstructions).toContain(binding)
    const reviewShape = reviewInstructions.split('\n').find(line => line.startsWith('{"eventId":'))!
    expect(reviewShape).not.toMatch(/specVersion|"sha"|:true|"pass"/)
    const review = currentTool(), failure = { kind: 'acceptance', checks: failed, failure: 'implementation' }
    for (const action of [
      { kind: 'acceptance', findings: [], outcome: 'pass' }, { action_type: 'acceptance', checks: failed },
      { ...failure, sha: '0'.repeat(40) }, { ...failure, specVersion: v1.slice(1) },
      { ...failure, specVersion: '0'.repeat(64) }, { kind: 'development', number: created.number, specVersion: v1 },
    ]) expect(() => review('invalid-evidence', action)).toThrow()
    await review('independent-review', failure)
    expect(flow().pr!.reports.at(-1)).toMatchObject({ sha: a, specVersion: v1, outcome: 'implementation', checks: failed })
    await sync()
    expect(flow().role).toBe('development')
    const b = pushChange(2, 'Correct result on the same pull')
    await report({ kind: 'development', number: 8, specVersion: v1 })
    const conflict = { ...await checks(2), code: { status: 'fail' as const, detail: 'For a fallback call, the rule “All calls return 2” contradicts “Fallback calls must return 1”.' } }
    await report({ kind: 'acceptance', sha: b, specVersion: v1, checks: conflict, failure: 'spec' })
    expect(flow().role).toBe('spec')
    await expect(report(finalize.action)).rejects.toThrow(/current returned review/)
    const revision = { ...doc, content: 'Use the revised result.', businessRules: 'Return 3.', acceptanceCriteria: 'A direct call returns 3.' }
    await report({ kind: 'spec.submit', document: revision, change: 'material', rationale: 'Clarified the changed business rule.' })
    await sync()
    const second = [...bench.rounds.values()][1]!
    expect(second.problemId).toBe(first.problemId)
    expect(second.baseline).toEqual(edited)
    const revised = bench.edit(second, 'User revision: return 3.')
    bench.handback(second)
    await sync()
    await report({ kind: 'spec.submit', document: withoutFingerprint(revised), rationale: 'Finalize the user revision.' })
    expect(spec()).not.toBe(v1)
    const c = pushChange(3, 'Implement the reviewed revision')
    await report({ kind: 'development', number: 8, specVersion: spec() })
    const independent = { kind: 'linked-issue' as const, finding: 'future-docs', specVersion: spec(), basis: 'Independent documentation follow-up',
      blocking: false, introducedSevere: false, assignee: account, owner: 'bot' as const }
    app.engine.workflow.prAction(id, undefined, 'authorize-docs', independent)
    gh.loseResponse('issues')
    await expect(sync()).rejects.toThrow(/persisted/)
    expect(app.store.tickets.list()).toHaveLength(1)
    await sync()
    const child = app.store.tickets.list().find(row => row.workflowParent?.finding === independent.finding)!
    const linkedNumber = flow().pr!.issues[0]!.receipt!.number
    expect(child.workflowParent).toMatchObject({ ticketId: id, issue: linkedNumber })
    const selfNotice = issueTrigger({ number: linkedNumber, title: 'Follow up', body: '@agent-bot /develop another item',
      user: { login: account }, html_url: `https://github.com/${repository}/issues/${linkedNumber}`, created_at: now(), labels: [] }, account)
    await receive(selfNotice)
    expect(await receive(selfNotice)).toBe('duplicate')
    expect(app.store.tickets.list()).toHaveLength(2)
    expect(gh.objects.get('issues')).toHaveLength(1)
    expect(gh.objects.get('issues')![0]!.body).toContain('@agent-bot @contributor')
    app.engine.assignmentStarted(child.id, child.assignments[0]!.id)
    app.engine.report(child.id, { state: 'ready', summary: 'Documentation improvement completed.' })
    expect(flow().pr!.issues[0]!.status).toBe('resolved')
    const old = flow().activeAssignmentId!
    const oldTool = currentTool(), oldReport = { kind: 'acceptance' as const, checks: await checks(3) }
    const d = pushChange(3, 'Document final behavior on the original branch')
    await sync()
    const current = flow().activeAssignmentId!
    expect(current).not.toBe(old)
    await oldTool('late', oldReport)
    expect(flow().decisions.find(row => row.eventId === 'late')).toMatchObject({ outcome: 'history', sha: c, assignmentId: old })
    expect(flow().pr!.reports.some(row => row.sha === d)).toBe(false)
    expect(flow().activeAssignmentId).toBe(current)
    app.engine.assignmentStarted(id, current)
    app.store.close()
    app = start()
    app.engine.assignmentInterrupted(id, current)
    expect(flow().activeAssignmentId).toBe(current)
    expect(ticket().assignments.at(-1)).toMatchObject({ sha: d, role: 'acceptance' })
    const final = { kind: 'acceptance' as const, sha: d, specVersion: spec(), checks: await checks(3) }
    await report(final)
    gh.loseResponse('pulls/8/reviews')
    await expect(sync()).rejects.toThrow(/persisted/)
    app.store.close()
    app = start()
    await sync()
    expect(flow().phase).toBe('awaiting-merge')
    expect(gh.objects.get('pulls/8/reviews')!.map(row => row.commit_id)).toEqual([a, b, d])
    expect(flow().pr!.reports.at(-1)).toMatchObject({ specVersion: revised.fingerprint, sha: d, outcome: 'passed', checks: final.checks })
    expect(gh.requests.some(row => row.path.includes('/merge'))).toBe(false)

    gh.pull.state = 'closed'
    gh.pull.merged = true
    await sync()
    expect(ticket().ended?.outcome).toBe('merged')
    expect(flow().pr!.pull).toMatchObject({ number: 8, branch, sha: d, state: 'merged' })
    expect(app.store.tickets.list().filter(row => row.workflow)).toHaveLength(1)
    expect(gh.requests.filter(row => row.path === 'pulls' && row.args.includes('POST'))).toHaveLength(1)
    const capture = process.env.SUPERAGENT_WORKFLOW_TEST_CAPTURE
    if (capture) writeFileSync(capture, JSON.stringify({
      environment: 'Isolated GitHub and workbench HTTP fixtures, temporary bare Git remote and SQLite Store',
      ticket: ticket(), commits: git(remote, 'log', '--format=%H %s', branch).split('\n'),
      reviewRounds: [...bench.rounds.values()], githubObjects: Object.fromEntries(gh.objects),
      githubWrites: gh.requests.filter(row => row.args.includes('POST')).map(row => row.path),
    }, null, 2))
  } finally {
    app.store.close()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    rmSync(directory, { recursive: true, force: true })
  }
})
