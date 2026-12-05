/** Durable issue workflow, linked to the existing Ticket and its assignment history. */
import { key } from './ids.ts'
import type { SpecState } from './workflow-spec.ts'
import type { PrState } from '../workflow/pr.ts'
import type { GithubEffect, GithubReceipt } from '../workflow/github.ts'
import type { Ticket } from './model.ts'

export type WorkflowRole = 'spec' | 'development' | 'acceptance' | 'repair'
export interface WorkflowDecision {
  id: string; eventId: string; at: string; actor: WorkflowRole | 'main' | 'maintainer'; assignmentId?: string
  source: string; rule: string; rationale: string; outcome: string; inputs: string[]; previous?: string; spec?: string; sha?: string
  evidence?: unknown
}
export interface Workflow {
  repository: string; issue: number; proposer: string; maintainer: string; bot: string
  phase: string; role?: WorkflowRole; activeAssignmentId?: string; decisions: WorkflowDecision[]
  spec?: SpecState; pr?: PrState
  pendingReplies?: { question: string; triggerId: string }[]
  notices: { effect: GithubEffect; receipt?: GithubReceipt; sentAt?: string }[]
}
export const issueRef = (flow: Pick<Workflow, 'repository' | 'issue'>): string => `${flow.repository}#${flow.issue}`
export const developmentBranch = (ticket: Ticket): string => `agent/${ticket.execution?.name ?? ticket.id}`
export const developmentReminderId = (assignmentId: string): string => key('development-handoff', assignmentId)
/** Find the handback that resumed this Spec assignment, including tickets persisted before this action existed. */
export function returnedSpecReceipt(flow?: Workflow) {
  if (flow?.role !== 'spec' || flow.spec?.pending) return
  const receipt = flow.spec?.rounds.at(-1)?.receipt
  if (!receipt || flow.spec?.reviewed?.fingerprint !== receipt.document.fingerprint) return
  const transition = flow.decisions.findLast(row => row.rule.startsWith('spec.') && row.outcome !== 'ignored')
  if (transition?.rule === 'spec.handback' && transition.outcome === 'resume' && transition.eventId === receipt.receiptId) return receipt
}
export const createWorkflow = (repository: string, issue: number, proposer: string, bot: string, maintainer: string): Workflow =>
  ({ repository, issue, proposer, bot, maintainer, phase: 'spec', role: 'spec', decisions: [], notices: [] })
export type DecisionInput = Pick<WorkflowDecision, 'eventId' | 'actor' | 'assignmentId' | 'rule' | 'rationale' | 'outcome' | 'inputs' | 'evidence'>
export function appendDecision(ticket: Ticket, input: DecisionInput, at: string): WorkflowDecision {
  const flow = ticket.workflow!
  const source = issueRef(flow)
  const id = key(source, input.assignmentId ?? '', input.eventId, input.rule)
  const found = flow.decisions.find(row => row.id === id)
  if (found) return found
  const row: WorkflowDecision = {
    ...input, id, source, at, previous: flow.decisions.at(-1)?.id,
    spec: flow.spec?.delivered?.fingerprint, sha: flow.pr?.pull?.sha
  }
  flow.decisions.push(row)
  return row
}
