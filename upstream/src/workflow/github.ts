/** Repository-scoped GitHub reads and marker-reconciled workflow writes. */
import { z } from 'zod'
import { key } from '../core/ids.ts'
import type { Commands } from '../infra/commands.ts'
import { sameName } from '../infra/text.ts'

export const githubLogin = z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/)
export const fullSha = z.string().regex(/^[a-f0-9]{40}$/)
export const issueNumber = z.number().int().positive()
const user = z.object({ login: z.string() })
const pull = z.object({
  number: issueNumber, state: z.enum(['open', 'closed']), merged: z.boolean(), user,
  head: z.object({ sha: fullSha, ref: z.string().min(1), repo: z.object({ full_name: z.string() }).nullable() }),
  base: z.object({ repo: z.object({ full_name: z.string() }) }),
})
export interface PullFact {
  number: number; sha: string; branch: string; repository: string; headRepository: string; author: string
  state: 'open' | 'closed' | 'merged'
}
type Github = Pick<Commands, 'api' | 'pages' | 'deployment'>
export async function readWorkflowPull(github: Github, number: number): Promise<PullFact> {
  const row = await github.api(pull, `pulls/${issueNumber.parse(number)}`)
  if (number !== row.number || !sameName(github.deployment.repository, row.base.repo.full_name)) throw new Error('Unexpected GitHub pull target')
  return { number, sha: row.head.sha, branch: row.head.ref, repository: row.base.repo.full_name,
    headRepository: row.head.repo?.full_name ?? '', author: row.user.login, state: row.merged ? 'merged' : row.state }
}

export type GithubAction =
  | { kind: 'comment'; number: number; text: string }
  | { kind: 'review'; number: number; sha: string; text: string }
  | { kind: 'issue'; title: string; text: string }
export interface GithubEffect { id: string; repository: string; action: GithubAction }
export interface GithubReceipt { repository: string; number: number; id: number; url: string }

const remote = z.object({ id: issueNumber, html_url: z.string().url(), user, body: z.string().nullable() })
const remoteIssue = remote.extend({ number: issueNumber, pull_request: z.unknown().optional() })
const remoteReview = remote.extend({ commit_id: fullSha })
const inFlight = new WeakMap<object, Map<string, Promise<GithubReceipt>>>()

/** Serializes retries on a running host. After restart GitHub is reconciled under the authenticated bot identity. */
export function deliverGithub(github: Github, effect: GithubEffect): Promise<GithubReceipt> {
  if (!sameName(effect.repository, github.deployment.repository)) throw new Error('Effect belongs to another repository')
  let pending = inFlight.get(github)
  if (!pending) { pending = new Map(); inFlight.set(github, pending) }
  const running = pending.get(effect.id)
  if (running) return running
  const operation = deliver(github, effect).finally(() => pending!.delete(effect.id))
  pending.set(effect.id, operation)
  return operation
}

async function reconciliationRows<T>(github: Github, schema: z.ZodType<T>, path: string): Promise<T[]> {
  const tally = { skipped: 0 }
  const rows = await github.pages(schema, path, tally)
  if (tally.skipped) throw new Error('Incomplete GitHub reconciliation read. Retrying before writing.')
  return rows
}

async function deliver(github: Github, effect: GithubEffect): Promise<GithubReceipt> {
  const { action, repository } = effect
  const marker = `<!-- superagent-workflow:${key(repository.toLowerCase(), effect.id)} -->`
  const matches = (row: z.infer<typeof remote>) =>
    sameName(row.user.login, github.deployment.github.login) && !!row.body?.endsWith(marker)
  const body = `body=${action.text}\n\n${marker}`
  let record: z.infer<typeof remote>
  let number: number
  if (action.kind === 'issue') {
    // List all states, including closed objects, so a lost creation response cannot reopen the same finding.
    const path = `issues?state=all&creator=${encodeURIComponent(github.deployment.github.login)}&per_page=100`
    const rows = await reconciliationRows(github, remoteIssue, path)
    const found = rows.find(row => !row.pull_request && matches(row))
    const issue = found ?? await github.api(remoteIssue, 'issues', '--method', 'POST', '-f', `title=${action.title}`, '-f', body)
    if (issue.pull_request) throw new Error('Expected an Issue receipt')
    record = issue
    number = issue.number
  } else if (action.kind === 'review') {
    number = issueNumber.parse(action.number)
    const sha = fullSha.parse(action.sha)
    const path = `pulls/${number}/reviews`
    const rows = await reconciliationRows(github, remoteReview, `${path}?per_page=100`)
    const review = rows.find(row => row.commit_id === sha && matches(row)) ??
      await github.api(remoteReview, path, '--method', 'POST', '-f', 'event=COMMENT', '-f', `commit_id=${sha}`, '-f', body)
    if (review.commit_id !== sha) throw new Error('Unexpected GitHub review commit')
    record = review
  } else {
    number = issueNumber.parse(action.number)
    const path = `issues/${number}/comments`
    const rows = await reconciliationRows(github, remote, `${path}?per_page=100`)
    record = rows.find(matches) ?? await github.api(remote, path, '--method', 'POST', '-f', body)
  }
  if (!matches(record)) throw new Error('GitHub receipt does not match this workflow operation')
  return { repository, number, id: record.id, url: record.html_url }
}
