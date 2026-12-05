/** Connect authenticated source facts and durable workflow effects to the transactional engine. */
import { z } from 'zod'
import type { Engine, Ticket, Trigger } from '../core/index.ts'
import { specActionSchema } from '../core/workflow-spec.ts'
import { CliError, type Commands } from '../infra/commands.ts'
import { deliverGithub, readWorkflowPull, type GithubEffect } from '../workflow/github.ts'
import { prWorkerSchema } from '../workflow/pr.ts'
import type { Store } from './store.ts'
import { syncSpecReviews, specReviewConfig, publicSpecReviewUrl } from './workflow-spec-transport.ts'

const permissionSchema = z.object({
  permission: z.string(), role_name: z.string().optional(), user: z.object({
    login: z.string(), permissions: z.object({ maintain: z.boolean().optional(), admin: z.boolean().optional() }).optional()
  })
})
export async function workflowMaintainer(commands: Pick<Commands, 'api' | 'deployment'>, repository: string, login: string): Promise<boolean> {
  if (commands.deployment.repository.toLowerCase() !== repository.toLowerCase() || !/^[\w-]+$/.test(login)) return false
  try {
    const result = await commands.api(permissionSchema, `collaborators/${login}/permission`)
    return result.user.login.toLowerCase() === login.toLowerCase() && (['admin', 'maintain'].includes(result.permission)
      || ['admin', 'maintain'].includes(result.role_name ?? '') || !!result.user.permissions?.maintain || !!result.user.permissions?.admin)
  } catch (error) { if (error instanceof CliError && error.code === 404) return false; throw error }
}
export const stageActionSchema = z.union([specActionSchema, prWorkerSchema])
export const stageReportSchema = z.object({ eventId: z.string().trim().min(1).max(128), action: stageActionSchema }).strict()
export type StageReport = z.infer<typeof stageReportSchema>

/** Serializes each poll pass; fenced transaction callbacks reconcile the latest persisted ticket after every network read. */
export class WorkflowRuntime {
  private readonly polled = new Map<string, { at: number; revision: string }>()
  constructor(private readonly store: Pick<Store, 'tickets' | 'threads'>, private readonly engine: Pick<Engine, 'workflow'>,
    private readonly commands: Pick<Commands, 'api' | 'deployment' | 'pages'>) { }
  async permissionFor(trigger: Trigger): Promise<boolean> {
    if (!trigger.human || trigger.source !== 'github' || trigger.meta.kind !== 'conversation' ||
      !/^(?:@[\w-]+\s+)?\/(?:accept(?:-risk)?|suspend|clarify|resolve)(?:\s|$)/i.test(trigger.text.trim())) return false
    const thread = this.store.threads.get(`github:${trigger.meta.number}`)
    if (!thread?.workflowIntake && !thread?.workflowLink) return false
    return workflowMaintainer(this.commands, this.commands.deployment.repository, trigger.actor.id)
  }
  async report(ticketId: string, assignmentId: string, payload: StageReport): Promise<Ticket> {
    const { eventId, action } = stageReportSchema.parse(payload)
    const ticket = this.store.tickets.get(ticketId), flow = ticket?.workflow
    if (!flow || !ticket) throw new Error('No workflow on ticket')
    if (flow.repository.toLowerCase() !== this.commands.deployment.repository.toLowerCase()) throw new Error('Deployment repository differs from the workflow')
    if (action.kind === 'spec.submit' || action.kind === 'spec.ask' || action.kind === 'spec.finalize-reviewed')
      return this.engine.workflow.specReport(ticketId, assignmentId, eventId, action)
    if (flow.activeAssignmentId !== assignmentId || flow.decisions.some(d => d.eventId === eventId && d.assignmentId === assignmentId))
      return this.engine.workflow.prAction(ticketId, assignmentId, eventId, action)
    const revision = flow.decisions.at(-1)?.id
    const number = action.kind === 'development' ? action.number : flow.pr?.pull?.number
    if (!number) throw new Error('No original pull request')
    const fact = await readWorkflowPull(this.commands, number)
    const latest = this.store.tickets.get(ticketId)?.workflow
    if (latest?.activeAssignmentId === assignmentId && latest.decisions.at(-1)?.id !== revision) throw new Error('Workflow changed while reading GitHub; retry the report')
    return this.engine.workflow.prAction(ticketId, assignmentId, eventId, action, fact, action.kind)
  }

  async sync(): Promise<void> {
    const failures: unknown[] = []
    const now = Date.now()
    for (const ticket of this.store.tickets.list()) {
      const flow = ticket.workflow
      if (!flow || flow.repository.toLowerCase() !== this.commands.deployment.repository.toLowerCase()) continue
      const pending = flow.notices.some(item => !item.receipt) || flow.pr?.effects.some(item => !item.receipt)
      if (!pending && (ticket.ended || (!flow.pr?.pull && !flow.spec?.rounds.some(item => !item.receipt)))) continue
      const revision = flow.decisions.at(-1)?.id ?? ''
      const last = this.polled.get(ticket.id)
      if (last?.revision === revision && now - last.at < 60_000) continue
      this.polled.set(ticket.id, { revision, at: now })
      try { await this.syncTicket(ticket) } catch (error) { failures.push(error) }
    }
    if (failures.length) throw new AggregateError(failures, `Workflow synchronization pending: ${String(failures[0])}`)
  }
  private async syncTicket(ticket: Ticket): Promise<void> {
    const flow = ticket.workflow!
    const current = () => this.store.tickets.get(ticket.id)!.workflow!
    const snapshot = () => current().decisions.at(-1)?.id
    const failures: unknown[] = []
    if (!ticket.ended && flow.pr?.pull) {
      try {
        const before = snapshot()
        const fact = await readWorkflowPull(this.commands, flow.pr.pull.number)
        if (snapshot() === before) this.engine.workflow.observePull(ticket.id, fact)
      } catch (error) { failures.push(error) }
    }
    if (!ticket.ended && flow.spec?.rounds.some(round => !round.receipt)) {
      try {
        const config = specReviewConfig()
        if (!config) throw new Error('Set CODE_VISUAL_REVIEW_URL and CODE_VISUAL_REVIEW_SERVICE_TOKEN for document review.')
        const spec = flow.spec
        for (const round of spec.rounds.filter(item => !item.receipt)) {
          try {
            await syncSpecReviews({ ...spec, rounds: [round] }, config, (id, url) => {
              this.engine.workflow.acknowledgeDocument(ticket.id, id, url, publicSpecReviewUrl(round.request.problemId))
            }, receipt => this.engine.workflow.handback(ticket.id, receipt))
          } catch (error) { failures.push(error) }
        }
      } catch (error) { failures.push(error) }
    }
    const tried = new Set<string>()
    for (; ;) {
      const state = current()
      const effect: GithubEffect | undefined = state.notices.find(item => !item.receipt && !tried.has(item.effect.id))?.effect
        ?? state.pr?.effects.find(item => !item.receipt && !tried.has(item.id))
      if (!effect) break
      tried.add(effect.id)
      try {
        const receipt = await deliverGithub(this.commands, effect)
        const version = snapshot()
        const fact = effect.action.kind === 'review' ? await readWorkflowPull(this.commands, effect.action.number) : undefined
        if (fact && version !== snapshot()) throw new Error('Workflow changed while confirming a GitHub review')
        this.engine.workflow.githubReceipt(ticket.id, effect.id, receipt, fact)
      } catch (error) { failures.push(error) }
    }
    if (failures.length) throw failures[0]
  }
}
