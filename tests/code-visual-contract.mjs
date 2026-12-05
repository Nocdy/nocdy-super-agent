/** Run with Node 24+ and a built code-visual checkout: node --test tests/code-visual-contract.mjs */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { once } from 'node:events'
import { mkdtemp, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { applySpecAction, applySpecHandback } from '../upstream/src/core/workflow-spec.ts'
import { publicSpecReviewUrl, specReviewConfig, syncSpecReviews } from '../upstream/src/app/workflow-spec-transport.ts'

const cv = process.env.CODE_VISUAL_CHECKOUT
if (!cv) throw new Error('Set CODE_VISUAL_CHECKOUT to the built code-visual checkout.')
const token = 'test-service', alice = 'test-alice', bob = 'test-bob'
const document = { path: 'spec.md', content: 'Initial', scope: 'Checkout', businessRules: 'Fail', acceptanceCriteria: 'Show error' }
const ctx = { ticketId:'ticket-a', issue:'org/isolated#11', proposer:'Alice', assignmentId:'spec-1' }
function submit(state, content, assignee = 'alice', context = ctx) {
  return applySpecAction(state,context,{kind:'spec.submit',rationale:'Review the change.',review:true,assignee,document:{...document,content}}).state
}
async function start(root) {
  const child = spawn(process.execPath, ['--import','./scripts/register-typescript-loader.mjs','scripts/start-review.mjs'], { cwd:resolve(cv), env:{ ...process.env,
    CODE_VISUAL_REVIEW_DB:join(root,'workbench.sqlite'),CODE_VISUAL_REVIEW_PORT:'0',CODE_VISUAL_REVIEW_SERVICE_TOKEN:token,CODE_VISUAL_REVIEW_USERS:JSON.stringify({alice,bob}) }, stdio:['ignore','pipe','pipe'] })
  const lines = createInterface({input:child.stdout})
  let stderr = ''; child.stderr.on('data', chunk => { stderr += chunk })
  const origin = await Promise.race([once(lines,'line').then(([line]) => new URL(line.split(' ').at(-1)).origin), once(child,'exit').then(() => { throw new Error(stderr || 'workbench exited') })])
  return { origin, async stop() { const exit = once(child,'exit'); child.kill('SIGTERM'); await exit } }
}

test('real code-visual handoff survives lost acknowledgements, disconnection, restart, stale and repeated returns across both stores', async t => {
  const root = await mkdtemp(join(tmpdir(),'review-contract-')); let server = await start(root), running = true
  t.after(async () => { if (running) await server.stop() })
  const save = state => writeFile(join(root,'ticket.json'),JSON.stringify(state))
  const load = async () => JSON.parse(await readFile(join(root,'ticket.json'),'utf8'))
  const sync = async (state, loseAck = false) => {
    const config = specReviewConfig({ CODE_VISUAL_REVIEW_URL: server.origin, CODE_VISUAL_REVIEW_SERVICE_TOKEN: token, CODE_VISUAL_REVIEW_PUBLIC_URL: '' })
    await syncSpecReviews(state,config,async(op,url) => { if (loseAck) throw new Error('lost ack'); state.rounds.find(r=>r.request.operationId===op).url=url; await save(state) },async receipt=>{state=applySpecHandback(state,ctx,receipt).state;await save(state)})
    return state
  }
  const user = async (url,auth,body) => fetch(new URL(url,server.origin),{method:body?'POST':'GET',headers:{authorization:`Bearer ${auth}`,'content-type':'application/json'},...(body&&{body:JSON.stringify(body)})})
  let state = submit(undefined,'First'); await save(state)
  await assert.rejects(sync(state,true),/lost ack/); state=await sync(await load()); assert.equal(state.rounds.length,1)
  const id = state.rounds[0].request.problemId, path = `/api/review/questions/${id}`, firstOp=state.pending.id
  assert.equal(state.rounds[0].url, `${server.origin}/questions/${id}`)
  assert.equal(publicSpecReviewUrl(id, ''), undefined)
  const page=await user(`/questions/${id}`,alice);assert.equal(page.status,200); assert.match(await page.text(),/\/assets\//)
  const initial=await (await user(path,alice)).json(); assert.equal(initial.operationId,firstOp);assert.equal(initial.revision,1)
  const other=submit(undefined,'Bob document','bob',{...ctx,ticketId:'ticket-b',issue:'org/isolated#12'})
  await syncSpecReviews(other,{url:server.origin,token},()=>{},()=>{})
  assert.equal((await user('/questions',alice)).status,200)
  if (process.env.PLAYWRIGHT_MODULE) {
    const { chromium }=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE)
    const browser=await chromium.launch({channel:'chrome',headless:true})
    try {
      const page=await browser.newPage()
      await page.route('**/*',route=>new URL(route.request().url()).origin === server.origin ? route.continue() : route.abort())
      await page.goto(`${server.origin}/questions`)
      await page.getByLabel('审核人凭据').fill(alice)
      await page.getByRole('button',{name:'查看分给我的待办'}).click()
      const links=page.getByRole('list').getByRole('link');await links.first().waitFor()
      assert.equal(await links.count(),1);assert.match(await links.first().innerText(),/ticket-a/)
      assert.equal(await links.first().getAttribute('href'),`/questions/${id}`)
      if (process.env.REVIEW_SCREENSHOT) await page.screenshot({path:process.env.REVIEW_SCREENSHOT})
      await links.first().click();await page.getByRole('heading',{name:'spec.md'}).waitFor()
      assert.equal(await page.locator('#review-content').inputValue(),'First')
      t.diagnostic('Chrome: authenticated at /questions, discovered only ticket-a, opened assigned spec.md.')
    } finally { await browser.close() }
  }
  assert.deepEqual((await (await user('/api/review/questions',alice)).json()).map(q=>q.problemId),[id])
  assert.deepEqual((await (await user('/api/review/questions',bob)).json()).map(q=>q.problemId),[other.rounds[0].request.problemId])
  assert.equal((await user(`/api/review/questions/${other.rounds[0].request.problemId}`,alice)).status,404)
  assert.equal((await user(path,bob)).status,404);assert.equal((await user(path,token)).status,403)
  assert.equal((await user(`/api/review/rounds/${firstOp}/receipt`,alice)).status,403)
  assert.equal((await user('/orchestrator/api/state',alice)).status,404)
  assert.equal((await user(`${path}/save`,bob,{operationId:firstOp,revision:1,document:initial.document})).status,404)
  const draft=await user(`${path}/save`,alice,{operationId:firstOp,revision:1,document:{...initial.document,content:'Alice draft'}})
  assert.equal(draft.status,200);assert.equal((await draft.json()).revision,2);assert.equal((await sync(state)).pending.id,firstOp)
  await server.stop();running=false; await assert.rejects(sync(state));server=await start(root);running=true
  state=await load();assert.equal((await (await user(path,alice)).json()).document.content,'Alice draft')
  assert.equal((await user(`${path}/handback`,alice,{operationId:firstOp,revision:1})).status,409)
  assert.equal((await user(`${path}/handback`,alice,{operationId:firstOp,revision:2})).status,200)
  state=submit(state,'Second');await save(state);state=await sync(state)
  assert.equal(state.rounds[0].receipt.document.content,'Alice draft');assert.equal(state.pending.id,state.rounds[1].request.operationId)
  assert.equal((await user(`${path}/handback`,alice,{operationId:firstOp,revision:2})).status,409)
  let next=await (await user(path,alice)).json();assert.equal(next.round,2);assert.equal(next.handedBack,false)
  const result=await user(`${path}/save`,alice,{operationId:next.operationId,revision:1,document:{...next.document,content:'User-approved text'}})
  next=await result.json();const hand={operationId:next.operationId,revision:next.revision}
  assert.equal((await user(`${path}/handback`,alice,hand)).status,200);assert.equal((await user(`${path}/handback`,alice,hand)).status,200)
  state=await sync(state);assert.equal(state.pending,undefined);assert.equal(state.reviewed.content,'User-approved text');assert.equal(state.rounds.filter(x=>x.receipt).length,2)
  assert.deepEqual(await (await user('/api/review/questions',alice)).json(),[])
  const persisted=await load();assert.deepEqual(await sync(persisted),JSON.parse(JSON.stringify(state)))
  t.diagnostic(JSON.stringify({problemId:id,rounds:state.rounds.map(r=>({operation:r.request.operationId,revision:r.receipt.revision,content:r.receipt.document.content})),deniedOtherDocument:404,staleHandback:409,verifiedPage:page.status}))
})
