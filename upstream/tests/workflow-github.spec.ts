import { expect, it } from 'vitest'
import { deliverGithub, readWorkflowPull, type GithubAction } from '../src/workflow/github.ts'
import { githubRepository } from './fixtures/workflow-github.ts'

const sha = 'e'.repeat(40)
it('reads trusted repository, branch, author and exact head from the GitHub PR endpoint', async () => {
  const repo = githubRepository('agent/issue-7', sha)
  expect(await readWorkflowPull(repo.connect(), 8)).toMatchObject({ state: 'open', branch: 'agent/issue-7', sha, number: 8 })
  repo.pull.state = 'closed'
  expect((await readWorkflowPull(repo.connect(), 8)).state).toBe('closed')
  repo.pull.merged = true
  expect((await readWorkflowPull(repo.connect(), 8)).state).toBe('merged')
  repo.pull.base.repo.full_name = 'wrong/repo'
  await expect(readWorkflowPull(repo.connect(), 8)).rejects.toThrow(/target/)
})
it.each([
  ['issues', { kind: 'issue', title: 'Acceptance repair', text: '@alice linked to #7' }],
  ['issues/7/comments', { kind: 'comment', number: 7, text: 'Repair returned.' }],
  ['pulls/8/reviews', { kind: 'review', number: 8, sha, text: 'Acceptance passed.' }],
] as [string, GithubAction][])('reconciles a lost response for %s across restarts and concurrent retries', async (path, action) => {
  const repo = githubRepository('agent/issue-7', sha)
  const effect = { id: 'logical-operation', repository: repo.deployment.repository, action }
  repo.loseResponse(path)
  await expect(deliverGithub(repo.connect(), effect)).rejects.toThrow(/Connection lost/)
  const restarted = repo.connect()
  const [a, b] = await Promise.all([deliverGithub(restarted, effect), deliverGithub(restarted, effect)])
  expect(a).toEqual(b)
  expect(repo.objects.get(path)).toHaveLength(1)
  expect(repo.requests.filter(row => row.args.includes('POST'))).toHaveLength(1)
  expect(repo.requests.some(row => row.args.includes('--paginate'))).toBe(true)
  // A copy of the marker by another account is never a receipt.
  const record = repo.objects.get(path)![0]!
  record.user = { login: 'other' }
  expect((await deliverGithub(repo.connect(), effect)).id).not.toBe(a.id)
})
it('refuses a repository mismatch and avoids a duplicate write when reconciliation data cannot be validated', async () => {
  const repo = githubRepository('agent/issue-7', sha)
  const effect = { id: 'logical-operation', repository: repo.deployment.repository, action: { kind: 'issue' as const, title: 'Related', text: 'Body' } }
  expect(() => deliverGithub(repo.connect(), { ...effect, repository: 'other/repo' })).toThrow()
  repo.objects.set('issues', [{ incomplete: true }])
  await expect(deliverGithub(repo.connect(), effect)).rejects.toThrow(/Incomplete/)
  expect(repo.requests.some(row => row.args.includes('POST'))).toBe(false)
})
