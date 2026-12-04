/** Versioned acceptance, related Issues and repository facts for one original requirement. */
import { z } from 'zod'
import { key } from '../core/ids.ts'
import { sameName } from '../infra/text.ts'
import { fullSha, githubLogin, issueNumber, type GithubAction, type GithubEffect, type GithubReceipt, type PullFact } from './github.ts'

export const specVersion = z.string().regex(/^[a-f0-9]{64}$/)
const detail = z.string().trim().min(1).max(64_000)
const evidence = z.object({ status: z.enum(['pass', 'fail', 'unavailable']), detail }).strict()
const security = evidence.extend({ introducedSevere: z.boolean().optional() }).refine(
  row => row.status === 'unavailable' || typeof row.introducedSevere === 'boolean',
  'A completed security review must state whether this change introduced severe defects')
const names = ['cases', 'code', 'security'] as const
type Check = typeof names[number]
const checksSchema = z.object({ cases: evidence.optional(), code: evidence.optional(), security: security.optional() }).strict()
type Checks = z.infer<typeof checksSchema>
export const acceptanceSchema = z.object({
  kind: z.literal('acceptance'), specVersion, sha: fullSha, checks: checksSchema,
  failure: z.enum(['implementation', 'spec']).optional(), repair: z.enum(['direct', 'issue']).optional(),
}).strict()
export const developmentSchema = z.object({ kind: z.literal('development'), specVersion, number: issueNumber }).strict()
export const repairSchema = z.object({ kind: z.literal('repair'), detail }).strict()
const findingId = z.string().min(1).max(120)
export const linkedIssueSchema = z.object({
  kind: z.literal('linked-issue'), finding: findingId, specVersion, basis: detail, blocking: z.boolean(),
  introducedSevere: z.boolean(), assignee: githubLogin, owner: z.enum(['bot', 'user']),
}).strict()
export const linkedStatusSchema = z.object({
  kind: z.literal('linked-status'), finding: findingId, number: issueNumber, status: z.enum(['suspended', 'clarification', 'resolved']), detail,
}).strict()
export const riskSchema = z.object({ kind: z.literal('accept-risk'), sha: fullSha, detail }).strict()
export const prWorkerSchema = z.discriminatedUnion('kind', [developmentSchema, acceptanceSchema, repairSchema])

export interface PrContext {
  ticketId: string; repository: string; issue: number; bot: string; branch: string; specVersion: string
  /** Stable event ID, authenticated actor and original assignment provenance supplied by the runtime. */
  eventId: string; actor: string; assignmentId?: string; at: string; maintainer?: boolean; maintainerLogin?: string; proposer?: string
}
export interface AcceptanceRecord {
  id: string; assignmentId: string; at: string; sha: string; specVersion: string; checks: Checks
  outcome: 'passed' | 'implementation' | 'spec' | 'incomplete' | 'blocked'; blockers: string[]
  review?: GithubReceipt; invalidated?: boolean
}
export interface RelatedIssue {
  finding: string; specVersion: string; basis: string; blocking: boolean; introducedSevere: boolean
  assignee: string; owner: 'bot' | 'user'; status: 'open' | 'suspended' | 'clarification' | 'resolved'
  revision: number; receipt?: GithubReceipt; disposition?: { actor: string; at: string; detail: string }
}
export interface PrEffect extends GithubEffect {
  purpose: 'review' | 'related-issue' | 'notice'; reference: string; receipt?: GithubReceipt
}
export interface PrState {
  pull?: PullFact; reports: AcceptanceRecord[]; issues: RelatedIssue[]; effects: PrEffect[]
  repair?: { reportId: string; handback?: { detail: string; assignmentId: string; at: string } }
  mergeFollowup?: { sha: string; status: 'pending' | 'verified' | 'risk-accepted'; actor?: string; detail?: string; at?: string }
}
export const newPrState = (): PrState => ({ reports: [], issues: [], effects: [] })
export type PrStep = 'design' | 'development' | 'acceptance' | 'repair' | 'waiting' | 'awaiting-merge' | 'merged' | 'closed'
export interface PrResult { step?: PrStep; reason: string }
const waiting = (reason: string): PrResult => ({ step: 'waiting', reason })
function queue(state: PrState, ctx: PrContext, purpose: PrEffect['purpose'], reference: string, action: GithubAction): void {
  const id = key(ctx.ticketId, purpose, reference)
  if (!state.effects.some(item => item.id === id)) state.effects.push({ id, repository: ctx.repository, purpose, reference, action })
}
function notice(state: PrState, ctx: PrContext, reference: string, text: string): void {
  queue(state, ctx, 'notice', reference, { kind: 'comment', number: ctx.issue, text })
}
function requireTarget(state: PrState, ctx: PrContext, fact: PullFact): void {
  if (!sameName(fact.repository, ctx.repository) || !sameName(fact.author, ctx.bot) ||
    !sameName(fact.headRepository, ctx.repository) || fact.branch !== ctx.branch ||
    (state.pull && state.pull.number !== fact.number)) throw new Error('Expected the original agent pull request on its assigned repository and branch')
  fullSha.parse(fact.sha)
}
const blockers = (state: PrState, version: string) => state.issues.filter(issue => issue.status !== 'resolved' &&
  (issue.introducedSevere || issue.blocking || issue.specVersion !== version)).map(issue => issue.finding)
function assignment(ctx: PrContext): string {
  if (!ctx.assignmentId) throw new Error('Expected an authenticated assignment')
  return ctx.assignmentId
}
export function currentReport(state: PrState, ctx: PrContext): AcceptanceRecord | undefined {
  return state.reports.findLast(row => row.sha === state.pull?.sha && row.specVersion === ctx.specVersion)
}
function passed(state: PrState, ctx: PrContext): boolean {
  const latest = currentReport(state, ctx)
  return latest?.outcome === 'passed' && !latest.invalidated && !!latest.review && !blockers(state, ctx.specVersion).length
}

/** Called with a freshly read GitHub fact on polling, submission, report or receipt. A merge needs independent evidence. */
export function observeWorkflowPull(state: PrState, ctx: PrContext, fact: PullFact): PrResult {
  requireTarget(state, ctx, fact)
  const previous = state.pull
  if (previous?.state === 'merged' && (fact.state !== 'merged' || previous.sha !== fact.sha)) throw new Error('A merged pull cannot move')
  state.pull = { ...fact }
  if (fact.state === 'closed') return { step: 'closed', reason: 'GitHub closed the original pull request without merging it.' }
  if (fact.state === 'merged') {
    if (passed(state, ctx)) {
      if (state.mergeFollowup?.status === 'pending') state.mergeFollowup.status = 'verified'
      return { step: 'merged', reason: 'GitHub merged the reviewed head.' }
    }
    if (!state.mergeFollowup) {
      state.mergeFollowup = { sha: fact.sha, status: 'pending' }
      const actor = githubLogin.safeParse(ctx.maintainerLogin ?? (ctx.maintainer ? ctx.actor : undefined))
      notice(state, ctx, `early-merge/${fact.sha}`,
        `${actor.success ? `@${actor.data} ` : ''}Maintainer follow-up required. GitHub merged PR #${fact.number} at ${fact.sha} before acceptance passed.`)
      return { step: 'acceptance', reason: 'GitHub merged a head without a current, published pass. Post-merge verification is pending.' }
    }
    if (state.mergeFollowup.status === 'risk-accepted') return { step: 'merged', reason: 'Maintainer explicitly accepted the risk for this merged head.' }
  }
  if (previous && previous.sha !== fact.sha) {
    return { step: 'acceptance', reason: 'The original PR head changed. Run all checks against the new commit.' }
  }
  return { reason: 'Observed the original pull request.' }
}

export function submitDevelopment(state: PrState, ctx: PrContext, input: z.infer<typeof developmentSchema>, fact: PullFact): PrResult {
  assignment(ctx)
  if (input.specVersion !== ctx.specVersion || input.number !== fact.number || fact.state !== 'open')
    throw new Error('Development must deliver the current finalized Spec and an open original pull')
  const previous = state.pull
  requireTarget(state, ctx, fact)
  const failed = currentReport(state, ctx)
  if (previous?.sha === fact.sha && failed?.outcome === 'implementation') throw new Error('Push the correction to the original branch before handing it back')
  state.pull = { ...fact }
  return { step: 'acceptance', reason: 'Development delivered the original pull for independent verification.' }
}

const labels: Record<Check, string> = { cases: 'Acceptance cases', code: 'Code review', security: 'Security review' }
const passReasons: Record<Check, string> = {
  cases: 'the tested behavior met the acceptance criteria', code: 'the reviewed implementation met the specified rules',
  security: 'the review found no severe security defects introduced by this change',
}
const failReasons: Record<Check, string> = {
  cases: 'a tested case did not meet the acceptance criteria', code: 'the review found a discrepancy with the specification',
  security: 'the review identified a security finding that requires correction',
}
function publicConclusion(report: AcceptanceRecord): string {
  const text = { passed: 'Passed', implementation: 'Failed — implementation correction required',
    spec: 'Failed — specification clarification required', incomplete: 'Incomplete — acceptance tooling needs repair',
    blocked: 'Blocked — a related requirement needs resolution' }[report.outcome]
  return [`Acceptance: ${text}. Spec ${report.specVersion}, commit ${report.sha}.`, ...names.map(name => {
    const check = report.checks[name]
    const reason = !check || check.status === 'unavailable' ? 'evidence could not be obtained' :
      check.status === 'fail' || (name === 'security' && report.checks.security?.introducedSevere) ? failReasons[name] : passReasons[name]
    return `- ${labels[name]}: ${reason}.`
  })].join('\n')
}

export function acceptDevelopment(state: PrState, ctx: PrContext, input: z.infer<typeof acceptanceSchema>, fact: PullFact): PrResult {
  const assignmentId = assignment(ctx)
  requireTarget(state, ctx, fact)
  if (!state.pull || state.pull.number !== fact.number) throw new Error('No development submission')
  if (fact.sha !== state.pull.sha || fact.state !== state.pull.state) {
    const changed = observeWorkflowPull(state, ctx, fact)
    if (changed.step) return changed
  }
  if (input.specVersion !== ctx.specVersion || input.sha !== fact.sha || fact.state === 'closed')
    throw new Error('Acceptance belongs to an expired Spec or commit')
  if (state.mergeFollowup?.status === 'risk-accepted') throw new Error('Maintainer already accepted this risk')
  const prior = state.repair?.handback && state.reports.find(row => row.id === state.repair!.reportId &&
    row.specVersion === ctx.specVersion && row.sha === fact.sha)
  const checks: Checks = { ...(prior ? prior.checks : {}), ...input.checks }
  const missing = names.filter(name => !checks[name] || checks[name]?.status === 'unavailable')
  const severe = checks.security?.introducedSevere === true
  const failed = names.some(name => checks[name]?.status === 'fail')
  const blocked = blockers(state, ctx.specVersion)
  const outcome = severe ? 'implementation' : missing.length ? 'incomplete' : failed ? input.failure ?? 'implementation' :
    blocked.length ? 'blocked' : 'passed'
  const report: AcceptanceRecord = { id: key(ctx.ticketId, assignmentId, ctx.eventId), assignmentId, at: ctx.at,
    specVersion: ctx.specVersion, sha: fact.sha, checks, blockers: blocked, outcome }
  if (state.reports.some(row => row.id === report.id)) return { reason: 'Already recorded this acceptance report.' }
  state.reports.push(report)
  const summary = publicConclusion(report)
  queue(state, ctx, 'review', report.id, { kind: 'review', number: fact.number, sha: fact.sha, text: summary })
  if (outcome === 'incomplete') {
    state.repair = { reportId: report.id }
    notice(state, ctx, `suspend/${report.id}`, `验收 Agent 已挂起，等待修复。 Missing checks: ${missing.map(name => labels[name]).join(', ')}.\n${summary}`)
    if (input.repair === 'issue') {
      openRelatedIssue(state, ctx, { kind: 'linked-issue', finding: `repair-${report.id}`, specVersion: ctx.specVersion,
        basis: `Restore unavailable acceptance tooling for ${missing.join(', ')}`, blocking: true, introducedSevere: false,
        owner: 'bot', assignee: ctx.bot })
    }
    if (input.repair === 'issue') return waiting('Awaiting the linked repair Issue receipt before assigning repair.')
    return { step: 'repair', reason: 'Independent acceptance could not collect all required evidence. Repair the unavailable checks.' }
  }
  if (state.repair) {
    notice(state, ctx, `retest/${report.id}`, `复验${outcome === 'passed' ? '通过' : '未通过'}。\n${summary}`)
    delete state.repair
  }
  if (fact.state === 'merged' && outcome !== 'passed') return waiting('Post-merge verification failed. The maintainer follow-up remains open.')
  if (outcome === 'implementation' || outcome === 'spec')
    return { step: outcome === 'spec' ? 'design' : 'development', reason: summary }
  return waiting(outcome === 'blocked' ? 'Resolve the blocking findings, then independently retest.' : 'Acceptance passed. Awaiting the SHA-bound GitHub review receipt.')
}

function invalidatePass(state: PrState, ctx: PrContext): void {
  const latest = currentReport(state, ctx)
  if (latest?.outcome === 'passed') latest.invalidated = true
}

export function openRelatedIssue(state: PrState, ctx: PrContext, input: z.infer<typeof linkedIssueSchema>): PrResult {
  if (input.specVersion !== ctx.specVersion || !state.pull) throw new Error('Link a finding against the current Spec and original PR')
  if (input.owner === 'bot' && !sameName(input.assignee, ctx.bot)) throw new Error('Bot dispatch must identify the configured bot')
  if (input.owner === 'user' && sameName(input.assignee, ctx.bot)) throw new Error('Choose a human assignee')
  let issue = state.issues.find(row => row.finding === input.finding)
  if (issue && (issue.owner !== input.owner || !sameName(issue.assignee, input.assignee))) throw new Error('The finding is already assigned')
  const updating = !!issue
  const severe = input.introducedSevere || issue?.introducedSevere === true
  if (issue && issue.specVersion === input.specVersion && issue.basis === input.basis &&
    issue.introducedSevere === severe && issue.blocking === (input.blocking || severe))
    return { reason: 'This finding already has a durable Issue instruction.' }
  if (!issue) {
    issue = { finding: input.finding, assignee: input.assignee, owner: input.owner, status: 'open', revision: 0,
      specVersion: ctx.specVersion, basis: input.basis, introducedSevere: input.introducedSevere, blocking: input.blocking || input.introducedSevere }
    state.issues.push(issue)
  } else {
    if (issue.status === 'resolved' && (input.blocking || input.introducedSevere)) issue.status = 'open'
    issue.specVersion = ctx.specVersion
    issue.basis = input.basis
    issue.introducedSevere ||= input.introducedSevere
    issue.blocking = input.blocking || issue.introducedSevere
    issue.revision++
  }
  const supersedesPass = issue.blocking && issue.status !== 'resolved' && currentReport(state, ctx)?.outcome === 'passed'
  if (supersedesPass) invalidatePass(state, ctx)
  const repair = input.finding.startsWith('repair-') && state.repair && input.finding === `repair-${state.repair.reportId}`
  const title = `${repair ? 'Repair acceptance tooling' : 'Follow up on a finding'} for #${ctx.issue} (PR #${state.pull.number})`
  const assignees = [input.assignee]
  if (input.owner === 'bot') {
    const human = [ctx.proposer, ctx.maintainerLogin].find(login => githubLogin.safeParse(login).success && !sameName(login!, ctx.bot))
    if (!human) throw new Error('A bot-owned linked Issue requires a human notification recipient')
    assignees.push(human)
  }
  const text = `${assignees.map(login => `@${login}`).join(' ')} ${title}. ${issue.blocking ? 'This finding blocks acceptance.' : 'This improvement can proceed separately.'}`
  queue(state, ctx, 'related-issue', issue.finding, { kind: 'issue', title, text })
  if (updating) publishClassification(state, ctx, issue)
  if (supersedesPass) return waiting('New blocking finding invalidated the published pass. Resolve it and retest.')
  if (updating && !blockers(state, ctx.specVersion).length && currentReport(state, ctx)?.outcome === 'blocked')
    return { step: 'acceptance', reason: 'Reclassified the last blocking finding. Independently verify the original PR again.' }
  return { reason: 'Recorded the finding, its Spec classification and the Issue creation instruction.' }
}

function publishClassification(state: PrState, ctx: PrContext, issue: RelatedIssue): void {
  if (!issue.receipt || !issue.revision) return
  const status = issue.blocking ? 'This finding now blocks acceptance.' : 'This improvement can proceed separately.'
  queue(state, ctx, 'notice', `classification/${issue.finding}/${issue.revision}`,
    { kind: 'comment', number: issue.receipt.number, text: `PR #${state.pull!.number}: ${status}` })
}

export function updateRelatedIssue(state: PrState, ctx: PrContext, input: z.infer<typeof linkedStatusSchema>): PrResult {
  const issue = state.issues.find(row => row.finding === input.finding)
  if (!issue?.receipt || issue.receipt.number !== input.number || !sameName(issue.receipt.repository, ctx.repository))
    throw new Error('The linked Issue has no matching GitHub receipt')
  if (!ctx.maintainer && !sameName(ctx.actor, issue.assignee)) throw new Error('Only the linked assignee or a maintainer may decide its disposition')
  if (issue.status === input.status) return { reason: 'The requested disposition is already recorded.' }
  issue.status = input.status
  issue.disposition = { actor: ctx.actor, at: ctx.at, detail: input.detail }
  if (issue.introducedSevere || issue.blocking || issue.specVersion !== ctx.specVersion) {
    invalidatePass(state, ctx)
    if (input.status === 'resolved' && !state.repair && !blockers(state, ctx.specVersion).length)
      return { step: 'acceptance', reason: 'Related blocker resolved. Independently verify the original PR again.' }
    if (!state.repair) return waiting('The linked finding continues to block acceptance under the current Spec.')
  }
  return { reason: 'Recorded disposition of the related Issue.' }
}

export function returnRepair(state: PrState, ctx: PrContext, input: z.infer<typeof repairSchema>, fact: PullFact): PrResult {
  const assignmentId = assignment(ctx)
  if (!state.repair) throw new Error('No suspended review requires repair')
  requireTarget(state, ctx, fact)
  if (fact.state === 'closed') return observeWorkflowPull(state, ctx, fact)
  observeWorkflowPull(state, ctx, fact)
  state.repair.handback = { detail: input.detail, assignmentId, at: ctx.at }
  const linked = state.issues.find(row => row.finding === `repair-${state.repair!.reportId}`)
  if (linked) {
    linked.status = 'resolved'
    linked.disposition = { actor: ctx.actor, detail: input.detail, at: ctx.at }
  }
  return { step: 'acceptance', reason: 'Repair returned. The independent acceptance assignment must verify the current Spec and commit.' }
}

export function acceptMergeRisk(state: PrState, ctx: PrContext, input: z.infer<typeof riskSchema>): PrResult {
  const followup = state.mergeFollowup
  if (!ctx.maintainer || !followup || followup.status !== 'pending' || state.pull?.state !== 'merged' ||
    input.sha !== followup.sha || input.sha !== state.pull.sha) throw new Error('An authenticated maintainer must accept the pending risk for this merged head')
  Object.assign(followup, { status: 'risk-accepted', actor: ctx.actor, at: ctx.at, detail: input.detail })
  return { step: 'merged', reason: 'Maintainer accepted the recorded risk for the merged head.' }
}

export function applyPrReceipt(state: PrState, ctx: PrContext, effectId: string, receipt: GithubReceipt, fact?: PullFact): PrResult {
  const effect = state.effects.find(row => row.id === effectId)
  if (!effect || !sameName(effect.repository, receipt.repository) || !sameName(ctx.repository, receipt.repository) ||
    (effect.action.kind !== 'issue' && effect.action.number !== receipt.number)) throw new Error('Unexpected GitHub effect receipt')
  if (effect.receipt) {
    if (effect.receipt.id !== receipt.id || effect.receipt.number !== receipt.number) throw new Error('Conflicting GitHub receipt')
    return { reason: 'The GitHub operation was already confirmed.' }
  }
  if (effect.purpose === 'review' && !fact) throw new Error('Re-read the original pull before confirming a review')
  effect.receipt = receipt
  if (effect.purpose === 'related-issue') {
    const linked = state.issues.find(row => row.finding === effect.reference)!
    linked.receipt = receipt
    publishClassification(state, ctx, linked)
    notice(state, ctx, `related/${linked.finding}`, `Related Issue #${receipt.number} tracks ${linked.blocking ? 'a blocking finding' : 'an independent improvement'} for PR #${state.pull!.number}.`)
    if (state.repair && linked.finding === `repair-${state.repair.reportId}`) return { step: 'repair', reason: 'Verified the repair Issue creation receipt. Assign repair.' }
  }
  if (effect.purpose === 'review') {
    const report = state.reports.find(row => row.id === effect.reference)!
    const update = observeWorkflowPull(state, ctx, fact!)
    report.review = receipt
    if (fact!.state === 'merged' && passed(state, ctx)) return observeWorkflowPull(state, ctx, fact!)
    if (update.step) return update
    if (currentReport(state, ctx)?.id === report.id && passed(state, ctx) && fact!.state === 'open')
      return { step: 'awaiting-merge', reason: 'Current Spec and head have a published three-check acceptance. Awaiting manual merge.' }
  }
  return { reason: 'Recorded the GitHub receipt.' }
}

export const prActionSchema = z.discriminatedUnion('kind', [
  developmentSchema, acceptanceSchema, repairSchema, linkedIssueSchema, linkedStatusSchema, riskSchema,
])
export type PrAction = z.infer<typeof prActionSchema>
export function applyPrAction(state: PrState, ctx: PrContext, input: PrAction, fact: PullFact | undefined,
  role: 'spec' | 'development' | 'acceptance' | 'repair' | 'main' | 'human'): PrResult {
  const action = prActionSchema.parse(input)
  switch (action.kind) {
    case 'development':
      if (role !== 'development' || !fact) throw new Error('Expected development assignment and verified pull')
      return submitDevelopment(state, ctx, action, fact)
    case 'acceptance':
      if (role !== 'acceptance' || !fact) throw new Error('Expected independent acceptance assignment and verified pull')
      return acceptDevelopment(state, ctx, action, fact)
    case 'repair':
      if (role !== 'repair' || !fact) throw new Error('Expected repair assignment and verified pull')
      return returnRepair(state, ctx, action, fact)
    case 'linked-issue':
      if (role !== 'main') throw new Error('Only the main agent may authorize a linked Issue')
      return openRelatedIssue(state, ctx, action)
    case 'linked-status':
      if (role !== 'human') throw new Error('Expected a verified linked Issue disposition')
      return updateRelatedIssue(state, ctx, action)
    case 'accept-risk':
      if (role !== 'human') throw new Error('Expected an authenticated human maintainer')
      return acceptMergeRisk(state, ctx, action)
  }
}
