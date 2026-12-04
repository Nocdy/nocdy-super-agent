/** Isolated GitHub repository for exercising the production Commands API and its actual paths, flags and response parsers. */
import { Commands } from '../../src/infra/commands.ts'
import { testDeployment } from './deployment.ts'

export function githubRepository(branch: string, initialSha: string, opened = true) {
  const deployment = testDeployment()
  const requests: { path: string; args: string[] }[] = []
  const objects = new Map<string, Record<string, unknown>[]>()
  const pull = { number: 8, state: 'open', merged: false, user: { login: deployment.github.login },
    head: { sha: initialSha, ref: branch, repo: { full_name: deployment.repository } }, base: { repo: { full_name: deployment.repository } } }
  let seq = 100
  let dropNext: string | undefined
  function connect() {
    const commands = new Commands(() => deployment, {}, new AbortController().signal)
    commands.gh = async <T>(args: string[]): Promise<T> => {
      const prefix = `repos/${deployment.repository}/`
      if (args[0] !== 'api' || !args[1]?.startsWith(prefix)) throw new Error('Outside isolated fixture repository')
      const path = args[1].slice(prefix.length).split('?')[0]!
      requests.push({ path, args })
      const read = () => {
        if (path === 'pulls/8') {
          if (!opened) throw new Error('PR does not yet exist')
          return structuredClone(pull)
        }
        if (path.startsWith('collaborators/')) {
          const login = path.split('/')[1]!
          return { permission: login === 'alice' ? 'maintain' : 'read', user: { login } }
        }
        if (!args.includes('--paginate') || !args.includes('--slurp')) throw new Error(`Unexpected read ${path}`)
        return [structuredClone(objects.get(path) ?? [])]
      }
      if (!args.includes('POST')) return read() as T
      if (path === 'pulls') {
        if (opened || !args.includes(`head=${branch}`)) throw new Error('Expected a single PR on the assigned branch')
        opened = true
        return structuredClone(pull) as T
      }
      if (!['issues', 'issues/7/comments', 'issues/8/comments', 'pulls/8/reviews'].includes(path))
        throw new Error(`Unrecognized write ${path}`)
      const rows = objects.get(path) ?? []
      objects.set(path, rows)
      const fields = Object.fromEntries(args.flatMap(arg => {
        const index = arg.indexOf('=')
        return index < 1 ? [] : [[arg.slice(0, index), arg.slice(index + 1)]]
      }))
      if (path === 'pulls/8/reviews' && (!fields.commit_id || fields.event !== 'COMMENT')) throw new Error('Expected SHA-bound review')
      const id = ++seq
      const row = { id, number: path === 'issues' ? id : 8, html_url: `https://github.com/${deployment.repository}/issues/${id}`,
        user: { login: deployment.github.login }, ...fields }
      rows.push(row)
      if (dropNext === path) { dropNext = undefined; throw new Error('Connection lost after GitHub persisted the object') }
      return structuredClone(row) as T
    }
    return commands
  }
  return { connect, deployment, requests, objects, pull, loseResponse(path: string) { dropNext = path } }
}
