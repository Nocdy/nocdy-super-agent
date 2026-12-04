/** Minimal, read-only participant view. All private content is fetched after authentication and inserted as text. */
export const participantPage = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>需求工单时间线</title><main><h1>需求工单时间线</h1><form id="login"><label>工单查看凭据 <input type="password" id="token" autocomplete="off" required></label> <button>打开</button></form><p role="status" id="status"></p><section id="timeline"></section></main><script src="/reviewed-tickets/view.js" defer></script></html>`
export const participantScript = `(() => {
  const form = document.querySelector('#login'), status = document.querySelector('#status'), timeline = document.querySelector('#timeline'), input = document.querySelector('#token');
  const ticket = location.pathname.split('/')[2];
  const base = '/reviewed-tickets/' + encodeURIComponent(ticket);
  const endpoint = location.pathname.startsWith(base + '/evidence/') ? location.pathname : base + '/timeline';
  const text = (parent, tag, value) => { const node = document.createElement(tag); node.textContent = value; parent.append(node); return node };
  async function read(path, credential) {
    const response = await fetch(path, { headers: { authorization: 'Bearer ' + credential, accept: 'application/json' }, redirect: 'error' });
    if (!response.ok) throw new Error(response.status === 401 ? '凭据无效。' : response.status === 403 ? '此账号尚未获得该工单的查看权限。' : '无法读取工单记录。');
    return response.json();
  }
  input.addEventListener('input', () => { timeline.replaceChildren(); status.textContent = '' });
  form.addEventListener('submit', async event => {
    event.preventDefault(); const credential = input.value; timeline.replaceChildren(); status.textContent = '';
    try {
      const result = await read(endpoint, credential);
      if (input.value !== credential) return;
      if ('evidence' in result) { text(timeline, 'h2', '决策证据'); text(timeline,'pre',JSON.stringify(result.evidence, null, 2)); return }
      text(timeline,'h2',result.issue); text(timeline,'p','当前阶段 · ' + result.phase);
      const list = document.createElement('ol'); timeline.append(list);
      for (const decision of result.decisions) {
        const item = text(list, 'li', ''); text(item,'h3',decision.outcome); text(item,'p',decision.at + ' · ' + decision.actor);
        text(item,'p',decision.rationale);
        const details = document.createElement('details'); item.append(details); text(details,'summary','决策记录'); text(details,'pre',JSON.stringify(decision,null,2));
        if (decision.evidenceUrl) {
          const link=text(item,'a','查看证据'); link.href=decision.evidenceUrl;
          link.addEventListener('click', async e => { e.preventDefault(); try { const evidence=await read(decision.evidenceUrl,credential); if (input.value === credential) { text(item,'pre',JSON.stringify(evidence.evidence,null,2)); link.remove() } } catch(error) {status.textContent=error.message} });
        }
      }
    } catch(error) { if(input.value === credential) status.textContent = error.message }
  });
})()`
