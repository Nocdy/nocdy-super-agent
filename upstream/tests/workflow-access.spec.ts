import { rmSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { expect, it, vi } from 'vitest'
import { JSDOM } from 'jsdom'
import { Store } from '../src/app/store.ts'
import { registerHttp, type HttpHost } from '../src/app/http.ts'
import { appendDecision, createWorkflow } from '../src/core/workflow.ts'
import type { Ticket } from '../src/core/model.ts'

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>
it('mounts scoped HTTP routes, checks each ticket and evidence link, and persists only the maintainer grant across restart', async () => {
  const dir = mkdtempSync(join(tmpdir(),'ticket-grants-')), db = join(dir,'state.sqlite')
  let store = new Store(db)
  vi.stubEnv('SUPERAGENT_WORKFLOW_VIEW_TOKENS',JSON.stringify({alice:'alice-read',owner:'owner-grant',bob:'bob-read'}))
  const host = { get store() { return store }, workflowMaintainer: async (repository: string, login: string) => repository === 'org/repo' && login === 'owner' }
  const handlers = new Map<string,Handler>()
  const ctx = {webServer:{host:'127.0.0.1',port:3082,register(r:{path:string;handler:Handler}) {handlers.set(r.path,r.handler);return()=>{} }}}
  const register = () => registerHttp(ctx as never,host as HttpHost)
  let dispose = register()
  async function call(path: string, token: string, method='GET', accept='application/json') {
    let status = 0, body = ''
    await handlers.get('/reviewed-tickets')!({url:path,method,headers:{authorization:`Bearer ${token}`,accept}} as IncomingMessage,
      {writeHead:(code:number)=>{status=code},end:(data:string)=>{body=data}} as ServerResponse)
    return { status, body: accept !== 'application/json' ? body : JSON.parse(body) }
  }
  function seed(id:string,issue:number) {
    const ticket: Ticket = {id,title:id,decisionId:'accept',mandate:{strength:'explicit',policyVersion:'v1',basis:{via:'listed'},actor:{source:'github',id:'alice'},scope:'Issue'},
      channels:[],assignments:[],inputs:[],undelivered:[],createdAt:'2026-01-01',updatedAt:'2026-01-01',origin:{triggerId:'issue',triggerIds:['issue']},workflow:createWorkflow('org/repo',issue,'alice','bot','owner')}
    const decision=appendDecision(ticket,{eventId:'review',actor:'acceptance',rule:'review',outcome:'return',rationale:'private stack trace',inputs:['internal-log'],evidence:{url:`http://private.local/${id}`,log:'Private diagnostics.'}},'2026-01-01')
    store.tickets.save(ticket);return decision.id
  }
  try {
    const a=seed('ticket-a',1),b=seed('ticket-b',2),t1='/reviewed-tickets/ticket-a',t2='/reviewed-tickets/ticket-b'
    const page=await call(`${t1}/timeline`,'','GET','text/html');expect(page.status).toBe(200);expect(page.body).toContain('工单查看凭据');expect(page.body).not.toContain('private stack trace')
    expect((await call(`${t1}/timeline`,'forged')).status).toBe(401)
    for (const [ticket,decision] of [[t1,a],[t2,b]]) for (const resource of ['timeline',`evidence/${decision}`]) expect((await call(`${ticket}/${resource}`,'alice-read')).status).toBe(403)
    expect((await call(`${t1}/grants/alice`,'alice-read','PUT')).status).toBe(403)
    expect((await call(`${t1}/grants/alice`,'owner-grant','PUT')).body.granted).toBe(true)
    expect((await call(`${t1}/grants/alice`,'owner-grant','PUT')).status).toBe(200)
    dispose();store.close();store=new Store(db);dispose=register()
    const timeline=await call(`${t1}/timeline`,'alice-read');expect(timeline.status).toBe(200)
    expect(timeline.body.decisions).toHaveLength(2)
    const link=timeline.body.decisions[0].evidenceUrl;expect(link).toBe(`${t1}/evidence/${a}`)
    expect((await call(link,'alice-read')).body.evidence).toEqual({url:'http://private.local/ticket-a',log:'Private diagnostics.'})
    const dom = new JSDOM(page.body,{url:`https://participant.example${t1}/timeline`,runScripts:'outside-only'})
    const window=dom.window
    window.fetch = async (url,opts) => { const response=await call(String(url),new Headers(opts?.headers).get('authorization')!.slice(7)); return Response.json(response.body,{status:response.status}) }
    const script=await call('/reviewed-tickets/view.js','','GET','text/javascript');window.eval(script.body)
    window.document.querySelector<HTMLInputElement>('#token')!.value='alice-read';window.document.querySelector('form')!.dispatchEvent(new window.Event('submit',{cancelable:true}))
    await vi.waitFor(()=>expect(window.document.querySelector('#timeline')!.textContent).toContain('private stack trace'))
    window.document.querySelector<HTMLAnchorElement>('#timeline a')!.click();await vi.waitFor(()=>expect(window.document.querySelector('#timeline')!.textContent).toContain('Private diagnostics.'))
    window.close()
    expect((await call(link,'bob-read')).status).toBe(403)
    expect((await call(`${t1}/evidence/${b}`,'alice-read')).status).toBe(404)
    expect((await call(`${t2}/timeline`,'alice-read')).status).toBe(403);expect((await call(`${t2}/evidence/${b}`,'alice-read')).status).toBe(403)
    expect((await call(`${t1}/grants/alice`,'owner-grant','DELETE')).body.granted).toBe(false)
    expect((await call(link,'alice-read')).status).toBe(403);expect((await call(`${t1}/timeline`,'alice-read')).status).toBe(403)
  } finally { dispose();store.close();vi.unstubAllEnvs();rmSync(dir,{recursive:true,force:true}) }
})
