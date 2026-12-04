/** Role-specific assignment context and independent acceptance checkouts. */
import type { Context } from '@deepseek-ai/cordis'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import { mkdir, mkdtemp, rename, rm, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { z } from 'zod'
import type { Assignment, Ticket } from '../core/model.ts'
import type { WorkflowRole } from '../core/workflow.ts'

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
export function roleInstructions(assignment: Assignment): string {
  const instruction = {
    spec: 'Design the Spec. Ask the proposer for unresolved decisions. Submit the actual document and acceptance criteria.',
    development: 'Implement the delivered Spec on the designated branch. Create or update the one bound pull request. Never close or merge it.',
    acceptance: 'Independently inspect this detached checkout against the delivered Spec. Run case tests, review code and perform defensive security review. Record the evidence for each check. Report a tool failure when checks cannot run.',
    repair: 'Repair the failed acceptance capability and report what was restored so independent acceptance can run again.',
  }
  return [instruction[assignment.role!], 'Use orchestrator_stage_report with a stable eventId for each decision. The assignment ends at handoff.',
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
