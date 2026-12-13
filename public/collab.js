// Only the iPad mode is remembered globally. Every receipt belongs to a single thread.
const $ = id => document.getElementById(id)

export function handoffState(jobs, dismissed) {
  const latest = [...jobs.values()].filter(j=>j.kind==='collab' || j.kind==='batch')
    .sort((a,b)=>b.created-a.created)[0]
  if (latest?.kind!=='collab' || latest.id===dismissed) return {}
  const state=latest.status
  return {
    job:latest, ready:state==='ready', claimed:state==='claimed',
    active:state==='ready' || state==='claimed', done:state==='done',
    failed:state==='failed' && latest.result?.status!=='withdrawn',
  }
}

export function renderCollab({dual, state, mode, page, draft, busy, checking, summary, warning}) {
  const {job,ready,claimed,active,done,failed}=state
  const read=page==='read'
  const toggle=$('dual')
  toggle.setAttribute('aria-checked',String(dual))
  toggle.disabled=busy || checking || !!active
  $('workbench').classList.toggle('dual',dual)
  $('note-heading').textContent=dual ? '本轮协作' : '我的批注'
  $('round-summary').hidden=!read || (dual && (!summary || active))
  const numbered=draft.filter(n=>n.kind!=='free')
  $('attach-sketch').textContent=!dual ? '加入待发批注' : numbered.some(n=>n.sharedSketch)
    ? '更新本轮草图' : '加入本轮 '+(numbered.length+1)
  $('attach-sketch').disabled=busy || !!active
  $('sketch-tab').disabled=!!active
  const modeButton=$('mode')
  modeButton.disabled=busy || !!claimed
  const send=$('send-main')
  const bar=$('handoff-status')
  bar.hidden=true
  modeButton.hidden=!read
  if(!dual) return
  $('mode-label').textContent=ready?'已就绪':claimed?'处理中':done?'已发送':mode?'标画中':'阅读'
  modeButton.hidden=!read || !!claimed || !!done
  modeButton.textContent=ready?'查看本轮':mode?'暂停标画':'继续标画'
  const count=draft.length
  send.textContent=ready?'撤回修改':claimed?'处理中':done?'新一轮':failed?'重新交接':
    '交给 Mac'+(count?' ('+count+')':'')
  send.disabled=busy || !!claimed || (!active && !done && !count)
  let title='',hint=''
  if(ready){
    title='已就绪，等待 Mac 发送'
    const until=new Date(job.result.expiresAt*1000).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false})
    hint='「'+$('thread-title').textContent.slice(0,30)+'」下一条消息将带上这 '+job.refs.length+' 项。'+until+' 到期，要聊别的请先撤回。'
  }else if(claimed){
    title='已关联，Codex 正在处理'
    hint='本轮不会重复附加。'
  }else if(done){
    title='本轮已发送 · '+job.refs.length+' 项'
    hint='已归档到第 '+job.round+' 轮。'
  }else if(warning || failed){
    title=warning || job.result?.error || '未确认发送结果'
    hint='草稿已保留。'
  }
  bar.hidden=!read || !title
  bar.classList.toggle('caution',!active && !done)
  bar.querySelector('strong').textContent=title
  bar.querySelector('span').textContent=hint
}

export function showSetup(status) {
  $('setup-reason').textContent=status.message || '请在 Mac 上核对 Hook 设置'
  $('install-hook').hidden=status.reason==='trust' || status.reason==='disabled'
  if (!$('collab-setup').open) $('collab-setup').showModal()
}
