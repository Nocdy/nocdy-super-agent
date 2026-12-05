/** Stage changes run in the same repository transaction as the corresponding audit and dispatch. */
import { type z } from 'zod'
import {
  applyPrAction, applyPrReceipt, newPrState, observeWorkflowPull, updateRelatedIssue, type PrContext, type PrResult, type prActionSchema,
  type RelatedIssue
} from '../workflow/pr.ts'
import type { GithubReceipt, PullFact } from '../workflow/github.ts'
import { key } from './ids.ts'
import { latestAssignment, type Decision, type Ticket, type Trigger } from './model.ts'
import { EnginePart, type EngineOptions } from './part.ts'
import type { Tickets } from './tickets.ts'
import { appendDecision, createWorkflow, developmentBranch, issueRef, returnedSpecReceipt, type WorkflowDecision, type WorkflowRole } from './workflow.ts'
import { applySpecAction, applySpecHandback, applySpecReply, type ReviewReceipt, type SpecAction, type SpecTransition } from './workflow-spec.ts'

const isAccept = (text: string) => /^(?:@[\w-]+\s+)?\/accept\s*$/i.test(text.trim())

/** Coordinates one repository-scoped root issue, its role assignments and audited transitions. Engine owns intake transactions. */
export class WorkflowStages extends EnginePart {
  constructor(options: EngineOptions, private readonly tickets: Tickets) { super(options) }

  intake(trigger: Trigger, maintainer: boolean): boolean {
    if (trigger.source !== 'github' || trigger.meta.isPr !== false || !Number.isSafeInteger(trigger.meta.number)) return false
    const config = this.options.reviewedPr?.()
    if (!config) return false
    const thread = this.thread(trigger.threads[0]!)
    const issue = Number(trigger.meta.number)
    if (thread.workflowLink) {
      const parent = this.require(thread.workflowLink.ticketId)
      const linked = parent.workflow?.pr?.issues.find(item => item.finding === thread.workflowLink!.finding)
      if (parent.workflow?.repository.toLowerCase() !== config.repository.toLowerCase() ||
        linked?.receipt?.repository.toLowerCase() !== config.repository.toLowerCase()) {
        this.repo.triggers.saveDisposition(trigger.id, { at: this.now(), fanout: [] })
        return true
      }
      const match = /^\/(suspend|clarify|resolve)\s+([\s\S]+)$/i.exec(trigger.text.trim())
      if (linked && match && trigger.human && trigger.meta.kind === 'conversation' && linked.receipt?.number === issue) {
        if ((!parent.ended || !linked.blocking && !linked.introducedSevere) && (maintainer || trigger.actor.id.toLowerCase() === linked.assignee.toLowerCase())) {
          const status = match[1]!.toLowerCase() === 'suspend' ? 'suspended' : match[1]!.toLowerCase() === 'clarify' ? 'clarification' : 'resolved'
          this.prAction(parent.id, undefined, trigger.id, { kind: 'linked-status', finding: linked.finding, number: issue, status, detail: match[2]! },
            undefined, trigger.actor.id, maintainer)
          if (thread.workflowLink.childId) {
            const child = this.require(thread.workflowLink.childId)
            if (!child.ended) this.tickets.stop(child.id, `Linked finding ${status} by ${trigger.actor.id}`)
          }
        }
        this.repo.triggers.saveDisposition(trigger.id, { at: this.now(), fanout: [parent.id] })
        return true
      }
      if (!trigger.human || !thread.workflowLink.childId) {
        this.repo.triggers.saveDisposition(trigger.id, { at: this.now(), fanout: [parent.id] })
        return true
      }
      return false
    }
    const selected = trigger.meta.kind === 'issue' && trigger.human && config.enabled &&
      (!config.allowed(trigger) || trigger.meta.reviewedPr === true || /^(?:@[\w-]+\s+)?\/develop(?:\s|$)/im.test(trigger.text))
    if (!thread.workflowIntake && !selected) return false
    const origin = thread.workflowIntake
    if (origin && origin.repository.toLowerCase() !== config.repository.toLowerCase()) {
      this.repo.triggers.saveDisposition(trigger.id, { at: this.now(), fanout: [] })
      return true
    }
    const at = this.now()
    thread.lastAt = trigger.at > (thread.lastAt ?? '') ? trigger.at : thread.lastAt
    const intake = thread.workflowIntake ??= { repository: config.repository, issue, origin: trigger.id, proposer: trigger.actor.id, decisions: [] }
    this.repo.threads.save(thread)
    this.repo.triggers.saveDisposition(trigger.id, { at, fanout: intake.ticketId ? [intake.ticketId] : [] })
    if (intake.ticketId) {
      const ticket = this.require(intake.ticketId)
      if (!ticket.ended && trigger.human && trigger.meta.kind === 'conversation') this.issueReply(ticket, trigger, maintainer)
      return true
    }
    if (!trigger.human || !config.enabled) return true
    const addressed = /^\s*(?:@[\w-]+\s+)?\/develop(?:\s|$)/im.test(trigger.text)
    const gate = this.policy().gate(addressed && !trigger.addressed ? { ...trigger, addressed: 'direct' } : trigger, thread, [])
    const direct = selected && config.allowed(trigger) && gate.admissible && gate.strength === 'explicit'
    const accepted = trigger.meta.kind === 'conversation' && isAccept(trigger.text) && maintainer
    const source = this.repo.triggers.get(intake.origin)!
    if (!direct && !accepted) {
      if (!selected && !isAccept(trigger.text)) return true
      const decision: WorkflowDecision = {
        id: key(config.repository, trigger.id, 'await-acceptance'), eventId: trigger.id, at, source: issueRef(intake),
        actor: 'main', rule: 'maintainer-acceptance', rationale: 'Waiting for verified maintainer acceptance on the original issue.',
        outcome: 'awaiting-acceptance', inputs: [trigger.id], previous: intake.decisions.at(-1)?.id
      }
      intake.decisions.push(decision)
      this.repo.threads.save(thread)
      return true
    }
    const ticketId = key('reviewed-issue', config.repository.toLowerCase(), String(issue))
    const id = key(ticketId, 'accept')
    const mandate = {
      strength: 'explicit' as const, policyVersion: this.policy().version,
      basis: direct && gate.admissible ? gate.basis : { via: 'followup' as const, authority: 'repository-maintainer' }, actor: trigger.actor, scope: source.text
    }
    const triggerIds = [...new Set([source.id, trigger.id])]
    const decision: Decision = {
      id, evalId: key(id, 'intake'), threadKey: thread.key, triggerIds, policyVersion: mandate.policyVersion,
      at, kind: 'accept', reason: [{ code: 'explicitRouted' }], strength: 'explicit', ticketId, mandate
    }
    this.repo.decisions.save(decision)
    this.tickets.create(ticketId, id, mandate, { triggerIds, primary: source.id },
      { kind: 'accept', name: `issue-${issue}`, title: source.text.split('\n')[0]!.slice(0, 160), scope: source.text, reason: 'Issue accepted' }, at,
      createWorkflow(config.repository, issue, source.actor.id, config.bot, accepted ? trigger.actor.id : config.maintainer ?? config.repository.split('/')[0]!))
    this.repo.triggers.saveDisposition(trigger.id, { at, decisionId: id, fanout: [ticketId] })
    return true
  }

  private context(ticket: Ticket) {
    const flow = ticket.workflow!
    return { ticketId: ticket.id, assignmentId: flow.activeAssignmentId ?? latestAssignment(ticket)?.id ?? '', issue: issueRef(flow), proposer: flow.proposer, at: this.now(),
      returnedReceiptId: returnedSpecReceipt(flow)?.receiptId }
  }

  specReport(ticketId: string, assignmentId: string, eventId: string, action: SpecAction): Ticket {
    return this.repo.atomic(() => {
      const ticket = this.require(ticketId)
      if (!this.validReport(ticket, assignmentId, eventId, action)) return ticket
      if (ticket.workflow!.role !== 'spec') throw new Error('Only a Spec assignment can submit this report')
      this.specChange(ticket, eventId, action.kind, applySpecAction(ticket.workflow!.spec, this.context(ticket), action), action)
      return this.require(ticketId)
    })
  }

  private validReport(ticket: Ticket, assignmentId: string, eventId: string, action: unknown): boolean {
    const flow = ticket.workflow
    const assignment = ticket.assignments.find(item => item.id === assignmentId)
    if (!flow || !assignment?.role) throw new Error('Unknown workflow assignment')
    if (flow.decisions.some(row => row.assignmentId === assignmentId && row.eventId === eventId)) return false
    if (!ticket.ended && flow.activeAssignmentId === assignmentId && assignment.state !== 'ended') return true
    const historical = appendDecision(ticket, {
      eventId, assignmentId, actor: assignment.role, rule: 'stale-report', outcome: 'history', rationale: 'Report belongs to an inactive assignment.',
      inputs: [assignmentId], evidence: action
    }, this.now())
    historical.spec = assignment.spec
    historical.sha = assignment.sha
    this.repo.tickets.save(ticket)
    return false
  }

  private issueReply(ticket: Ticket, trigger: Trigger, _maintainer: boolean): void {
    const flow = ticket.workflow!
    const risk = /^\/accept-risk\s+([a-f0-9]{40})\s+([\s\S]+)$/.exec(trigger.text.trim())
    if (risk && _maintainer) {
      this.prAction(ticket.id, undefined, trigger.id, { kind: 'accept-risk', sha: risk[1]!, detail: risk[2]! }, undefined, trigger.actor.id, true)
      return
    }
    if (flow.spec?.pending?.kind !== 'issue') return
    const question = flow.spec.pending.id
    const notice = flow.notices.find(item => item.effect.id === key(ticket.id, 'question', question))
    const questionSentAt = notice?.sentAt
    const reply = {
      eventId: trigger.id, author: trigger.actor.id, issue: issueRef(flow), text: trigger.text, at: notice?.receipt && Number.isSafeInteger(trigger.meta.commentId) ? undefined : trigger.at, questionSentAt, questionCommentId: notice?.receipt?.id,
      commentId: typeof trigger.meta.commentId === 'number' ? trigger.meta.commentId : undefined
    }
    const result = applySpecReply(flow.spec, this.context(ticket), reply)
    if (result.outcome !== 'ignored') this.specChange(ticket, trigger.id, 'spec.reply', result)
    else if (!notice?.receipt && trigger.actor.id.toLowerCase() === flow.proposer.toLowerCase()) {
      (flow.pendingReplies ??= []).push({ question, triggerId: trigger.id })
      this.repo.tickets.save(ticket)
    }
  }

  acknowledgeDocument(ticketId: string, operationId: string, url: string, publicUrl?: string): void {
    this.repo.atomic(() => {
      const ticket = this.require(ticketId), flow = ticket.workflow
      const round = flow?.spec?.rounds.find(row => row.request.operationId === operationId)
      if (!flow || !round || round.url) return
      round.url = url
      if (!ticket.ended && flow.spec?.pending?.id === operationId) {
        ticket.attention = { id: operationId, question: `Document review: ${url}` }
        this.notice(ticket, operationId, `@${round.request.assignee} Please open your assigned document in the code-visual review workbench.${publicUrl ? ` ${publicUrl}` : ''}`)
      }
      this.repo.tickets.save(ticket)
    })
  }

  handback(ticketId: string, receipt: ReviewReceipt): void {
    this.repo.atomic(() => {
      const ticket = this.require(ticketId), flow = ticket.workflow
      if (!flow?.spec || ticket.ended) return
      const result = applySpecHandback(flow.spec, this.context(ticket), receipt)
      if (result.state !== flow.spec) this.specChange(ticket, receipt.receiptId, 'spec.handback', result)
    })
  }

  private notice(ticket: Ticket, id: string, text: string): void {
    const flow = ticket.workflow!
    if (!flow.notices.some(row => row.effect.id === id)) flow.notices.push({ effect: { id, repository: flow.repository, action: { kind: 'comment', number: flow.issue, text } } })
  }

  private prContext(ticket: Ticket, eventId: string, actor: string, assignmentId?: string, maintainer = false): PrContext {
    const flow = ticket.workflow!
    return {
      ticketId: ticket.id, repository: flow.repository, issue: flow.issue, bot: flow.bot, branch: developmentBranch(ticket),
      proposer: flow.proposer, specVersion: flow.spec?.delivered?.fingerprint ?? '', eventId, actor, assignmentId, at: this.now(), maintainer, maintainerLogin: flow.maintainer
    }
  }

  prAction(ticketId: string, assignmentId: string | undefined, eventId: string, action: z.infer<typeof prActionSchema>,
    fact?: PullFact, actor = 'main', maintainer = false): Ticket {
    return this.repo.atomic(() => {
      const ticket = this.require(ticketId), flow = ticket.workflow
      if (!flow) throw new Error('No workflow on ticket')
      if (assignmentId && !this.validReport(ticket, assignmentId, eventId, action)) return ticket
      if ((ticket.ended && action.kind !== 'linked-status') || flow.decisions.some(row => row.eventId === eventId && row.assignmentId === assignmentId)) return ticket
      if (assignmentId && action.kind !== flow.role) throw new Error('Report is outside the assigned role')
      const assigned = assignmentId ? ticket.assignments.find(item => item.id === assignmentId) : undefined
      if (action.kind === 'acceptance' && (action.specVersion !== assigned?.spec || action.sha !== assigned?.sha)) {
        throw new Error('Acceptance report must identify the Spec and commit of its assigned checkout')
      }
      const ctx = this.prContext(ticket, eventId, actor, assignmentId, maintainer)
      const state = flow.pr ??= newPrState()
      const result = applyPrAction(state, ctx, action, fact, assignmentId ? flow.role! : action.kind === 'linked-issue' ? 'main' : 'human')
      const inputs = [ctx.specVersion, ...state.pull ? [state.pull.sha] : []]
      const reported = appendDecision(ticket, {
        eventId, actor: assignmentId ? flow.role! : maintainer ? 'maintainer' : 'main', assignmentId,
        rule: action.kind, rationale: result.reason, outcome: result.step ?? flow.phase, inputs, evidence: { actor, action }
      }, ctx.at)
      if (action.kind === 'acceptance') { reported.sha = action.sha; reported.spec = action.specVersion }
      if (action.kind === 'linked-status') this.advanceLinked(ticket, result)
      else this.advancePr(ticket, result)
      return this.require(ticketId)
    })
  }

  observePull(ticketId: string, fact: PullFact): void {
    this.repo.atomic(() => {
      const ticket = this.require(ticketId), flow = ticket.workflow
      const previous = flow?.pr?.pull
      if (!flow?.pr || !previous || ticket.ended || (previous.sha === fact.sha && previous.state === fact.state)) return
      const eventId = key('pull', previous.sha, previous.state, fact.sha, fact.state, flow.decisions.at(-1)?.id ?? '')
      const ctx = this.prContext(ticket, eventId, 'github')
      const result = observeWorkflowPull(flow.pr, ctx, fact)
      appendDecision(ticket, {
        eventId, actor: 'main', rule: 'github.pull', rationale: result.reason, outcome: result.step ?? flow.phase,
        inputs: [String(fact.number), fact.sha, fact.state]
      }, ctx.at)
      // A new push by the developer still needs its explicit handoff; a new SHA invalidates any existing review.
      if (fact.state === 'open' && (flow.role === 'development' || flow.role === 'spec' || flow.role === 'repair' || flow.pr.repair && !flow.pr.repair.handback || flow.spec?.pending)) this.repo.tickets.save(ticket)
      else this.advancePr(ticket, result)
    })
  }

  githubReceipt(ticketId: string, id: string, receipt: GithubReceipt, fact?: PullFact): void {
    this.repo.atomic(() => {
      const ticket = this.require(ticketId), flow = ticket.workflow
      if (!flow || receipt.repository.toLowerCase() !== flow.repository.toLowerCase()) throw new Error('Mismatched GitHub receipt')
      const item = flow.notices.find(row => row.effect.id === id)
      if (item) {
        if (item.effect.action.kind !== 'comment' || item.effect.action.number !== receipt.number) throw new Error('Invalid notice receipt')
        item.receipt ??= receipt
        item.sentAt ??= this.now()
        const question = flow.spec?.pending
        if (question?.kind === 'issue' && id === key(ticket.id, 'question', question.id)) {
          const replies = flow.pendingReplies?.filter(row => row.question === question.id) ?? []
          flow.pendingReplies = flow.pendingReplies?.filter(row => row.question !== question.id)
          this.repo.tickets.save(ticket)
          for (const entry of replies) {
            const candidate = this.repo.triggers.get(entry.triggerId)
            if (candidate) this.issueReply(this.require(ticketId), candidate, false)
          }
        } else this.repo.tickets.save(ticket)
        return
      }
      const effect = flow.pr?.effects.find(row => row.id === id)
      if (!flow.pr || !effect || effect.receipt) return
      const ctx = this.prContext(ticket, id, 'github')
      const result = applyPrReceipt(flow.pr, ctx, id, receipt, fact)
      const linked = flow.pr.issues.find(row => row.receipt?.number === receipt.number && effect.purpose === 'related-issue')
      if (linked && (!ticket.ended || !linked.blocking && !linked.introducedSevere)) this.linkIssue(ticket, linked, receipt)
      appendDecision(ticket, {
        eventId: id, actor: 'main', rule: 'github.receipt', rationale: result.reason, outcome: result.step ?? flow.phase,
        inputs: [id, String(receipt.id), receipt.url]
      }, ctx.at)
      if (ticket.ended || (effect.purpose === 'review' && fact?.state === 'open' && (flow.role === 'development' || flow.role === 'spec'
        || flow.role === 'repair' || flow.spec?.pending || flow.pr.repair && !flow.pr.repair.handback))) this.repo.tickets.save(ticket)
      else this.advancePr(ticket, result)
    })
  }

  /** A bot-owned child may resolve only its own recorded finding after a successful delivery. */
  linkedCompletion(child: Ticket): void {
    const link = child.workflowParent!
    const parent = this.require(link.ticketId), flow = parent.workflow
    const thread = this.repo.threads.get(`github:${link.issue}`)
    const issue = flow?.pr?.issues.find(item => item.finding === link.finding)
    if (!flow || !issue || issue.owner !== 'bot' || issue.receipt?.number !== link.issue
      || issue.receipt.repository !== link.repository || thread?.workflowLink?.childId !== child.id) return
    const ctx = this.prContext(parent, key(child.id, 'delivered'), flow.bot)
    // Resolve from the stored dispatch and receipt. Source messages alone cannot supply a bot completion.
    const result = updateRelatedIssue(flow.pr!, ctx, {
      kind: 'linked-status', finding: issue.finding, number: link.issue, status: 'resolved',
      detail: child.assignments.at(-1)?.report?.summary ?? 'Linked assignment completed.'
    })
    appendDecision(parent, {
      eventId: ctx.eventId, actor: 'main', rule: 'linked-completion', inputs: [child.id, issue.receipt.url],
      rationale: result.reason, outcome: result.step ?? flow.phase
    }, ctx.at)
    this.advanceLinked(parent, result)
  }

  private advanceLinked(ticket: Ticket, result: PrResult): void {
    const flow = ticket.workflow!
    if (ticket.ended || flow.role === 'development' || flow.role === 'spec' || flow.role === 'repair' || flow.spec?.pending || flow.pr?.repair) {
      this.repo.tickets.save(ticket)
      return
    }
    this.advancePr(ticket, result)
  }

  private linkIssue(root: Ticket, issue: RelatedIssue, receipt: GithubReceipt): void {
    const ref = { source: 'github', id: String(receipt.number) }
    const thread = this.thread(ref)
    if (thread.workflowLink) return
    const isRepair = issue.finding === `repair-${root.workflow?.pr?.repair?.reportId}`
    const childId = issue.owner === 'bot' && !isRepair ? key(root.id, 'linked', issue.finding) : undefined
    thread.workflowLink = { ticketId: root.id, finding: issue.finding, childId }
    this.repo.threads.save(thread)
    if (!childId || this.repo.tickets.get(childId)) return
    const origin = key(childId, 'dispatch'), at = this.now(), decisionId = key(childId, 'authorized')
    const text = `Resolve the linked finding on ${receipt.url}. Basis: ${issue.basis}. Original requirement: ${root.id}.
Only a maintainer may merge.`
    const trigger: Trigger = {
      id: origin, source: ref.source, threads: [ref], actor: { source: 'github', id: root.workflow!.bot }, human: false, at, text,
      channel: { source: 'github', thread: thread.key, address: { number: ref.id } }, url: receipt.url, meta: { kind: 'workflow-dispatch', number: receipt.number, isPr: false }
    }
    this.repo.triggers.save(trigger)
    const mandate = { ...root.mandate, scope: text }
    this.repo.decisions.save({
      id: decisionId, threadKey: thread.key, triggerIds: [origin], kind: 'accept', ticketId: childId,
      evalId: key(origin), at, strength: mandate.strength, policyVersion: mandate.policyVersion, mandate, reason: [{ code: 'explicitRouted' }],
      audit: { parent: root.id, finding: issue.finding, receipt }
    })
    this.tickets.create(childId, decisionId, mandate, { triggerIds: [origin], primary: origin }, {
      kind: 'accept', title: `Linked finding #${receipt.number}`,
      scope: text, name: `finding-${receipt.number}`, reason: 'Authorized by parent workflow and creation receipt'
    }, at)
    const child = this.require(childId)
    child.workflowParent = { ticketId: root.id, repository: receipt.repository, issue: receipt.number, finding: issue.finding }
    this.repo.tickets.save(child)
  }

  private advancePr(ticket: Ticket, result: PrResult): void {
    const flow = ticket.workflow!
    if (!result.step) { this.repo.tickets.save(ticket); return }
    flow.phase = result.step === 'design' ? 'spec' : result.step
    const next = result.step === 'design' ? 'spec' : result.step
    delete ticket.attention
    this.tickets.handoff(ticket, ['spec', 'development', 'acceptance', 'repair'].includes(next) ? next as WorkflowRole : undefined, result.reason)
    if (next === 'merged' || next === 'closed') this.tickets.end(ticket.id, 'executor', next, this.now(), result.reason)
  }

  private specChange(ticket: Ticket, eventId: string, rule: string, result: SpecTransition, evidence?: unknown): void {
    const flow = ticket.workflow!
    const assignmentId = this.context(ticket).assignmentId
    flow.spec = result.state
    appendDecision(ticket, {
      eventId, actor: rule === 'spec.handback' || rule === 'spec.reply' ? 'main' : 'spec', assignmentId, rule, rationale: result.rationale,
      outcome: result.outcome, inputs: result.inputs, evidence
    }, this.now())
    if (result.outcome === 'ignored') { this.repo.tickets.save(ticket); return }
    if (result.outcome === 'wait') {
      const pending = result.state.pending!
      ticket.attention = { id: pending.id, question: result.publicQuestion ?? 'Document review pending.' }
      if (result.publicQuestion) this.notice(ticket, key(ticket.id, 'question', pending.id), result.publicQuestion)
      flow.phase = pending.kind === 'issue' ? 'awaiting-answer' : 'awaiting-document'
      this.tickets.handoff(ticket, undefined, rule)
      return
    }
    delete ticket.attention
    const next: WorkflowRole = result.outcome === 'develop' ? 'development' : 'spec'
    flow.phase = next
    this.tickets.handoff(ticket, next, rule)
  }
}
