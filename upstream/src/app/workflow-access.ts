/** Bearer-authenticated participant API. Only this prefix may be exposed to external participants. */
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { z } from 'zod'
import { appendDecision, issueRef } from '../core/workflow.ts'
import { family } from '../kv.ts'
import type { Store } from './store.ts'
import { participantPage, participantScript } from './workflow-access-page.ts'

const githubLogin = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/
const tokens = z.record(z.string().regex(githubLogin), z.string().min(1))
const grants = family<boolean, [string,string]>('workflow-view-grant:', (ticket, login) => JSON.stringify([ticket, login]))
type Maintainer = (repository: string, login: string) => Promise<boolean>
const digest = (value: string) => createHash('sha256').update(value).digest()
function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, {'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'}); res.end(JSON.stringify(value))
}
export function workflowAccessHandler(store: Store, maintain: Maintainer, credentials: Record<string,string>) {
  const users = Object.entries(tokens.parse(credentials))
  if (new Set(users.map(([,token])=>token)).size !== users.length) throw new Error('Participant credentials must be distinct.')
  const identities = users.map(([login,token]) => ({ login, secret: digest(token) }))
  return async (req: IncomingMessage,res: ServerResponse) => {
    const path = (req.url ?? '').split('?')[0] ?? ''
    const page = /^\/reviewed-tickets\/[\w-]+(?:\/timeline|\/evidence\/[\w-]+)?$/.test(path) && req.headers.accept?.includes('text/html')
    if (req.method === 'GET' && (page || path === '/reviewed-tickets/view.js')) {
      res.writeHead(200, {'content-type':page?'text/html; charset=utf-8':'text/javascript; charset=utf-8','cache-control':'no-store',
        'x-content-type-options':'nosniff','referrer-policy':'no-referrer','content-security-policy':"default-src 'none'; script-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'"})
      res.end(page ? participantPage : participantScript); return
    }
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1]
    const secret = token && digest(token), actor = secret && identities.find(item=>timingSafeEqual(item.secret,secret))?.login
    if (!actor) return json(res,401,{error:'Participant authentication required.'})
    const route = /^\/reviewed-tickets\/([\w-]+)\/(timeline|evidence\/([\w-]+)|grants\/([a-zA-Z0-9-]+))$/.exec(path ?? '')
    if (!route) return json(res,404,{error:'Resource unavailable.'})
    const [,ticketId,,decisionId,target] = route
    const ticket = store.tickets.get(ticketId!), flow = ticket?.workflow
    if (!ticket || !flow) return json(res,404,{error:'Resource unavailable.'})
    try {
      if (target) {
        if (!['PUT','DELETE'].includes(req.method ?? '')) return json(res,405,{error:'Unsupported method.'})
        const login = target.toLowerCase()
        if (!githubLogin.test(login)) return json(res,400,{error:'Invalid GitHub login.'})
        if (!await maintain(flow.repository,actor)) return json(res,403,{error:'Repository maintainer required.'})
        const granted = req.method === 'PUT'
        store.atomic(() => {
          const key = grants(ticket.id,login)
          if (Boolean(store.get(key)) === granted) return
          const latest = store.tickets.get(ticket.id)!
          if (granted) store.set(key,true); else store.delete(key)
          appendDecision(latest,{eventId:randomUUID(),actor:'maintainer',rule:'ticket-view-grant',rationale:`${actor} ${granted ? 'granted' : 'revoked'} timeline and evidence access for ${login}.`,inputs:[actor,login],outcome:granted?'granted':'revoked'},new Date().toISOString())
          store.tickets.save(latest)
        })
        return json(res,200,{ticketId,login,granted})
      }
      if (req.method !== 'GET') return json(res,405,{error:'Unsupported method.'})
      if (!store.get(grants(ticket.id,actor)) && !await maintain(flow.repository,actor)) return json(res,403,{error:'Ticket view grant required.'})
      if (decisionId) {
        const decision = flow.decisions.find(row => row.id === decisionId && row.evidence !== undefined)
        return decision ? json(res,200,{ ticketId,decisionId,evidence:decision.evidence }) : json(res,404,{error:'Resource unavailable.'})
      }
      const decisions = flow.decisions.map(({evidence,...event}) => ({ ...event, ...(evidence === undefined ? {} : {evidenceUrl:`/reviewed-tickets/${ticket.id}/evidence/${event.id}`}) }))
      return json(res,200,{ticketId,issue:issueRef(flow),phase:flow.phase,assignments:ticket.assignments,decisions})
    } catch { return json(res,503,{error:'Unable to verify access or read the ticket.'}) }
  }
}
export function registerWorkflowAccess(ctx: Context, store: Store, maintain: Maintainer | undefined): () => void {
  const configured = process.env.SUPERAGENT_WORKFLOW_VIEW_TOKENS
  if (!configured) return () => {}
  const handler = workflowAccessHandler(store, maintain ?? (async () => false), JSON.parse(configured) as Record<string,string>)
  return ctx.webServer.register({kind:'prefix',path:'/reviewed-tickets',handler})
}
