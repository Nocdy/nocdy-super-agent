import { createHash } from 'node:crypto'
import { z } from 'zod'

export const securityCriterion = '本次改动引入的严重安全缺陷必须修复。'
const nonempty = z.string().trim().min(1)
const prose = z.string().min(1).refine(value => !!value.trim())
const path = nonempty.refine(value => !value.startsWith('/') && !value.includes('\\') && value.split('/').every(part => part && part !== '.' && part !== '..'))
export const specDocumentSchema = z.object({ path, content: prose, scope: prose, businessRules: prose, acceptanceCriteria: prose }).strict()
const login = z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/)
// Issue comments are public. Require a short prose question; carry technical evidence only in the private rationale.
const publicQuestion = nonempty.max(480).refine(value => {
  const text = value.normalize('NFKC')
  const richText = /[\p{Cc}\p{Cf}`@]|<\/?[a-z!]|\]\s*\(/iu.test(text)
  const address = /(?:[a-z]+:\/\/|\bwww\.|\b[a-z0-9-]+\.(?:[a-z]{2,})(?:\b|\/)|\b(?:\d{1,3}\.){3}\d{1,3}\b|\blocalhost(?::\d+)?\b|\b[0-9a-f]*::[0-9a-f:]+)/i.test(text)
  const privatePath = /(?:^|[\s(])(?:~?\/(?:var|tmp|home|Users|private|etc|opt|root|proc)\/|[a-z]:\\|\.\.?[\\/])|\b\S+\.(?:log|pem|key)\b/i.test(text)
  const assignment = /(?:\b(?:password|passwd|secret|api[ _-]?key|access[ _-]?token|authorization)\b|密码|密钥|令牌)\s*(?:[:=]|值为)\s*\S+/i.test(text)
  const credential = /\bBearer\s+(?!(?:tokens?|credentials?)\b)[a-z0-9_.~+/-]{7,}|(?:gh[pousr]_|github_pat_|sk-|AKIA|ASIA|xox[baprs]-)[A-Za-z0-9_-]{8,}|[A-Za-z0-9+/=_-]{32,}/i.test(text)
  const diagnostics = /\bTraceback\b|\b(?:stderr|stdout|stack trace|debug log)\s*[:=]|\b(?:ECONNRESET|ECONNREFUSED)\b|(?:内部日志|堆栈|日志内容)\s*[:=]/i.test(text)
  return !(richText || address || privatePath || assignment || credential || diagnostics)
}, 'Ask the public business question in plain language; keep links, diagnostics and credentials out of the Issue.')
export const specActionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('spec.ask'), questionId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), question: publicQuestion, rationale: nonempty }).strict(),
  z.object({ kind: z.literal('spec.submit'), document: specDocumentSchema, rationale: nonempty, review: z.boolean().optional(), assignee: login.optional(), change: z.enum(['material', 'editorial']).optional() }).strict(),
  z.object({ kind: z.literal('spec.finalize-reviewed'), receiptId: nonempty, fingerprint: z.string().regex(/^[a-f0-9]{64}$/), rationale: nonempty }).strict(),
])
export type SpecAction = z.infer<typeof specActionSchema>
export type SpecDocument = z.infer<typeof specDocumentSchema>
export interface SpecVersion extends SpecDocument { fingerprint: string }
export interface SpecContext { ticketId: string; assignmentId: string; issue: string; proposer: string; at?: string; returnedReceiptId?: string }
export interface ReviewRequest {
  ticketId: string; issue: string; problemId: string; operationId: string; round: number; assignee: string
  document: SpecVersion; baseline?: SpecVersion; rationale: string
}
export interface ReviewReceipt {
  ticketId: string; problemId: string; operationId: string; round: number; assignee: string; sentFingerprint: string
  receiptId: string; revision: number; document: SpecVersion
}
export interface ReviewRound { request: ReviewRequest; url?: string; receipt?: ReviewReceipt }
export interface SpecState {
  rounds: ReviewRound[]
  questions: { id: string; issue: string; assignee: string; question: string; askedAt?: string; answer?: { eventId: string; text: string } }[]
  pending?: { kind: 'issue' | 'document'; id: string }
  delivered?: SpecVersion
  reviewed?: SpecVersion
}
export interface SpecTransition {
  state: SpecState; outcome: 'develop' | 'wait' | 'resume' | 'ignored'; rationale: string; inputs: string[]; publicQuestion?: string
}
export const emptySpec = (): SpecState => ({ rounds: [], questions: [] })
const hash = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex')
const publicQuestionId = (ticket: string, questionId: string) => hash(JSON.stringify([ticket,questionId])).slice(0,12)
export function versionSpec(input: SpecDocument): SpecVersion {
  const document = specDocumentSchema.parse(input)
  if (!document.acceptanceCriteria.split('\n').includes(securityCriterion)) document.acceptanceCriteria += `\n${securityCriterion}`
  const { path, content, scope, businessRules, acceptanceCriteria } = document
  return { ...document, fingerprint: hash(JSON.stringify([path, content, scope, businessRules, acceptanceCriteria])) }
}
const ignored = (state: SpecState): SpecTransition => ({ state, outcome: 'ignored', rationale: 'No matching open decision.', inputs: [] })

export function applySpecAction(prior: SpecState | undefined, ctx: SpecContext, input: SpecAction): SpecTransition {
  const action = specActionSchema.parse(input)
  const state = prior ?? emptySpec()
  if (action.kind === 'spec.finalize-reviewed') {
    const receipt = state.rounds.at(-1)?.receipt
    if (state.pending || !receipt || action.receiptId !== ctx.returnedReceiptId || receipt.receiptId !== action.receiptId ||
      receipt.document.fingerprint !== action.fingerprint || state.reviewed?.fingerprint !== action.fingerprint)
      throw new Error('Only the current returned review can be finalized, after all pending decisions are resolved.')
    return { state: { ...state, delivered: state.reviewed }, outcome: 'develop', rationale: action.rationale,
      inputs: [ctx.issue, receipt.operationId, receipt.receiptId, action.fingerprint] }
  }
  if (action.kind === 'spec.ask') {
    if (state.questions.some(question => question.id === action.questionId)) return ignored(state)
    if (state.pending) throw new Error('Resolve the pending Spec decision first.')
    const question = { id: action.questionId, issue: ctx.issue, assignee: ctx.proposer, askedAt: ctx.at, question: action.question }
    return { state: { ...state, questions: [...state.questions, question], pending: { kind: 'issue', id: question.id } }, outcome: 'wait', rationale: action.rationale,
      inputs: [ctx.issue, question.id], publicQuestion: `@${ctx.proposer} ${question.question}\n\nReply here, or use \`/answer ${publicQuestionId(ctx.ticketId, question.id)} <answer>\`.` }
  }
  if (state.pending?.kind === 'issue') throw new Error('The assigned Issue clarification still needs an answer.')
  const document = versionSpec(action.document)
  const baseline = state.reviewed ?? state.delivered
  const changes = baseline ? (['scope', 'businessRules', 'acceptanceCriteria'] as const).filter(key => baseline[key] !== document[key]) : []
  const changed = baseline && baseline.fingerprint !== document.fingerprint
  if (changed && !changes.length && !action.change) throw new Error('Classify the content change and record the reason.')
  const material = changed && (changes.length > 0 || action.change === 'material' || baseline.path !== document.path)
  if (action.review || material || state.pending?.kind === 'document') {
    const last = state.rounds.at(-1)?.request
    const assignee = login.parse(action.assignee ?? ctx.proposer).toLowerCase()
    if (state.pending?.id === last?.operationId && last && last.document.fingerprint === document.fingerprint && last.assignee === assignee) return ignored(state)
    const round = (last?.round ?? 0) + 1
    const problemId = last?.problemId ?? hash(JSON.stringify([ctx.issue, ctx.ticketId, 'spec']))
    const operationId = hash(JSON.stringify([problemId, round, document.fingerprint, assignee]))
    const request: ReviewRequest = { ticketId: ctx.ticketId, issue: ctx.issue, problemId, operationId, round, assignee, document, baseline, rationale: action.rationale }
    return { state: { ...state, rounds: [...state.rounds, { request }], pending: { kind: 'document', id: operationId } }, outcome: 'wait',
      rationale: action.rationale, inputs: [ctx.issue, operationId, ...baseline ? [baseline.fingerprint] : [], document.fingerprint, ...changes] }
  }
  return { state: { ...state, delivered: document }, outcome: 'develop', rationale: action.rationale,
    inputs: [ctx.issue, ...baseline ? [baseline.fingerprint] : [], document.fingerprint] }
}

export function applySpecReply(state: SpecState, ctx: SpecContext, reply: { eventId: string; author: string; issue: string; text: string; at?: string; questionSentAt?: string; commentId?: number; questionCommentId?: number }): SpecTransition {
  if (state.pending?.kind !== 'issue') return ignored(state)
  const question = state.questions.find(item => item.id === state.pending!.id)
  if (!question || question.issue !== reply.issue || question.assignee.toLowerCase() !== reply.author.toLowerCase()) return ignored(state)
  const text = reply.text.trim()
  const explicit = /^\/answer\s+([\w-]+)\s+([\s\S]+)$/i.exec(text)
  const ordered = Number.isSafeInteger(reply.commentId) && Number.isSafeInteger(reply.questionCommentId)
  const fresh = ordered ? reply.commentId! > reply.questionCommentId! : !!reply.at && !!reply.questionSentAt && Date.parse(reply.at) > Date.parse(reply.questionSentAt)
  if (ordered && !fresh) return ignored(state)
  const quoted = text.startsWith('>')
  const quotedLines = text.split('\n').filter(line => line.startsWith('>')).map(line => line.slice(1).trim())
  const matchesQuote = quotedLines.some(line => line.includes(question.question))
  if (reply.at && question.askedAt && Date.parse(reply.at) < Date.parse(question.askedAt)) return ignored(state)
  if (explicit ? explicit[1] !== question.id && explicit[1] !== publicQuestionId(ctx.ticketId, question.id) : !fresh || text.startsWith('/') || (quoted && !matchesQuote)) return ignored(state)
  const answer = explicit?.[2]?.trim() ?? text.split('\n').filter(line => !line.startsWith('>')).join('\n').trim()
  if (!answer) return ignored(state)
  const questions = state.questions.map(item => item === question ? { ...question, answer: { eventId: reply.eventId, text: answer } } : item)
  return { state: { ...state, pending: undefined, questions }, outcome: 'resume', rationale: 'The assigned proposer answered the current Issue question.', inputs: [question.id, reply.eventId] }
}

/** Only accept a handback retrieved from the authenticated review service. Superseded rounds retain receipts for audit. */
export function applySpecHandback(state: SpecState, ctx: SpecContext, receipt: ReviewReceipt): SpecTransition {
  const round = state.rounds.find(item => item.request.operationId === receipt.operationId)
  if (!round || round.receipt || receipt.ticketId !== ctx.ticketId || round.request.problemId !== receipt.problemId || round.request.round !== receipt.round
    || receipt.assignee !== round.request.assignee || receipt.sentFingerprint !== round.request.document.fingerprint || receipt.document.path !== round.request.document.path
    || !Number.isSafeInteger(receipt.revision) || receipt.revision < 1 || !receipt.receiptId) return ignored(state)
  const { fingerprint, ...body } = receipt.document
  const version = versionSpec(body)
  if (version.fingerprint !== fingerprint || version.acceptanceCriteria !== body.acceptanceCriteria) throw new Error('Invalid document receipt fingerprint or shared criterion.')
  const rounds = state.rounds.map(item => item === round ? { ...item, receipt } : item)
  if (state.pending?.kind !== 'document' || state.pending.id !== receipt.operationId) return { ...ignored({ ...state, rounds }), rationale: 'Stored the receipt for a superseded round.', inputs: [receipt.receiptId] }
  return { state: { ...state, rounds, reviewed: version, pending: undefined }, outcome: 'resume', rationale: 'The assigned reviewer returned this document revision.', inputs: [receipt.receiptId, version.fingerprint] }
}
