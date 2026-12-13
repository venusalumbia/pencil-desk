// The Mac owns the index. Only keep the displayed page and its opaque choices
// in memory while the picker is open. A tap, never a search, changes threads.
const $ = id => document.getElementById(id)
const make = (tag, text, style) => {
  const el = document.createElement(tag)
  if (style) el.className = style
  if (text) el.textContent = text
  return el
}

function timeLabel(seconds) {
  const date = new Date(seconds * 1000)
  const today = new Date()
  if (date.toDateString() === today.toDateString())
    return date.toTimeString().slice(0,5)
  const year = date.getFullYear() === today.getFullYear() ? '' : date.getFullYear() + '/'
  return year + (date.getMonth()+1) + '/' + date.getDate()
}

export function setupPicker(run, request) {
  const toggle = $('choose-thread'), dialog = $('thread-picker'), search = $('vs-search')
  const list = $('vs-list'), status = $('vs-status'), more = $('vs-more')
  let sequence = 0, cursor, loading, failure
  const rows = new Map()
  function position() {
    if (!dialog.open) return
    const box = $('thread-controls').getBoundingClientRect()
    const screen = window.visualViewport
    const left = screen?.offsetLeft || 0, top = screen?.offsetTop || 0
    const width = screen?.width || innerWidth, height = screen?.height || innerHeight
    const y = Math.max(top+8,Math.min(box.bottom+6,top+height-312))
    dialog.style.top = y+'px'
    dialog.style.left = Math.max(left+10,Math.min(box.left,left+width-dialog.offsetWidth-10))+'px'
    dialog.style.maxHeight = Math.max(120,top+height-y-12)+'px'
  }
  function view(inEditor) {
    ++sequence
    rows.clear()
    list.replaceChildren()
    cursor = failure = null
    search.value = ''
    status.textContent = ''
    $('picker-sources').hidden = inEditor
    $('vs-browser').hidden = $('vs-reload').hidden = $('picker-back').hidden = !inEditor
    $('picker-heading').textContent = inEditor ? 'VS Code 对话' : '选择对话来源'
    dialog.classList.toggle('editor-list',inEditor)
    position()
  }
  function select(choice) {
    dialog.close()
    run(choice)
  }
  function render() {
    const query = search.value.trim().toLocaleLowerCase()
    const projects = new Map(), names = new Map()
    for (const row of rows.values()) {
      if (!projects.has(row.projectKey)) {
        projects.set(row.projectKey,[])
        names.set(row.project,(names.get(row.project)||0)+1)
      }
      if (!query || (row.project+' '+row.title).toLocaleLowerCase().includes(query))
        projects.get(row.projectKey).push(row)
    }
    const content = document.createDocumentFragment()
    for (const group of projects.values()) {
      if (!group.length) continue
      const {project, parent} = group[0]
      const title = names.get(project)>1 && parent ? parent+' / '+project : project
      const section = make('section')
      section.append(make('h3',title,'vs-project'))
      for (const row of group) {
        const button = make('button','','vs-thread')
        button.type = 'button'
        button.disabled = typeof row.choice!=='string' || !row.choice
        if (row.current) button.setAttribute('aria-current','true')
        button.append(make('span',row.title),make('small',row.current?'当前':timeLabel(row.updatedAt)))
        button.onclick = () => select(row.choice)
        section.append(button)
      }
      content.append(section)
    }
    list.replaceChildren(content)
    more.hidden = loading || !cursor
    $('vs-reload').disabled = loading
    status.textContent = failure || (loading ? '正在读取本机对话…' : list.childElementCount ? '' :
      query ? '未找到匹配的项目或对话' : cursor ? '这批记录中没有 VS Code 对话，可继续加载。' :
      '没有找到 VS Code 本地对话。请在 Mac 的 VS Code 中打开 Codex，发送第一条消息，再点右上角刷新。')
    status.hidden = !status.textContent
    position()
  }
  async function load(older=false) {
    const ticket = ++sequence
    if (!older) {
      rows.clear()
      cursor = null
      $('vs-scroll').scrollTop = 0
    }
    loading = true
    failure = ''
    render()
    try {
      const page = await request('vscode/list',older ? {more:cursor} : {})
      if (sequence!==ticket || !dialog.open) return
      for (const row of page.rows) rows.set(row.key,row)
      cursor = page.more
    } catch (e) {
      if (sequence!==ticket) return
      failure = e.status===401 ? '配对已失效，请重新扫码。' :
        e.status===404 ? '请在 Mac 更新并重启擘画师，再刷新此页。' :
        e.status ? e.message : '无法连接 Mac，请检查连接后重试。'
    } finally {
      if (sequence===ticket && dialog.open) {
        loading = false
        render()
      }
    }
  }
  toggle.disabled = false
  toggle.onclick = () => {
    view(false)
    dialog.showModal()
    toggle.setAttribute('aria-expanded','true')
    position()
  }
  $('picker-close').onclick = () => dialog.close()
  $('choose-desktop').onclick = () => select()
  $('choose-vscode').onclick = () => {
    view(true)
    $('picker-heading').focus({preventScroll:true})
    load()
  }
  $('picker-back').onclick = () => {
    view(false)
    $('choose-vscode').focus({preventScroll:true})
  }
  $('vs-reload').onclick = () => load()
  search.oninput = () => { $('vs-scroll').scrollTop=0; render() }
  more.onclick = () => load(true)
  dialog.addEventListener('click',e=>{
    if (e.target!==dialog) return
    const b=dialog.getBoundingClientRect()
    if (e.clientX<b.left || e.clientX>b.right || e.clientY<b.top || e.clientY>b.bottom) dialog.close()
  })
  dialog.addEventListener('close',()=>{
    if (dialog.open) return
    toggle.setAttribute('aria-expanded','false')
    view(false)
  })
  window.addEventListener('resize',position)
  window.visualViewport?.addEventListener('resize',position)
  window.visualViewport?.addEventListener('scroll',position)
  return toggle
}
