// These preferences apply to this browser only. No switch edits the host's tools.
const $ = id => document.getElementById(id)
const enabled = key => localStorage.getItem('pencil.'+key) === 'on'
export const showOperationHints = () =>
  (localStorage.getItem('pencil.operationHints') ?? localStorage.getItem('pencil.lineHint')) !== 'off'
export const showDual = () => enabled('showDual') ||
  (localStorage.getItem('pencil.showDual') === null && localStorage.getItem('pencil.dual') !== null)
export const accelerators = () => ['desktop','vscode'].filter(key => enabled('fast.'+key))

export function settings({request, refresh, collaboration, frozen}) {
  const dialog = $('preferences')
  const sections = [...dialog.querySelectorAll('[data-pane]')]
  const menu = [...dialog.querySelectorAll('[data-pref]')]
  let revision = 0
  const persist = (key, value) => localStorage.setItem('pencil.'+key, value ? 'on' : 'off')
  function sync() {
    $('pref-hint').checked = showOperationHints()
    $('pref-dual').checked = showDual() || collaboration()
    $('pref-dual').disabled = collaboration()
    $('dual-lock').hidden = !collaboration()
    $('dual-lock').textContent = frozen() ? '请先撤回交接或等本轮处理完成，再关闭顶部协作开关。'
      : '请先关闭顶部的「双端协作」，再隐藏入口。'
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
      $('hook-state').textContent = state.ready ? (collaboration() ? 'Hook 已就绪 · 协作中' : 'Hook 已就绪 · 请从顶部开关进入协作') :
        state.message || '未就绪，请按下方步骤核对。'
    } catch {
      $('hook-state').textContent = '未能检测，请检查与 Mac 的连接。'
    } finally {
      button.disabled = false
    }
  }
  return {sync:()=>{ if(dialog.open) sync() }}
}
