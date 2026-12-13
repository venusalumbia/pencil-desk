import { entries, read, write } from './store.js'
import { setupPicker } from './thread-picker.js'

// Remember only hashes here. The potentially large image data stays in
// IndexedDB, indexed by the conversation selected and validated by the Mac.
const cached = new Set()
export function rememberTag(tag) {
  if (!tag) return
  cached.delete(tag)
  cached.add(tag)
  if (cached.size>3) cached.delete(cached.values().next().value)
}

export async function readSelection(request, choice) {
  // A failed/expired editor selection must never fall through to the desktop,
  // including the cache-miss retry and mixed versions during an upgrade.
  const path = choice === undefined ? 'switch' : 'vscode/select'
  const body = choice === undefined ? {} : {choice}
  const result = await request(path,{...body,cached:[...cached]})
  if (result.history) return result
  if (!result.threadId || !result.tag) throw new Error('未读取到对话，请确认 Mac 上的擘画师已更新')
  const local = await read('pencil.'+result.threadId+'.history').catch(()=>null)
  if (local?.tag===result.tag && local?.data?.messages?.length) {
    rememberTag(result.tag)
    return {...result,history:local.data,fromCache:true}
  }
  // Another tab may have replaced the saved entry. Retry without cache hints.
  const fresh = await request(path,body)
  if (fresh.threadId!==result.threadId) throw new Error('Mac 对话刚刚改变，请再点一次刷新')
  return fresh
}

// A page names its own workspace, even if another tab has chosen a different one.
export function apiURL(path, thread) {
  const url='/api/'+path
  return thread ? url+(path.includes('?')?'&':'?')+'thread='+encodeURIComponent(thread) : url
}

// Stage all data before replacing the old page. Unsynced local changes retain
// their base version so that the normal conflict check still runs on reconnect.
export async function loadWorkspace(result, request) {
  const {threadId:id, history, tag}=result
  if (!id || !history?.messages?.length || !tag) throw new Error('未读取到对话，已保留当前页面')
  const prefix='doc:'+id+':'
  const [local, remote, jobs]=await Promise.all([
    entries(prefix), request('docs?since=0',undefined,id), request('jobs',undefined,id),
  ])
  const docs=new Map(local)
  let watermark=0
  for (const row of remote) {
    watermark=Math.max(watermark,row.version)
    const old=docs.get(row.id)
    if (old?.dirty || old?.version===row.version) continue
    const record={version:row.version,value:row.value,dirty:false,seq:0}
    docs.set(row.id,record)
    write(prefix+row.id,record).catch(()=>{})
  }
  return {prefix,docs,jobs,watermark,page:localStorage.getItem('pencil.'+id+'.page')}
}

export function setupRefresh(run,request) {
  const button=document.getElementById('refresh-thread')
  const controls=document.getElementById('thread-controls')
  const picker=setupPicker(run,request)
  const small=matchMedia('(max-width: 850px)')
  const place=()=>{
    const parent=small.matches ? '.top' : '.railhead'
    const before=small.matches ? '#connection' : '#close-rail'
    document.querySelector(parent).insertBefore(controls,document.querySelector(before))
  }
  place()
  small.addEventListener('change',place)
  button.disabled=false
  button.onclick=()=>run()
  return {
    busy(value) {
      button.disabled=value
      picker.disabled=value
      button.setAttribute('aria-busy',String(value))
      document.getElementById('workbench').inert=value
    }
  }
}
