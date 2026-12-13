import { renderToolSettings } from './drawing.js'

export function setupFreeTools(dock, conversation) {
  const panel = dock.querySelector('#free-settings')
  const pen = dock.querySelector('#free-pen')
  const eraser = dock.querySelector('#free-eraser')
  const buttons = { pen, eraser }
  const quick = [...dock.querySelectorAll('[data-color]')]
  const palette = quick.map(b => [b.getAttribute('aria-label'), b.dataset.color])
  palette.push(['琥珀', '#b27a22'], ['紫色', '#785b92'])
  const key = 'pencil.freeTools'
  let active = 'pen', saved
  try { saved = JSON.parse(localStorage.getItem(key)) } catch {}
  const inRange = (n,min,max) => Number.isInteger(n) && n>=min && n<=max
  const values = {
    color: palette.some(([,hex])=>hex===saved?.color) ? saved.color : palette[0][1],
    width: inRange(saved?.width,1,20) ? saved.width : 2,
    eraserWidth: inRange(saved?.eraserWidth,8,110) ? saved.eraserWidth : 20,
    eraseMode: saved?.eraseMode==='partial' ? 'partial' : 'whole'
  }
  function sync() {
    conversation.setFreeStyle(values)
    pen.style.setProperty('--free-color',values.color)
    for (const [tool,button] of Object.entries(buttons)) {
      button.setAttribute('aria-pressed', String(active===tool))
      button.setAttribute('aria-expanded', String(active===tool && !panel.hidden))
    }
    for (const b of quick) b.setAttribute('aria-pressed',String(values.color===b.dataset.color))
    const label = active==='pen' ? '画笔' : values.eraseMode==='partial' ? '局部擦除' : '整条擦除'
    dock.querySelector('#free-guide').textContent = label+' · 再点一次调设置'
  }
  function save() {
    sync()
    try { localStorage.setItem(key,JSON.stringify(values)) } catch {}
  }
  function close() {
    if (panel.hidden) return
    panel.hidden = true
    sync()
  }
  function choose(tool, toggle=false) {
    const show = toggle && active===tool && panel.hidden
    active = tool
    conversation.setTool(tool==='pen'?'free':'eraser')
    panel.hidden = !show
    if (show) {
      panel.setAttribute('aria-label',tool==='pen'?'画笔设置':'橡皮设置')
      renderToolSettings(panel,tool,values,save,palette)
    }
    sync()
  }
  for (const [tool,button] of Object.entries(buttons)) button.onclick=()=>choose(tool,true)
  for (const b of quick) {
    b.style.setProperty('--ink-color',b.dataset.color)
    b.onclick=()=>{
      values.color=b.dataset.color
      choose('pen')
      save()
    }
  }
  document.addEventListener('pointerdown',e=>{
    if (!dock.contains(e.target)) close()
  },true)
  document.addEventListener('keydown',e=>{
    if (e.key==='Escape' && !panel.hidden) {
      close()
      buttons[active].focus({preventScroll:true})
    }
  })
  sync()
  return { choose, close }
}
