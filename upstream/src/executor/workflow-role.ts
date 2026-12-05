/** Role-specific assignment context and independent acceptance checkouts. */
import type { Context } from '@deepseek-ai/cordis'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import { mkdir, mkdtemp, rename, rm, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { z } from 'zod'
import type { Assignment, Ticket } from '../core/model.ts'
import { returnedSpecReceipt, type Workflow, type WorkflowRole } from '../core/workflow.ts'

export const roleSession = (ticketId: string, assignment?: Assignment): string =>
  `worker-${ticketId}${assignment?.role ? `~${assignment.id}` : ''}`
export function roleDirectory(ticket: Ticket, assignment?: Assignment): string {
  const base = ticket.execution?.directory ?? ''
  return assignment?.role === 'acceptance' ? `${base}.review-${assignment.id}` : base
}
const roleSkills = z.partialRecord(z.enum(['spec', 'development', 'acceptance', 'repair']), z.array(z.string().min(1)))
export function requiredSkills(role: WorkflowRole, config = process.env.SUPERAGENT_ROLE_SKILLS): string[] {
  return roleSkills.parse(config ? JSON.parse(config) : {})[role] ?? (role === 'spec' ? ['dsh-superagent-spec-design'] : [])
}
export function verifySkills(required: readonly string[], available: readonly string[]): void {
  const missing = required.filter(skill => !available.includes(skill))
  if (missing.length) throw new Error(`Missing required workflow skills: ${missing.join(', ')}. Install or configure the skills, then retry this assignment.`)
}
export async function verifyRoleSkills(scope: Context | undefined, required: string[], cwd: string, signal: AbortSignal): Promise<void> {
  if (!required.length) return
  const skills = scope ? await scope.skills.list({ cwd, scope: scopeOf(scope), signal }) : []
  verifySkills(required, skills.filter(skill => skill.invocation.modelInvocable).map(skill => skill.name))
}
/** Instructions used both at dispatch and for the single incomplete development handoff reminder. */
export function developmentHandoff(assignment: Assignment, flow: Workflow, branch: string): string {
  const number = flow.pr?.pull?.number
  const report = JSON.stringify({ eventId: `deliver-${assignment.id}`, action: { kind: 'development',
    number: number ?? 'PR_NUMBER' } }).replace('"PR_NUMBER"', 'PR_NUMBER')
  return [
    `Deliver Spec ${assignment.spec}. The report tool binds its version to your assignment. Publish the intended commits from ${branch} to ${flow.repository} using the configured worker git and gh (bot ${flow.bot}). Verify the remote branch head equals the local commit.`,
    number ? `Update the same open PR #${number}.` : `Look up the open PR for that exact head branch and repository. Reuse it if it exists; otherwise open one against the repository's default branch. Read the actual PR number from GitHub.`,
    `Call orchestrator_stage_report with ${report}${number ? '.' : ' replacing PR_NUMBER with that integer.'} Confirm the response phase is acceptance. If a command fails, report the exact blocking operation and reason without credentials.`,
  ].join('\n')
}
function acceptanceHandoff(assignment: Assignment, flow: Workflow): string {
  const pull = flow.pr?.pull
  if (!pull || !assignment.spec || !assignment.sha) throw new Error('Acceptance requires a bound PR, Spec fingerprint and commit')
  const report = JSON.stringify({ eventId: `review-${assignment.id}`, action: { kind: 'acceptance',
    checks: { cases: { status: 'CASE_STATUS', detail: 'CASE_EVIDENCE' }, code: { status: 'CODE_STATUS', detail: 'CODE_EVIDENCE' },
      security: { status: 'SECURITY_STATUS', detail: 'SECURITY_EVIDENCE', introducedSevere: 'BOOLEAN' } } } }).replace(/"([A-Z_]+)"/g, '$1')
  return [
    `Review ${flow.repository} PR #${pull.number} at exactly ${assignment.sha} against Spec ${assignment.spec}. Read the PR diff and the delivered acceptance criteria.`,
    'Call orchestrator_stage_report with the following arguments. The tool binds the Spec and commit from your assignment and looks up the PR. Replace each capitalized symbol with your observed value.',
    report,
    'Use "pass", "fail" or "unavailable" for each status. For cases, identify the criterion, actual command or steps, expected and observed results. For code and security, identify the changed paths or lines inspected, what you checked, and the result. Base each detail on work you performed on this head. A completed security check requires a true or false introducedSevere.',
    'For a failed check, set action.failure to "implementation" for a deviation from the Spec, or "spec" for a missing or conflicting requirement. Identify the exact discrepancy. A newly introduced severe security defect requires implementation correction.',
    'If a check cannot run, use "unavailable" and record the operation attempted and actual blocker. Omit introducedSevere if security could not be assessed. Use action.repair "direct" for a repair assignment or "issue" for a linked repair Issue. Independent acceptance resumes after repair.',
    'Confirm that the tool returns the ticket and phase. The workflow computes the conclusion and publishes the redacted PR review.',
  ].join('\n')
}
export function roleInstructions(assignment: Assignment, flow?: Workflow, branch?: string): string {
  const instruction = {
    spec: 'Design the Spec. Ask the proposer for unresolved decisions. Submit the actual document and acceptance criteria.',
    development: 'Implement the delivered Spec on the designated branch. Create or update the one bound pull request. Never close or merge it.',
    acceptance: 'Independently inspect this detached checkout against the delivered Spec. Run case tests, review code and perform defensive security review. Record the evidence for each check. Report a tool failure when checks cannot run.',
    repair: 'Repair the failed acceptance capability and report what was restored so independent acceptance can run again.',
  }
  const receipt = assignment.role === 'spec' && assignment.id === flow?.activeAssignmentId ? returnedSpecReceipt(flow) : undefined
  const handback = receipt ? [
    `code-visual review round ${receipt.round}, revision ${receipt.revision}, was returned by ${receipt.assignee}. ` +
      (receipt.sentFingerprint === receipt.document.fingerprint ? 'The reviewer returned the document unchanged.' : 'The returned document includes reviewer edits. Read the returned version.'),
    'The common severe-security-defect criterion is supplied by the workflow. Its presence is not reviewer feedback.',
    'If the returned version is ready for development, call orchestrator_stage_report with these arguments to deliver the exact reviewed version:',
    JSON.stringify({ eventId: `finalize-${receipt.receiptId}`, action: { kind: 'spec.finalize-reviewed', receiptId: receipt.receiptId,
      fingerprint: receipt.document.fingerprint, rationale: 'The returned document settles the requirements and is ready for development.' } }),
    'If a business decision is still outstanding, ask the proposer. If further material changes are needed, submit the changed document for review with the reason.',
  ] : []
  const delivery = assignment.role === 'development' && flow && branch ? [developmentHandoff(assignment, flow, branch)] : []
  const review = assignment.role === 'acceptance' && flow ? [acceptanceHandoff(assignment, flow)] : []
  return [instruction[assignment.role!], ...delivery, ...review, ...handback, 'Use orchestrator_stage_report with a fresh eventId for each decision and reuse it only when retrying that decision. The assignment ends at handoff.',
    'Only the repository maintainer merges. Never merge or enable auto-merge. Publish workflow conclusions through stage reports only.'].join('\n')
}
type Git = (args: string[], cwd: string) => Promise<string>
export async function prepareAcceptance(directory: string, repository: string, sha: string, git: Git): Promise<void> {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !/^[0-9a-f]{40}$/.test(sha)) throw new Error('Invalid acceptance checkout binding')
  const parent = dirname(directory)
  await mkdir(parent, { recursive: true })
  const exists = await stat(directory).then(() => true, error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return false
  })
  const remote = `https://github.com/${repository}.git`
  if (!exists) {
    const staging = await mkdtemp(`${directory}.preparing-`)
    try {
      await git(['init', '--quiet'], staging)
      await git(['remote', 'add', 'origin', remote], staging)
      await git(['fetch', '--no-tags', '--depth=1', 'origin', sha], staging)
      await git(['checkout', '--detach', 'FETCH_HEAD'], staging)
      await rename(staging, directory)
    } finally { await rm(staging, { recursive: true, force: true }) }
  }
  const head = await git(['rev-parse', 'HEAD'], directory)
  const origin = await git(['remote', 'get-url', 'origin'], directory)
  const status = await git(['status', '--porcelain=v1', '--ignored', '--untracked-files=all'], directory)
  if (head.trim() !== sha || origin.trim() !== remote || status.trim()) throw new Error('Acceptance requires a clean checkout of the assigned commit')
}
