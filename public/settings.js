// These preferences apply to this browser only. No switch edits the host's tools.
const $ = id => document.getElementById(id)
const enabled = key => localStorage.getItem('pencil.'+key) === 'on'
const markToolKey = 'pencil.defaultMarkTool'
export function defaultMarkTool() {
  const saved = localStorage.getItem(markToolKey)
  return ['line', 'auto', 'free'].includes(saved) ? saved : 'line'
}
export const autoExpand = () => localStorage.getItem('pencil.autoExpand') !== 'off'
// A single value keeps keyboard and dictation mutually exclusive across tabs.
const creationKey = 'pencil.creationInput'
export function creationInput() {
  const value = localStorage.getItem(creationKey)
  return autoExpand() && (value === 'keyboard' || value === 'voice') ? value : ''
}
export const keyboardOnOpen = () => enabled('keyboardOnOpen')
export const showOperationHints = () =>
  (localStorage.getItem('pencil.operationHints') ?? localStorage.getItem('pencil.lineHint')) !== 'off'
export const showDual = () => enabled('showDual') ||
  (localStorage.getItem('pencil.showDual') === null && localStorage.getItem('pencil.dual') !== null)
export const accelerators = () => ['desktop','vscode'].filter(key => enabled('fast.'+key))

export function settings({request, refresh, collaboration, frozen}) {
  const dialog = $('preferences')
  const markChoices = $('pref-mark-tool').querySelectorAll('input')
  const sections = [...dialog.querySelectorAll('[data-pane]')]
  const menu = [...dialog.querySelectorAll('[data-pref]')]
  let revision = 0
  const persist = (key, value) => localStorage.setItem('pencil.'+key, value ? 'on' : 'off')
  const inputs = {keyboard: $('create-keyboard'), voice: $('create-voice')}
  function syncInput() {
    const expand = autoExpand()
    const selected = creationInput()
    $('auto-expand').checked = expand
    for (const [name, control] of Object.entries(inputs)) {
      control.disabled = !expand
      control.checked = selected === name
    }
    $('pin-keyboard').checked = keyboardOnOpen()
  }
  function sync() {
    const tool = defaultMarkTool()
    for (const choice of markChoices) choice.checked = choice.value === tool
    syncInput()
    $('pref-hint').checked = showOperationHints()
    $('pref-dual').checked = showDual() || collaboration()
    $('pref-dual').disabled = collaboration()
    $('dual-lock').hidden = !collaboration()
    $('dual-lock').textContent = frozen() ? '请先撤回交接或等本轮处理完成，再关闭「协作」开关。'
      : '请先关闭「协作」，再隐藏入口。'
    for (const key of ['desktop','vscode']) $('pref-'+key).checked = enabled('fast.'+key)
  }
  async function inspect() {
    const id = ++revision
    const flavors = ['desktop','vscode']
    for (const key of flavors) {
      $('status-'+key).textContent = '正在读取 Mac 版本…'
      $('pref-'+key).disabled = !$('pref-'+key).checked
    }
    const result = await request('compatibility').catch(()=>null)
    if (id !== revision || !dialog.open) return
    for (const key of flavors) {
      const status = $('status-'+key), control = $('pref-'+key)
      const info = result?.[key]
      const allowed = info?.allowed === true
      status.textContent = !info ? '未能检查版本。发送时由 Mac 重新核对。'
        : info.version + (allowed ? ' · 版本匹配，连接以发送回执为准' : ' · 加速暂停，使用普通队列。请等待适配后再试。')
      status.classList.toggle('warn',!allowed)
      control.disabled = !allowed && !control.checked
      control.dataset.allowed = String(allowed)
    }
  }
  function select(key) {
    for(const button of menu) button.setAttribute('aria-pressed',String(button.dataset.pref===key))
    for(const section of sections) section.hidden = section.dataset.pane!==key
    $('pref-content').scrollTop = 0
  }
  $('preferences-open').onclick = () => {
    sync()
    select('notes')
    $('hook-state').textContent = '尚未检测 Mac 上的 Hook'
    dialog.showModal()
    inspect()
  }
  for (const button of menu) button.onclick = () => select(button.dataset.pref)
  $('pref-close').onclick = () => dialog.close()
  dialog.addEventListener('click', e => {
    if (e.target !== dialog) return
    const box = dialog.getBoundingClientRect()
    if (e.clientX<box.left || e.clientX>box.right || e.clientY<box.top || e.clientY>box.bottom) dialog.close()
  })
  for (const button of dialog.querySelectorAll('[data-recheck]')) button.onclick = inspect
  for (const button of dialog.querySelectorAll('.pref-revert')) {
    button.onclick = () => { $('pref-content').scrollTop = $('pref-content').scrollHeight }
  }
  for (const choice of markChoices)
    choice.onchange = () => localStorage.setItem(markToolKey, choice.value)
  $('auto-expand').onchange = e => {
    if (!e.target.checked) localStorage.removeItem(creationKey)
    persist('autoExpand',e.target.checked)
    syncInput()
  }
  for (const [name, control] of Object.entries(inputs)) {
    control.onchange = () => {
      if (autoExpand() && control.checked) localStorage.setItem(creationKey, name)
      else localStorage.removeItem(creationKey)
      syncInput()
    }
  }
  $('pin-keyboard').onchange = e => persist('keyboardOnOpen', e.target.checked)
  function keyboardHelp(show) {
    $('keyboard-tip').hidden = !show
    $('keyboard-help').setAttribute('aria-expanded', String(show))
  }
  $('keyboard-help').onclick = () => keyboardHelp($('keyboard-tip').hidden)
  dialog.addEventListener('close', () => keyboardHelp(false))
  $('pref-hint').onchange = e => {
    persist('operationHints',e.target.checked)
    if (!e.target.checked) $('line-hint').hidden = true
  }
  $('pref-dual').onchange = e => {
    if (!collaboration()) persist('showDual',e.target.checked)
    sync()
    refresh()
  }
  for (const key of ['desktop','vscode']) {
    $('pref-'+key).onchange = e => {
      persist('fast.'+key,e.target.checked)
      if (!e.target.checked && e.target.dataset.allowed!=='true') e.target.disabled = true
    }
  }
  $('inspect-hook').onclick = async e => {
    const button = e.currentTarget
    button.disabled = true
    $('hook-state').textContent = '正在检测…'
    try {
      const state = await request('collab')
      $('hook-state').textContent = state.ready ? (collaboration() ? 'Hook 已就绪 · 协作中' : 'Hook 已就绪 · 请点「协作」') :
        state.message || '未就绪，请按下方步骤核对。'
    } catch {
      $('hook-state').textContent = '未能检测，请检查与 Mac 的连接。'
    } finally {
      button.disabled = false
    }
  }
  return {sync:()=>{ if(dialog.open) sync() }}
}

// Keep camera acquisition in the tap handler. The QR decoder loads lazily
// in its own worker, so normal reading never downloads or runs it.
export function setupScan(pair) {
  const dialog=$('scan'), video=$('scan-video'), status=$('scan-status')
  const file=$('scan-photo'), pick=$('scan-pick'), retry=$('scan-retry')
  let session=null, submitting=false
  const stop=stream=>stream?.getTracks().forEach(track=>track.stop())
  function release() {
    const s=session
    session=null
    if(!s)return
    clearTimeout(s.timer)
    s.worker?.terminate()
    stop(s.stream)
    video.srcObject=null
  }
  function show(message,preview=false) {
    status.textContent=message
    $('scan-view').hidden=!preview
    retry.hidden=preview||submitting
    pick.disabled=submitting
  }
  function fail(message) {
    release()
    show(message)
  }
  async function found(raw) {
    release()
    const prefix=location.origin+'/#pair='
    const code=raw.slice(prefix.length)
    if(!raw.startsWith(prefix)||!/^[a-zA-Z0-9_-]{32}$/.test(code)){
      show('请扫描当前 Mac 配对页的新二维码。其他网址不会打开。')
      return
    }
    submitting=true
    show('已识别，正在连接 Mac…')
    try {
      await pair(code)
      dialog.close()
      $('preferences').close()
    } catch (err) {
      submitting=false
      if(dialog.open)show(err.status===401?'二维码已使用或过期。请刷新 Mac 配对页后重新扫码。':'无法连接 Mac，请检查 Wi-Fi 后重试。')
    } finally { submitting=false }
  }
  function begin(photo=false) {
    release()
    const s=session={photo,canvas:document.createElement('canvas')}
    show(photo?'正在识别图片…':'请允许相机访问，然后对准 Mac 配对页的二维码。',!photo)
    return s
  }
  function scan(s) {
    if(session!==s)return
    try {
      if(!s.worker) {
        s.worker=new Worker('./scan-worker.js')
        s.worker.onerror=()=>{
          if(session===s)fail('扫码组件未能加载，请检查连接并重试。')
        }
        s.worker.onmessage=({data})=>{
          if(session!==s)return
          if(data!==null) return found(data)
          if(s.photo) return fail('图片中未找到二维码，请选择完整清晰的配对码。')
          s.timer=setTimeout(()=>scan(s),140)
        }
      }
      const source=s.photo?s.image:video
      const w=s.photo?source.naturalWidth:video.videoWidth
      const h=s.photo?source.naturalHeight:video.videoHeight
      if(!s.photo&&(!w||!h||video.readyState<2)){
        s.timer=setTimeout(()=>scan(s),120)
        return
      }
      const width=s.photo?w:Math.min(w,h),height=s.photo?h:width
      const scale=Math.min(1,(s.photo?1600:640)/Math.max(width,height))
      const canvas=s.canvas
      canvas.width=Math.round(width*scale)
      canvas.height=Math.round(height*scale)
      const ctx=canvas.getContext('2d',{willReadFrequently:true})
      ctx.drawImage(source,(w-width)/2,(h-height)/2,width,height,0,0,canvas.width,canvas.height)
      const pixels=ctx.getImageData(0,0,canvas.width,canvas.height)
      s.worker.postMessage({pixels,photo:s.photo},[pixels.data.buffer])
    } catch { fail('无法读取画面，请重试或从相册选择二维码。') }
  }
  async function startCamera(){
    if(submitting)return
    if(!dialog.open)dialog.showModal()
    const s=begin()
    if(!window.isSecureContext||!navigator.mediaDevices?.getUserMedia){
      fail('请用 Safari 打开 HTTPS 地址以使用相机，也可以从相册选择二维码。')
      return
    }
    try {
      const stream=await navigator.mediaDevices.getUserMedia({
        audio:false,video:{facingMode:{ideal:'environment'},width:{ideal:1280},height:{ideal:720}}
      })
      if(session!==s)return stop(stream)
      s.stream=stream
      stream.getVideoTracks()[0].onended=()=>{
        if(session===s)fail('相机已停止，请重试。')
      }
      video.muted=true
      video.srcObject=stream
      await video.play()
      if(session!==s)return
      show('将 Mac 配对页的二维码放入框内',true)
      scan(s)
    } catch(err) {
      if(session===s)fail(err.name==='NotAllowedError'?'未获相机权限。请在 Safari 的网站设置中允许相机，或从相册选择二维码。':'无法启动相机，请重试或从相册选择二维码。')
    }
  }
  $('gate-scan').onclick=$('pref-scan').onclick=retry.onclick=startCamera
  pick.onclick=()=>{
    release()
    show('请选择 Mac 配对页的二维码图片。')
    file.click()
  }
  file.onchange=async()=>{
    const image=file.files[0]
    file.value=''
    if(!image||!dialog.open||submitting)return
    const s=begin(true)
    s.image=new Image()
    const url=URL.createObjectURL(image)
    try{
      s.image.src=url
      await s.image.decode()
      scan(s)
    }catch{
      if(session===s)fail('无法打开图片，请换一张二维码照片。')
    }finally{ URL.revokeObjectURL(url) }
  }
  function close(){
    release()
    if(dialog.open)dialog.close()
  }
  $('scan-close').onclick=close
  dialog.oncancel=release
  dialog.onclose=()=>{if(!dialog.open)release()}
  window.addEventListener('pagehide',close)
  document.addEventListener('visibilitychange',()=>{
    // Opening the system photo picker also hides Safari. Its camera is
    // already released. Keep the dialog ready for the selected file.
    if(document.hidden && session && !session.photo)close()
  })
}
