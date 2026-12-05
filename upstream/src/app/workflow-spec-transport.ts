import { z } from 'zod'
import { specDocumentSchema, type ReviewReceipt, type SpecState } from '../core/workflow-spec.ts'

const id = z.string().regex(/^[a-f0-9]{64}$/)
const receiptSchema = z.object({ ticketId: z.string(), problemId: id, operationId: id, round: z.number().int().positive(), assignee: z.string(),
  sentFingerprint: id, receiptId: id, revision: z.number().int().positive(), document: specDocumentSchema.extend({ fingerprint: id }) }).strict()
export interface SpecReviewConfig { url: string; token: string; publicUrl?: string }
export function specReviewConfig(env: NodeJS.ProcessEnv = process.env): SpecReviewConfig | undefined {
  const url = env.CODE_VISUAL_REVIEW_URL, token = env.CODE_VISUAL_REVIEW_SERVICE_TOKEN
  return url && token ? { url, token, publicUrl: env.CODE_VISUAL_REVIEW_PUBLIC_URL } : undefined
}

/** Replay any unacknowledged delivery and inspect durable handbacks; caller commits each callback against current ticket state. */
export async function syncSpecReviews(state: SpecState, config: SpecReviewConfig,
  onAcknowledgement: (operationId: string, url: string) => void | Promise<void>, onReceipt: (receipt: ReviewReceipt) => void | Promise<void>): Promise<void> {
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${config.token}` }
  for (const round of state.rounds) {
    if (round.receipt) continue
    const { request } = round
    const endpoint = new URL(`/api/review/rounds/${request.operationId}`, config.url)
    const init = { headers, signal: AbortSignal.timeout(10_000), redirect: 'error' as const }
    if (!round.url) {
      const response = await fetch(endpoint, { ...init, method: 'PUT', body: JSON.stringify(request) })
      if (!response.ok) throw new Error(`code-visual review delivery returned ${response.status}`)
      const ack = z.object({ operationId: id, problemId: id }).parse(await response.json())
      if (ack.operationId !== request.operationId || ack.problemId !== request.problemId) throw new Error('Mismatched code-visual review acknowledgement.')
      await onAcknowledgement(request.operationId, new URL(`/questions/${request.problemId}`, config.publicUrl?.trim() || config.url).href)
    }
    const response = await fetch(`${endpoint}/receipt`, init)
    if (response.status === 204) continue
    if (!response.ok) throw new Error(`code-visual handback read returned ${response.status}`)
    const receipt = receiptSchema.parse(await response.json())
    if (receipt.operationId !== request.operationId) throw new Error('Mismatched code-visual receipt operation.')
    await onReceipt(receipt)
  }
}

/** Only the independently configured public HTTPS origin can be disclosed in an Issue notification. */
export function publicSpecReviewUrl(problemId: string, base = process.env.CODE_VISUAL_REVIEW_PUBLIC_URL): string | undefined {
  if (!base || !id.safeParse(problemId).success) return undefined
  try {
    const url = new URL(base), host = url.hostname.toLowerCase().replace(/\.$/,'')
    if (url.protocol !== 'https:' || url.username || url.password || !host.includes('.') ||
      /(^|\.)(localhost|local|internal|test|invalid|home|lan)$/.test(host) || /^[\d.]+$/.test(host)) return undefined
    return new URL(`/questions/${problemId}`,url.origin).href
  } catch { return undefined }
}
