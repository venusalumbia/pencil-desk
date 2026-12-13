const WIDTH = 1280
const HEIGHT = 800
const PAGE = {left: 0, top: 0, right: WIDTH, bottom: HEIGHT}
const areaWidth = a => a.right - a.left
const areaHeight = a => a.bottom - a.top
const inkColors = [
  ['墨绿', '#214c46'], ['炭黑', '#292e30'], ['深蓝', '#315f95'],
  ['朱红', '#b84b40'], ['琥珀', '#b27a22'], ['紫色', '#785b92']
]
const tools = [
  ['pen', '画笔', 'B'], ['line', '直线', 'L'], ['circle', '圆形', 'O'],
  ['eraser', '橡皮', 'E'], ['undo', '撤销', '⌘/Ctrl Z'], ['image', '底图', '']
]
const paths = {
  pen: '<path d="m4 20 4.7-1 11-11a2.6 2.6 0 0 0-3.7-3.7l-11 11L4 20Z"/><path d="m14.8 5.6 3.6 3.6M5.2 15.3l3.6 3.6"/>',
  line: '<path d="m5.5 18.5 13-13"/><circle cx="5" cy="19" r="1.3"/><circle cx="19" cy="5" r="1.3"/>',
  circle: '<circle cx="12" cy="12" r="7.8"/>',
  eraser: '<path d="m9 19-4-4a2 2 0 0 1 0-2.8l8.8-8.8a2 2 0 0 1 2.8 0l4 4a2 2 0 0 1 0 2.8L12 19H9Z"/><path d="m8.3 9 6.8 6.8M12 19h8"/>',
  undo: '<path d="m8.5 4.5-5 5 5 5"/><path d="M4 9.5h10a6 6 0 0 1 0 12" transform="translate(0 -1) scale(1 .94)"/>',
  image: '<rect x="3.2" y="4.2" width="17.6" height="15.6" rx="2.6"/><circle cx="8.4" cy="9.2" r="1.4"/><path d="m4.4 17.6 5.3-5.1 3.4 2.9 2.6-2.7 4.4 4.3"/>'
}
const clamp = (n, lower, upper) => Math.min(upper, Math.max(lower, n))
function snapshot(state) {
  return {...state, strokes: state.strokes.map(s => ({...s, points: s.points.map(p => [...p])}))}
}

function stateOf(value) {
  return {
    version: 1,
    ...(validArea(value?.area) ? {area: {...value.area}} : {}),
    background: typeof value?.background === 'string' && value.background.length < 8_000_000 &&
      /^data:image\/(png|jpeg|webp);base64,/i.test(value.background) ? value.background : null,
    strokes: Array.isArray(value?.strokes) ? value.strokes.filter(validStroke) : []
  }
}

function validArea(a) {
  return a && [a.left,a.top,a.right,a.bottom].every(Number.isFinite) &&
    a.left <= 0 && a.top <= 0 && a.right >= WIDTH && a.bottom >= HEIGHT &&
    areaWidth(a) <= 8192 && areaHeight(a) <= 8192
}

function areaForStroke(area, stroke, view) {
  const [x, y] = stroke.points[0]
  const radius = stroke.type === 'circle' ? Math.hypot(stroke.points.at(-1)[0] - x, stroke.points.at(-1)[1] - y) : 0
  let left = x - radius, right = x + radius, top = y - radius, bottom = y + radius
  for (const [px,py] of stroke.points) {
    left = Math.min(left, px)
    top = Math.min(top, py)
    right = Math.max(right, px)
    bottom = Math.max(bottom, py)
  }
  const pad = stroke.width / 2
  const extended = {
    left: Math.floor(Math.min(area.left, Math.max(view.left, left - pad))),
    top: Math.floor(Math.min(area.top, Math.max(view.top, top - pad))),
    right: Math.ceil(Math.max(area.right, Math.min(view.right, right + pad))),
    bottom: Math.ceil(Math.max(area.bottom, Math.min(view.bottom, bottom + pad))),
  }
  return validArea(extended) && Object.keys(PAGE).some(key => extended[key] !== area[key]) ? extended : area
}

// Fit the saved page to the viewport, with extra drawable space along
// the longer axis. Strokes and the background keep the same coordinates.
function viewportArea(area, width, height) {
  const ratio = width / height
  const extraX = Math.max(0, areaHeight(area) * ratio - areaWidth(area)) / 2
  const extraY = Math.max(0, areaWidth(area) / ratio - areaHeight(area)) / 2
  return {left:area.left-extraX, top:area.top-extraY, right:area.right+extraX, bottom:area.bottom+extraY}
}

function validStroke(s) {
  return s && ['pen', 'line', 'circle', 'erase'].includes(s.type) &&
    Number.isFinite(s.width) && s.width > 0 && s.width <= 200 &&
    (s.type === 'erase' || /^#[0-9a-f]{6}$/i.test(s.color)) &&
    Array.isArray(s.points) && s.points.length > 0 &&
    s.points.every(p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite))
}

export function hasDrawing(value) {
  return Boolean(value?.background || value?.strokes?.some(s => s.type !== 'erase'))
}

function makeCanvas(area = PAGE) {
  const canvas = document.createElement('canvas')
  resizeCanvas(canvas, area)
  return canvas
}

function resizeCanvas(canvas, area) {
  const w = areaWidth(area), h = areaHeight(area)
  const density = Math.min(1, 2560 / Math.max(w, h))
  canvas.width = Math.max(1, Math.round(w * density))
  canvas.height = Math.max(1, Math.round(h * density))
}

function setInkCoordinates(ctx, area) {
  const sx = ctx.canvas.width / areaWidth(area), sy = ctx.canvas.height / areaHeight(area)
  ctx.setTransform(sx, 0, 0, sy, -area.left * sx, -area.top * sy)
}

function stroke(ctx, s) {
  const [x, y] = s.points[0]
  const end = s.points.at(-1)
  ctx.save()
  ctx.globalCompositeOperation = s.type === 'erase' ? 'destination-out' : 'source-over'
  ctx.lineWidth = s.width
  ctx.strokeStyle = ctx.fillStyle = s.color || '#000'
  ctx.lineCap = ctx.lineJoin = 'round'
  ctx.beginPath()
  if (s.points.length === 1 || (s.type !== 'pen' && s.type !== 'erase' && x === end[0] && y === end[1])) {
    ctx.arc(x, y, s.width / 2, 0, Math.PI * 2)
    ctx.fill()
  } else if (s.type === 'circle') {
    ctx.arc(x, y, Math.hypot(end[0] - x, end[1] - y), 0, Math.PI * 2)
    ctx.stroke()
  } else {
    ctx.moveTo(x, y)
    if (s.type === 'pen' && s.points.length > 2 && s.smooth) {
      for (let i = 1; i < s.points.length - 1; i++) {
        const [ax, ay] = s.points[i], [bx, by] = s.points[i + 1]
        ctx.quadraticCurveTo(ax, ay, (ax + bx) / 2, (ay + by) / 2)
      }
      ctx.lineTo(...end)
    } else {
      for (let i = 1; i < s.points.length; i++) ctx.lineTo(...s.points[i])
    }
    ctx.stroke()
  }
  ctx.restore()
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('图片读取失败，请选择 PNG、JPEG 或 WebP 图片。'))
    img.src = src
  })
}

async function compressedBackground(file) {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 16 * 1024 * 1024)
    throw new Error('请选择 16 MB 以内的 PNG、JPEG 或 WebP 图片。')
  const url = URL.createObjectURL(file)
  try {
    const img = await loadImage(url)
    if (img.naturalWidth * img.naturalHeight > 48_000_000) throw new Error('图片尺寸过大，请先缩小图片。')
    const scale = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale))
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale))
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#fff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
    return canvas.toDataURL('image/jpeg', 0.85)
  } finally {
    URL.revokeObjectURL(url)
  }
}

export async function drawingPNG(value) {
  const state = stateOf(value)
  const area = state.area || PAGE
  const canvas = makeCanvas(area)
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  if (state.background) {
    const img = await loadImage(state.background)
    const scale = Math.min(WIDTH / img.naturalWidth, HEIGHT / img.naturalHeight)
    const w = img.naturalWidth * scale, h = img.naturalHeight * scale
    setInkCoordinates(ctx, area)
    ctx.drawImage(img, (WIDTH - w) / 2, (HEIGHT - h) / 2, w, h)
    ctx.resetTransform()
  }
  const ink = makeCanvas(area)
  const inkCtx = ink.getContext('2d')
  setInkCoordinates(inkCtx, area)
  for (const s of state.strokes) stroke(inkCtx, s)
  ctx.drawImage(ink, 0, 0)
  return canvas.toDataURL('image/png')
}

function pointSegment(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1]
  const fraction = clamp(((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy || 1), 0, 1)
  return Math.hypot(p[0] - a[0] - fraction * dx, p[1] - a[1] - fraction * dy)
}

function segmentsNear(a, b, c, d, radius) {
  const side = (u, v, p) => (v[0] - u[0]) * (p[1] - u[1]) - (v[1] - u[1]) * (p[0] - u[0])
  if (side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0) return true
  return Math.min(pointSegment(a, c, d), pointSegment(b, c, d), pointSegment(c, a, b), pointSegment(d, a, b)) <= radius
}

function intersects(s, a, b, radius) {
  const tolerance = radius + s.width / 2
  const start = s.points[0]
  if (s.type === 'circle') {
    const end = s.points.at(-1)
    const r = Math.hypot(end[0] - start[0], end[1] - start[1])
    return pointSegment(start, a, b) <= r + tolerance &&
      Math.max(Math.hypot(a[0] - start[0], a[1] - start[1]), Math.hypot(b[0] - start[0], b[1] - start[1])) >= r - tolerance
  }
  if (s.points.length === 1) return pointSegment(start, a, b) <= tolerance
  return s.points.some((p, i) => i > 0 && segmentsNear(a, b, s.points[i - 1], p, tolerance))
}

function element(tag, cls, text) {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  if (text) node.textContent = text
  return node
}

// Shared controls for the sketch canvas and the free annotation layer.
// The caller owns the selected tool, panel placement and persistence.
export function renderToolSettings(panel, id, values, onChange, palette = inkColors) {
  panel.replaceChildren()
  function row(title) {
    const el = element('div', 'dw-setting')
    el.append(element('span', 'dw-label', title))
    panel.append(el)
    return el
  }
  function choice(parent, kind, label, key, value) {
    const button = element('button', kind, label)
    button.type = 'button'
    button.setAttribute('aria-pressed', String(values[key] === value))
    button.onclick = () => {
      values[key] = value
      for (const other of parent.querySelectorAll('button'))
        other.setAttribute('aria-pressed', String(other === button))
      onChange(values)
    }
    parent.append(button)
    return button
  }
  const isPen = id === 'pen'
  if (isPen) {
    const colors = row('墨色')
    for (const [name, hex] of palette) {
      const b = choice(colors, 'dw-swatch', '', 'color', hex)
      b.style.setProperty('--swatch', hex)
      b.setAttribute('aria-label', name)
      b.title = name
    }
  } else {
    const modes = row('擦除方式')
    choice(modes, 'dw-option', '局部擦除', 'eraseMode', 'partial')
    choice(modes, 'dw-option', '整条擦除', 'eraseMode', 'whole')
  }
  const caption = isPen ? '笔尖粗细' : '橡皮大小'
  const key = isPen ? 'width' : 'eraserWidth'
  const range = element('input', 'dw-range')
  range.type = 'range'
  range.setAttribute('aria-label', caption)
  range.min = isPen ? 1 : 8
  range.max = isPen ? 20 : 110
  range.value = values[key]
  const size = element('output', 'dw-size', range.value)
  range.oninput = () => {
    values[key] = Number(range.value)
    size.value = range.value
    onChange(values)
  }
  row(caption).append(range, size)
}

export function createDrawing(container, {value, onChange, guardNativeTouch = true, preferenceKey} = {}) {
  let state = snapshot(stateOf(value))
  let view = state.area || PAGE
  let layoutWidth = 0, layoutHeight = 0
  let tool = 'pen', color = inkColors[0][1], width = 4, eraserWidth = 34, eraseMode = 'partial'
  if (preferenceKey) {
    try {
      const prefs = JSON.parse(localStorage.getItem(preferenceKey))
      if (inkColors.some(([,hex])=>hex===prefs?.color)) color = prefs.color
      if (Number.isInteger(prefs?.width)) width = clamp(prefs.width,1,20)
      if (Number.isInteger(prefs?.eraserWidth)) eraserWidth = clamp(prefs.eraserWidth,8,110)
      if (prefs?.eraseMode === 'whole') eraseMode = 'whole'
    } catch {}
  }
  let active = null, openPanel = '', frame = 0, disposed = false, uploadTicket = 0, importing=false
  let keyboardPoint = [WIDTH / 2, HEIGHT / 2], keyboardVisible = false
  const past = []
  const root = element('section', 'dw')
  const toolbar = element('div', 'dw-toolbar')
  toolbar.setAttribute('role', 'group')
  toolbar.setAttribute('aria-label', '绘图工具')
  const panel = element('div', 'dw-panel')
  panel.hidden = true
  const stage = element('div', 'dw-stage')
  const paper = element('div', 'dw-paper')
  const sheet = element('div', 'dw-sheet')
  const zoom = element('span', 'dw-zoom')
  zoom.setAttribute('aria-hidden', 'true')
  zoom.hidden = true
  const fingers = new Map()
  let scale = 1, offsetX = 0, offsetY = 0
  let previousFingers = null, viewFrame = 0, zoomTimer = 0
  const background = element('img', 'dw-background')
  background.alt = ''
  background.draggable = false
  const canvas = makeCanvas(), base = makeCanvas()
  canvas.className = 'dw-ink'
  base.className = 'dw-committed'
  base.setAttribute('aria-hidden', 'true')
  canvas.tabIndex = 0
  canvas.setAttribute('aria-label', '手写画布。方向键移动，空格或回车开始和完成，Esc 取消。')
  const cursor = element('span', 'dw-cursor')
  cursor.hidden = true
  const feedback = element('div', 'dw-feedback')
  feedback.setAttribute('role', 'status')
  feedback.hidden = true
  const fileInput = element('input')
  fileInput.type = 'file'
  fileInput.accept = 'image/png,image/jpeg,image/webp'
  fileInput.hidden = true
  const buttons = new Map()
  const ctx = canvas.getContext('2d'), baseCtx = base.getContext('2d')
  const listeners = new AbortController()
  const listen = (node, event, callback, options) =>
    node.addEventListener(event, callback, {...options, signal: listeners.signal})
  // On iPadOS the native touch stream can still activate handwriting or
  // double-tap recognition even if the parallel pointer events are canceled.
  // The drawing surface already handles both ink and pinch via Pointer Events.
  if (guardNativeTouch) {
    for (const name of ['touchstart', 'touchmove', 'touchend'])
      listen(canvas, name, event => {
        if (event.cancelable) event.preventDefault()
      }, {passive: false})
  }
  const fit = element('button', 'dw-tool dw-fit')
  fit.type = 'button'
  fit.title = '恢复画板原始大小'
  fit.setAttribute('aria-label', fit.title)
  fit.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 4H4v4m12-4h4v4m0 8v4h-4M4 16v4h4"/><rect x="8" y="8" width="8" height="8" rx="1"/></svg>'
  fit.disabled = true

  function setView(nextScale, x, y) {
    scale = nextScale
    offsetX = clamp(x, 1 - scale, 0)
    offsetY = clamp(y, 1 - scale, 0)
    sheet.style.transform = `translate(${offsetX * 100}%, ${offsetY * 100}%) scale(${scale})`
    fit.disabled = scale === 1
  }

  function hideZoom() {
    clearTimeout(zoomTimer)
    zoom.hidden = true
  }

  function queueView(event) {
    // Compare the fingers together so a two-finger pan doesn't briefly register as a pinch.
    if (!previousFingers) previousFingers = [...fingers.values()]
    fingers.set(event.pointerId, [event.clientX, event.clientY])
    if (!viewFrame) viewFrame = requestAnimationFrame(moveView)
  }

  function moveView() {
    cancelAnimationFrame(viewFrame)
    viewFrame = 0
    const previous = previousFingers
    previousFingers = null
    if (!previous || previous.length > 2) return
    const current = [...fingers.values()]
    const rect = paper.getBoundingClientRect()
    const w = paper.clientWidth, h = paper.clientHeight
    if (!w || !h) return
    const center = points => points.length === 1 ? points[0] : [
      (points[0][0] + points[1][0]) / 2,
      (points[0][1] + points[1][1]) / 2,
    ]
    const distance = ([a, b]) => Math.max(12, Math.hypot(a[0] - b[0], a[1] - b[1]))
    const [oldX, oldY] = center(previous)
    const [newX, newY] = center(current)
    const nextScale = previous.length === 2
      ? clamp(scale * distance(current) / distance(previous), 1, 5)
      : scale
    const ratio = nextScale / scale
    if (Math.abs(ratio - 1) > 0.000001) {
      clearTimeout(zoomTimer)
      zoom.textContent = Math.round(nextScale * 100) + '%'
      zoom.hidden = false
      zoomTimer = setTimeout(hideZoom, 900)
    }
    const left = rect.left + paper.clientLeft
    const top = rect.top + paper.clientTop
    setView(nextScale,
      (newX - left) / w - ((oldX - left) / w - offsetX) * ratio,
      (newY - top) / h - ((oldY - top) / h - offsetY) * ratio)
  }

  listen(fit, 'click', () => {
    hideZoom()
    setView(1, 0, 0)
  })

  function syncBackground() {
    background.hidden = !state.background
    if (state.background) background.src = state.background
    else background.removeAttribute('src')
  }
  function updatePaperSize() {
    const area = state.area || PAGE
    paper.style.setProperty('--dw-paper-ratio', areaWidth(area) + ' / ' + areaHeight(area))
  }
  function layout() {
    const w = paper.clientWidth, h = paper.clientHeight
    if (!w || !h || (w === layoutWidth && h === layoutHeight)) return
    layoutWidth = w
    layoutHeight = h
    view = viewportArea(state.area || PAGE, w, h)
    for (const layer of [canvas, base]) resizeCanvas(layer, view)
    background.style.left = (-view.left / areaWidth(view) * 100) + '%'
    background.style.top = (-view.top / areaHeight(view) * 100) + '%'
    background.style.width = (WIDTH / areaWidth(view) * 100) + '%'
    background.style.height = (HEIGHT / areaHeight(view) * 100) + '%'
    repaint()
  }
  function refreshBase() {
    baseCtx.resetTransform()
    baseCtx.clearRect(0, 0, base.width, base.height)
    setInkCoordinates(baseCtx, view)
    for (const s of state.strokes) stroke(baseCtx, s)
  }
  function paint() {
    frame = 0
    ctx.resetTransform()
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    const erasing = active?.draft?.type === 'erase' || Boolean(active?.removed?.size)
    base.style.visibility = erasing ? 'hidden' : ''
    if (active?.removed?.size) {
      setInkCoordinates(ctx, view)
      for (const s of state.strokes) if (!active.removed.has(s)) stroke(ctx, s)
    } else if (erasing) ctx.drawImage(base, 0, 0)
    if (active?.draft) {
      setInkCoordinates(ctx, view)
      stroke(ctx, active.draft)
    }
  }
  function schedule() { if (!frame) frame = requestAnimationFrame(paint) }
  function repaint() {
    cancelAnimationFrame(frame)
    frame = 0
    refreshBase()
    paint()
  }
  function syncTools() {
    for (const [id, button] of buttons) {
      if (['undo', 'image'].includes(id)) continue
      button.setAttribute('aria-pressed', String(id === tool))
      if (id === 'pen' || id === 'eraser') button.setAttribute('aria-expanded', String(openPanel === id))
    }
    buttons.get('undo').disabled = !past.length && !state.strokes.length
    root.style.setProperty('--dw-ink', color)
    paper.dataset.tool = tool
  }
  function change(next, remember = true, appended = null) {
    if (remember) {
      past.push(state)
      if (past.length > 32) past.shift()
    }
    const oldBg = state.background
    const oldArea = state.area
    state = next
    if (oldBg !== state.background) syncBackground()
    const areaChanged = oldArea !== state.area
    if (areaChanged) {
      updatePaperSize()
      // Keep the sheet still while drawing in the expanded view, including
      // when a stroke adds new space to the saved page.
      if (!paper.closest('.sketch-full')) layout()
    }
    if (appended) {
      stroke(baseCtx, appended)
      schedule()
    } else repaint()
    buttons.get('undo').disabled = !past.length && !state.strokes.length
    // State and its completed strokes are immutable; avoid deep-copying the
    // entire notebook in the pointer event. value() still returns a copy.
    onChange?.(state)
  }
  function closePanel() {
    if (!openPanel) return
    openPanel = ''
    panel.hidden = true
    syncTools()
  }
  function cancel() {
    if (!active) return
    active = null
    schedule()
  }
  function undo() {
    cancel()
    if (past.length) change(past.pop(), false)
    else if (state.strokes.length) change({...state, strokes: state.strokes.slice(0, -1)}, false)
  }

  function showPanel(id) {
    openPanel = id
    panel.hidden = false
    renderToolSettings(panel, id, {color, width, eraserWidth, eraseMode}, values => {
      color = values.color
      width = values.width
      eraserWidth = values.eraserWidth
      eraseMode = values.eraseMode
      if (preferenceKey) {
        try { localStorage.setItem(preferenceKey, JSON.stringify(values)) } catch {}
      }
      if (keyboardVisible) updateCursor(keyboardPoint, true)
      syncTools()
    })
    syncTools()
  }
  function select(id, allowPanel = true) {
    if (id === 'undo') { closePanel(); undo(); return }
    if (id === 'image') { closePanel(); fileInput.click(); return }
    cancel()
    if (allowPanel && tool === id && ['pen', 'eraser'].includes(id) && openPanel !== id) {
      showPanel(id)
    } else {
      tool = id
      closePanel()
    }
    cursor.hidden = true
    keyboardVisible = false
    syncTools()
  }
  for (const [id, label, shortcut] of tools) {
    const b = element('button', 'dw-tool')
    b.type = 'button'
    b.dataset.tool = id
    const extra = id === 'pen' || id === 'eraser' ? '，再次点按打开设置' : ''
    b.title = id === 'image' ? '上传背景图片' : label + (shortcut ? ' (' + shortcut + ')' : '') + extra
    b.setAttribute('aria-label', id === 'image' ? '上传背景图片' : label)
    b.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + paths[id] + '</svg>'
    b.append(element('span', 'dw-tool-name', label))
    listen(b, 'click', () => select(id))
    buttons.set(id, b)
    toolbar.append(b)
  }
  listen(fileInput, 'change', async () => {
    const file = fileInput.files[0]
    fileInput.value = ''
    if (!file) return
    const ticket = ++uploadTicket
    importing=true
    try {
      const data = await compressedBackground(file)
      if (disposed || ticket !== uploadTicket) return
      feedback.hidden = true
      change({...state, background: data})
    } catch (err) {
      if (disposed || ticket !== uploadTicket) return
      feedback.textContent = err.message
      feedback.hidden = false
    } finally {
      if (ticket===uploadTicket) importing=false
    }
  })

  function localPoint(event, rect = canvas.getBoundingClientRect()) {
    return [
      clamp(Math.round((view.left + (event.clientX - rect.left) / rect.width * areaWidth(view)) * 10) / 10, view.left, view.right),
      clamp(Math.round((view.top + (event.clientY - rect.top) / rect.height * areaHeight(view)) * 10) / 10, view.top, view.bottom),
    ]
  }
  function updateCursor(p, show) {
    cursor.hidden = !show
    if (!show) return
    cursor.style.left = (100 * (p[0] - view.left) / areaWidth(view)) + '%'
    cursor.style.top = (100 * (p[1] - view.top) / areaHeight(view)) + '%'
    cursor.style.width = (100 * (tool === 'eraser' ? eraserWidth : Math.max(10, width)) / areaWidth(view)) + '%'
  }
  function eraseThrough(a, b) {
    for (const s of state.strokes) {
      if (s.type !== 'erase' && !active.removed.has(s) && intersects(s, a, b, eraserWidth / 2))
        active.removed.add(s)
    }
  }
  function begin(p, pointerId, pointerType) {
    closePanel()
    if (tool === 'eraser' && eraseMode === 'whole') {
      active = {pointerId, pointerType, removed: new Set(), last: p}
      eraseThrough(p, p)
    } else {
      const erasing = tool === 'eraser'
      active = {
        pointerId, pointerType,
        draft: {
          type: erasing ? 'erase' : tool, color, width: erasing ? eraserWidth : width,
          ...(tool === 'pen' ? {smooth: true} : {}), points: [p],
        },
      }
    }
    schedule()
  }
  function extend(p) {
    if (active.removed) {
      eraseThrough(active.last, p)
      active.last = p
    } else {
      const points = active.draft.points
      const last = points.at(-1)
      if (p[0] === last[0] && p[1] === last[1]) return
      if (tool === 'circle' || tool === 'line') points[1] = p
      else points.push(p)
    }
    schedule()
  }
  function finish() {
    const done = active
    let next
    if (done.draft?.type === 'erase' && hasDrawing({strokes: state.strokes})) {
      // A blank pass should neither create an attachment nor consume an undo step.
      cancelAnimationFrame(frame)
      paint()
      const before = new Uint32Array(baseCtx.getImageData(0, 0, base.width, base.height).data.buffer)
      const after = new Uint32Array(ctx.getImageData(0, 0, canvas.width, canvas.height).data.buffer)
      if (after.some((pixel, i) => pixel !== before[i]))
        next = after.some(pixel => pixel !== 0) ? [...state.strokes, done.draft] : []
    }
    if (done.removed?.size) {
      next = state.strokes.filter(s => !done.removed.has(s))
      if (next.some(s => s.type === 'erase')) {
        cancelAnimationFrame(frame)
        paint()
        const visible = new Uint32Array(ctx.getImageData(0, 0, canvas.width, canvas.height).data.buffer)
        if (!visible.some(pixel => pixel !== 0)) next = []
      }
    } else if (done.draft && done.draft.type !== 'erase') {
      next = [...state.strokes, done.draft]
    }
    active = null
    if (next) {
      if (!next.some(s => s.type !== 'erase')) next = []
      const area = done.draft && done.draft.type !== 'erase' && paper.closest('.sketch-full')
        ? areaForStroke(state.area || PAGE, done.draft, view) : state.area
      const expandedArea = area && (area.left || area.top || area.right !== WIDTH || area.bottom !== HEIGHT)
      const appended = done.draft?.type !== 'erase' ? done.draft : null
      change({...state, strokes: next, ...(expandedArea ? {area} : {})}, true, appended)
    } else schedule()
  }
  listen(canvas, 'pointerdown', e => {
    if (e.button !== 0) return
    if (active) {
      // A new Pencil contact can arrive after WebKit lost the previous
      // end event. Close that stroke before accepting the fresh contact.
      if (e.pointerType !== 'pen' || active.pointerType !== 'pen') return
      finish()
    }
    layout()
    e.preventDefault()
    try { canvas.setPointerCapture(e.pointerId) } catch {}
    moveView()
    if (e.pointerType === 'touch') {
      fingers.set(e.pointerId, [e.clientX, e.clientY])
      cursor.hidden = true
      return
    }
    fingers.clear()
    if (document.activeElement !== canvas) canvas.focus({preventScroll: true})
    keyboardVisible = false
    const p = localPoint(e)
    updateCursor(p, tool === 'eraser')
    begin(p, e.pointerId, e.pointerType)
  })
  listen(canvas, 'pointermove', e => {
    if (e.pointerType === 'touch') {
      if (fingers.has(e.pointerId)) queueView(e)
      return
    }
    if (active && active.pointerId !== e.pointerId) return
    const rect = canvas.getBoundingClientRect()
    const p = localPoint(e, rect)
    keyboardVisible = false
    updateCursor(p, tool === 'eraser')
    if (!active) return
    e.preventDefault()
    for (const sample of e.getCoalescedEvents?.() || []) extend(localPoint(sample, rect))
    extend(p)
  })
  listen(canvas, 'pointerup', e => {
    if (fingers.has(e.pointerId)) moveView()
    if (fingers.delete(e.pointerId)) return
    if (!active || active.pointerId !== e.pointerId) return
    extend(localPoint(e))
    finish()
    if (e.pointerType !== 'mouse') cursor.hidden = true
  })
  for (const event of ['pointercancel', 'lostpointercapture'])
    listen(canvas, event, e => {
      if (fingers.has(e.pointerId)) moveView()
      fingers.delete(e.pointerId)
      if (active?.pointerId !== e.pointerId) return
      if (event === 'lostpointercapture' && canvas.hasPointerCapture(e.pointerId)) return
      if (active.pointerType === 'pen' && active.draft?.type === 'pen' && active.draft.points.length > 1) finish()
      else cancel()
    })
  listen(canvas, 'pointerleave', () => { if (!active && !keyboardVisible) cursor.hidden = true })
  listen(canvas, 'blur', () => {
    if (active?.pointerId === 'keyboard') cancel()
    keyboardVisible = false
    cursor.hidden = true
  })
  listen(root, 'keydown', e => {
    if (e.key === 'Escape') {
      if (active || openPanel) e.preventDefault()
      cancel()
      closePanel()
      return
    }
    if (e.target.tagName === 'INPUT') return
    const key = e.key.toLowerCase()
    if ((e.ctrlKey || e.metaKey) && key === 'z' && !e.shiftKey) {
      e.preventDefault()
      undo()
      return
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return
    const shortcut = {b:'pen', l:'line', o:'circle', e:'eraser'}[key]
    if (shortcut) { e.preventDefault(); select(shortcut, false); canvas.focus(); return }
    if (e.target !== canvas || (active && active.pointerId !== 'keyboard')) return
    const delta = {ArrowLeft:[-1,0], ArrowRight:[1,0], ArrowUp:[0,-1], ArrowDown:[0,1]}[e.key]
    if (delta) {
      e.preventDefault()
      const step = e.shiftKey ? 32 : 6
      keyboardPoint = [
        clamp(keyboardPoint[0] + delta[0] * step, view.left, view.right),
        clamp(keyboardPoint[1] + delta[1] * step, view.top, view.bottom),
      ]
      if (active) extend(keyboardPoint)
    } else if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault()
      if (e.repeat) return
      if (active) finish()
      else begin(keyboardPoint, 'keyboard')
    } else return
    keyboardVisible = true
    updateCursor(keyboardPoint, true)
  })
  listen(document, 'pointerdown', e => { if (openPanel && !root.contains(e.target)) closePanel() })
  toolbar.append(fit)
  sheet.append(background, base, canvas, cursor)
  paper.append(sheet, zoom)
  stage.append(paper)
  root.append(toolbar, panel, fileInput, feedback, stage)
  container.append(root)
  updatePaperSize()
  const observer = new ResizeObserver(layout)
  observer.observe(paper)
  syncBackground()
  syncTools()
  layout()
  repaint()
  return {
    value: () => snapshot(state),
    isDrawing: () => Boolean(active),
    isImporting: () => importing,
    exportPNG: () => drawingPNG(state),
    destroy() {
      disposed = true
      cancelAnimationFrame(frame)
      cancelAnimationFrame(viewFrame)
      hideZoom()
      listeners.abort()
      observer.disconnect()
      root.remove()
      past.length = 0
    }
  }
}
