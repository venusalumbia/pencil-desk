import { setupLayouts } from './layout.js'
import { setupMargin } from './margin.js'
import { readingParts, readingPreview } from './reading-order.js'
import { setupScan, settings, defaultMarkTool, autoExpand, creationInput, keyboardOnOpen, showOperationHints, showDual, accelerators } from './settings.js'
import { apiURL, loadWorkspace, setupRefresh, rememberTag, readSelection } from './thread-switch.js'
import { setupFreeTools } from './free-tools.js'
import { reviewFree, freePayload } from './free-review.js'
import { createVoice } from './voice.js'
import { createConversation, renderMessageBody } from './conversation.js'
import { createDrawing, drawingPNG, hasDrawing } from './drawing.js'
import { createSketchExpansion } from './sketch-expand.js'
import { read, write, entries } from './store.js'
import { handoffState, renderCollab, showSetup } from './collab.js'
const $ = (id) => document.getElementById(id)
const sketchExpansion = createSketchExpansion($('sketch'), $('expand-sketch'))
const uuid = () => {
  const b = crypto.getRandomValues(new Uint8Array(16))
  b[6] = (b[6] & 15) | 64
  b[8] = (b[8] & 63) | 128
  return Array.from(
    b,
    (x, i) => ([4, 6, 8, 10].includes(i) ? '-' : '') + x.toString(16).padStart(2, '0'),
  ).join('')
}
const docs = new Map(),
  jobs = new Map(),
  anchorImages = new Map(),
  drawingDrafts = new Set()
// Only creations in this page belong to its undo history. Never infer
// ownership from timestamps of drafts synced from another device.
const createdHere = [], redoStack = []
function forgetCreation(id) {
  const i = createdHere.indexOf(id)
  if (i >= 0) createdHere.splice(i, 1)
  const j = redoStack.findIndex(entry => entry.draft?.id === id)
  if (j >= 0) redoStack.splice(j, 1)
}
function latestCreation() {
  while (createdHere.length) {
    const n = note(createdHere.at(-1))
    if (n && !sealed(n)) return n
    createdHere.pop()
  }
}
let freeMode=false
const freeUndo=[], freeRedo=[]
function freeDraft() {
  return pending().find(n=>n.kind==='free')
}
function writeFree(n,strokes) {
  save(n.id,strokes.length ? {...n,strokes} : null,{defer:true})
  // No full sidebar, Markdown or annotation layout pass on each pen lift.
  if (!n.strokes.length || !strokes.length) renderNotes()
  else {
    conversation.setFreeStrokes(notes().flatMap(v=>v.strokes || []))
    refreshHistory()
  }
}
function changeFree(stroke,eraser) {
  const n=freeDraft() || {id:uuid(),created:Date.now(),type:'note',kind:'free',strokes:[]}
  const after=stroke ? [...n.strokes,stroke] : conversation.erase(n.strokes,eraser)
  if (after===n.strokes) return
  freeUndo.push({n,after})
  if (freeUndo.length>200) freeUndo.shift()
  freeRedo.length=0
  writeFree(n,after)
}
function stepFree(from,to,redo) {
  if (conversation.drawing()) return conversation.cancel(false)
  const op=from.pop()
  if (!op || sealed(op.n)) return refreshHistory()
  const expected=redo ? op.n.strokes : op.after
  if (note(op.n.id)?.strokes !== (expected.length ? expected : undefined)) {
    freeUndo.length=freeRedo.length=0
    refreshHistory()
    return toast('自由标画已在其他设备更新')
  }
  to.push(op)
  writeFree(op.n,redo ? op.after : op.n.strokes)
}
function refreshHistory() {
  const drawing = conversation.hasGesture()
  const latest = latestCreation()
  const eligible = mode && page === 'read' && !busy
  const current = latest && latest.id === opened
  const count = conversation.count()
  $('mark-dock').hidden = freeMode || !mode || page !== 'read'
  $('free-dock').hidden = !freeMode || !mode || page !== 'read'
  if (freeMode) {
    $('undo-open').hidden=true
    $('undo-annotation').disabled=!eligible || !(freeUndo.length || conversation.drawing())
    $('undo-annotation').title='撤回自由标画'
    $('redo-annotation').disabled=!eligible || conversation.drawing() || !freeRedo.length
    return
  }
  $('mark-count').hidden = !count
  $('mark-count').textContent = count+' 笔'
  $('create-note').disabled = !eligible || !count || conversation.drawing()
  $('undo-open').hidden = !eligible || drawing || !current
  $('undo-annotation').disabled = !eligible || !(drawing || (latest && (!opened || current)))
  $('undo-annotation').title = drawing ? '撤回当前圈画' : '撤回最近创建的批注'
  $('redo-annotation').disabled = !eligible || conversation.drawing() || !redoStack.length
}
function undoAnnotation() {
  if (!mode || busy || page !== 'read') return
  if (freeMode) return stepFree(freeUndo,freeRedo,false)
  if (conversation.hasGesture()) {
    const selection = conversation.undoGesture()
    if (selection) redoStack.push({ selection })
    refreshHistory()
    return
  }
  const draft = latestCreation()
  if (!draft || (opened && draft.id !== opened)) return
  if (opened) closeEditor()
  createdHere.pop()
  redoStack.push({ draft })
  save(draft.id, null)
  renderNotes()
}
function redoAnnotation() {
  if (!mode || busy || page !== 'read' || conversation.drawing()) return
  if (freeMode) return stepFree(freeRedo,freeUndo,true)
  const entry = redoStack.pop()
  if (!entry) return
  if (entry.selection) {
    if (!conversation.redoGesture(entry.selection)) toast('原消息已不在当前对话中')
  } else {
    const n = entry.draft
    if (!note(n.id) && !sealed(n)) {
      save(n.id, n)
      createdHere.push(n.id)
      renderNotes()
    }
  }
  refreshHistory()
}
// Image decoding can finish while the draft is undone. Patch its snapshot
// without recreating a deleted note or losing the attachment on redo.
function patchDraft(id, update) {
  const current = note(id)
  if (current) {
    if (!sealed(current)) save(id, update(current))
    return
  }
  const entry = redoStack.find(item => item.draft?.id === id)
  if (entry) entry.draft = update(entry.draft)
}
let reviewedBatch = null,
  editingSummaryRound = null
let switching=false, epoch=0, refreshControl, photoImports=0
let thread = '',
  prefix = '',
  mode = false,
  page = 'read',
  opened = null,
  inkWidget = null,
  sketchWidget = null,
  full = false,
  inkShown = false,
  editRect = null,
  historyTag = '',
  messages = [],
  syncTimer,
  drawingSaveTimer,
  pollTimer,
  toastTimer,
  busy = false,
  firstPaint = true,
  initial = true,
  syncing = null,
  polling = false,
  watermark = 0
const localKey = (k) => 'pencil.' + thread + '.' + k
let dual=localStorage.getItem('pencil.dual')==='on', checking=false, handoffWarning=''
const handoff=()=>handoffState(jobs,localStorage.getItem(localKey('dismissedHandoff')))
const frozen=()=>!!handoff().active
function toast(str) {
  $('toast').textContent = str
  $('toast').hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => ($('toast').hidden = true), 4800)
}
function connection(yes) {
  $('read-tab').classList.toggle('online', yes)
  $('connection').classList.toggle('online', yes)
  $('connection').lastChild.textContent = yes ? ' Mac 已连接' : ' 等待重连'
}
async function request(path, body, target = thread) {
  const opts =
    body === undefined
      ? {}
      : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(target ? {...body,threadId:target} : body) }
  const response = await fetch(apiURL(path,target), { ...opts, cache:'no-store',
    signal:AbortSignal.timeout?.(path==='switch' || path==='bind' || path==='vscode/select' ? 20000 : 15000) })
  const data = await response.json()
  if (!response.ok) {
    const e = new Error(data.error || '连接失败')
    e.status = response.status
    throw e
  }
  return data
}
function gate(text) {
  $('gate').hidden = false
  $('gate-info').textContent = text
  $('local-pair').hidden = !['localhost', '127.0.0.1'].includes(location.hostname)
  connection(false)
}
function notes() {
  return [...docs.values()]
    .map((r) => r.value)
    .filter((n) => n?.type === 'note')
    .sort((a, b) => a.created - b.created || a.id.localeCompare(b.id))
}
function note(id) {
  return docs.get(id)?.value
}
function drawingInProgress() {
  return sketchWidget?.isDrawing() || inkWidget?.isDrawing()
}
function persistDraft(key, record) {
  write(key, record).catch(() => toast('本机草稿存储空间不足，请保持页面打开以同步到 Mac'))
}
function flushDrawingDrafts(force = false) {
  clearTimeout(drawingSaveTimer)
  drawingSaveTimer = undefined
  if (!drawingDrafts.size) return
  if (!force && drawingInProgress()) {
    drawingSaveTimer = setTimeout(flushDrawingDrafts, 140)
    return
  }
  for (const id of drawingDrafts) {
    const record = docs.get(id)
    if (record) persistDraft(prefix + id, record)
  }
  drawingDrafts.clear()
}
function queueSync() {
  if (switching) return
  clearTimeout(syncTimer)
  syncTimer = setTimeout(syncDocs, 400)
}
function save(id, value, { defer = false } = {}) {
  const old = docs.get(id)
  const record = { value, version: old?.version || 0, dirty: true, seq: (old?.seq || 0) + 1 }
  docs.set(id, record)
  if (defer) {
    drawingDrafts.add(id)
    drawingSaveTimer ??= setTimeout(flushDrawingDrafts, 140)
  } else {
    drawingDrafts.delete(id)
    persistDraft(prefix + id, record)
  }
  $('save-state').textContent = '正在保存草稿…'
  queueSync()
}
function syncDocs() {
  if (!thread) return Promise.resolve()
  if (drawingInProgress()) {
    queueSync()
    return Promise.resolve()
  }
  flushDrawingDrafts()
  if (!syncing)
    syncing = flushDocs().finally(() => {
      syncing = null
    })
  return syncing
}
async function flushDocs() {
  try {
    for (const [id, start] of docs) {
      if (!start.dirty) continue
      try {
        const out = await request('docs', { id, value: start.value, version: start.version })
        const latest = docs.get(id)
        const next = { ...latest, version: out.version, dirty: latest.seq !== start.seq }
        docs.set(id, next)
        await write(prefix + id, next)
      } catch (e) {
        if (e.status !== 409) throw e
        const fresh = (await request('docs?since=' + Math.max(0, start.version - 1))).find((r) => r.id === id)
        if (!fresh) throw e
        const latest = docs.get(id)
        const row = { value: fresh.value, version: fresh.version, seq: 0, dirty: false }
        forgetCreation(id)
        docs.set(id, row)
        renderNotes()
        await write(prefix + id, row)
        if (JSON.stringify(fresh.value) !== JSON.stringify(latest.value) && latest.value) {
          if (latest.value.type === 'summary') {
            const text = [fresh.value?.text, latest.value.text].filter(Boolean).join('\n\n')
            save(id, { type: 'summary', text })
            if (!$('summary-editor').hidden && id === summaryKey()) $('summary-text').value = text
            toast('已合并两台设备编辑的总说明')
            continue
          }
          const dup = uuid(),
            v = latest.value
          save(
            dup,
            v.type === 'note'
              ? { ...v, id: dup, created: Date.now() }
              : {
                  id: dup,
                  type: 'note',
                  kind: 'normal',
                  created: Date.now(),
                  text: '另一设备同步时保留的草图',
                  drawing: v.drawing,
                  photos: [],
                },
          )
          toast('检测到同时编辑，已另外保留本机草稿')
        }
      }
    }
    const updates = await request('docs?since=' + watermark)
    // An arriving sync must not replace a canvas while a stroke is active.
    if (drawingInProgress()) {
      queueSync()
      return
    }
    let changed = false
    for (const v of updates) {
      watermark = Math.max(watermark, v.version)
      const rec = docs.get(v.id)
      if (rec?.dirty || rec?.version === v.version) continue
      const row = { version: v.version, value: v.value, dirty: false, seq: 0 }
      forgetCreation(v.id)
      docs.set(v.id, row)
      await write(prefix + v.id, row)
      changed = true
      if (v.id === 'sketch' && page === 'sketch') mountSketch()
      if (
        v.id === summaryKey() &&
        !$('summary-editor').hidden &&
        document.activeElement !== $('summary-text')
      )
        $('summary-text').value = v.value?.text || ''
    }
    if (changed) {
      renderNotes()
      if (opened && !note(opened)) closeEditor()
      else if (opened && document.activeElement !== $('comment')) renderEditor(false)
    }
    $('save-state').textContent = [...docs.values()].some((d) => d.dirty) ? '有草稿待同步' : '草稿已保存'
  } catch (e) {
    $('save-state').textContent = '草稿保存在此设备，等待同步'
    if (e.status === 401) gate(e.message)
  }
}
const margin = setupMargin($('reader'), $('rail'))
const conversation = createConversation($('reader'), {
  onPins: margin.pins,
  onFree: changeFree,
  onGestureChange: () => { refreshHistory(); refreshJump() },
  onMark: () => { redoStack.length = 0 },
  onCreate: (anchor, rect, capture) => {
    const n = {
      type: 'note',
      id: uuid(),
      created: Date.now(),
      kind: 'normal',
      text: '',
      photos: [],
      anchor: capture ? { ...anchor, imageUnavailable: true } : anchor,
    }
    redoStack.length = 0
    createdHere.push(n.id)
    save(n.id, n)
    renderNotes()
    if (!dual && autoExpand()) {
      // Keep focus and microphone startup inside the Create button's user gesture.
      const input = creationInput()
      openEditor(n.id, rect, input === 'keyboard')
      if (input === 'voice') commentVoice.start()
      else if (!input && matchMedia('(any-pointer: coarse)').matches) showTypingEntry(true)
    }
    if (capture) {
      const task = capture.then((imageFields) => {
        anchorImages.delete(n.id)
        patchDraft(n.id, latest => ({
          ...latest, anchor: { ...latest.anchor, imageUnavailable: false, ...imageFields }
        }))
        if (opened === n.id) renderAnchor(note(n.id))
        if (imageFields.imageUnavailable) toast('当前区域未能生成截图，可在批注中添加参考图片')
      })
      anchorImages.set(n.id, task)
      if (opened === n.id) renderAnchor(n)
    }
  },
  onOpen: (id, rect) => opened === id ? closeEditor() : openEditor(id, rect, keyboardOnOpen()),
})
function annotationGroups() {
  const all = notes()
  const byId = new Map(all.map((n) => [n.id, n]))
  const sent = new Set()
  const history = [...jobs.values()]
    .filter((j) => (j.kind === 'batch' && j.status !== 'failed') || (j.kind==='collab' && j.status==='done'))
    .sort((a, b) => (a.created || 0) - (b.created || 0))
    .map((job, i) => {
      const round = job.round === undefined ? i + 1 : job.round
      const items = (job.refs || []).flatMap((id, offset) => {
        sent.add(id)
        const n = byId.get(id)
        return n
          ? [{ ...n, index: offset + 1, round, pinLabel: round ? round + '.' + (offset + 1) : '待核' }]
          : []
      })
      return { round, items, summary: job.summary }
    })
  const round = Math.max(0, ...history.map((g) => g.round)) + 1
  const draft = all
    .filter((n) => n.kind !== 'question' && !sent.has(n.id))
    .sort((a,b)=>Number(a.kind==='free')-Number(b.kind==='free'))
    .map((n, i) => ({ ...n, index: i + 1, round }))
  const questions = all
    .filter((n) => n.kind === 'question')
    .sort((a, b) => (a.questionAt || a.created) - (b.questionAt || b.created))
    .map((n, i) => ({ ...n, index: i + 1, pinLabel: '问 ' + (i + 1) }))
  return { history, draft, round, questions }
}
function related(n) {
  return [...jobs.values()]
    .filter((j) => j.refs?.includes(n.id))
    .sort((a, b) => (b.created || 0) - (a.created || 0))[0]
}
function sealed(n) {
  const job = related(n)
  return job && job.status !== 'failed'
}
function label(n) {
  const j = related(n)
  if (j?.kind==='collab' && j.status==='ready') return '等待 Mac 发送'
  if (j?.kind==='collab' && j.status==='claimed') return '已关联'
  if (j?.kind==='collab' && j.status==='failed') return '草稿'
  if (!j) return n.kind === 'question' ? '待提问' : '草稿'
  if (j.status === 'failed') return '发送失败'
  if (j.status === 'uncertain') return '待核对'
  if (j.status === 'done') {
    if (n.kind === 'question') return '已回答'
    const delivery = j.result?.status === 'queued' ? '已入队' : '已送达'
    return j.result?.direct ? '直连 · ' + delivery : j.result?.fallback ? '普通队列 · ' + delivery : delivery
  }
  return n.kind === 'question' ? '正在提问' : '提交中'
}
// Update just the edited card on input. Do not recompute ink or scroll the list.
const cardText = new Map()
function updateCardText(n) {
  const body = cardText.get(n.id)
  if (!body) return
  body.textContent = n.text?.trim() || (n.photos?.length ? '附图 ' + n.photos.length + ' 张'
    : hasDrawing(n.drawing) ? '已附手绘' : '')
  body.hidden = !body.textContent
}
function renderNotes() {
  const { history, draft, round, questions } = annotationGroups()
  if (editingSummaryRound !== null && editingSummaryRound !== round) closeSummary()
  const hasSummary = !!summaryText(round).trim()
  $('round-summary').classList.toggle('has-summary', hasSummary)
  const all = [...history.flatMap((g) => g.items), ...draft, ...questions]
  conversation.setNotes(all.filter((n) => n.anchor))
  conversation.setFreeStrokes(all.flatMap(n=>n.strokes || []))
  $('note-count').textContent = draft.length
  const list = $('note-list')
  const past = $('past-notes')
  list.replaceChildren()
  past.replaceChildren()
  $('archive').hidden = !history.length
  $('archive').querySelector('summary').textContent = '历史批注 · ' + history.length + ' 轮'
  $('margin-summary').textContent = hasSummary ? '查看本轮总说明' : '＋ 本轮总说明'
  cardText.clear()
  function addItem(n, into) {
    const btn = document.createElement('button')
    btn.className = 'railitem'
    btn.dataset.noteId = n.id
    const tag = document.createElement('span')
    tag.className = 'card-number'
    tag.textContent = n.kind==='free' ? '✎' : (n.kind==='question' ? '问 ' : '') + n.index
    const quote = document.createElement('span')
    quote.className = 'card-quote'
    quote.textContent = n.kind==='free' ? '自由标画' : n.anchor ? describeAnchor(n) : '草图'
    const headline = document.createElement('span')
    headline.className = 'card-heading'
    headline.append(tag, quote)
    const body = document.createElement('span')
    body.className = 'card-body'
    cardText.set(n.id, body)
    updateCardText(n)
    btn.append(headline,body)
    btn.title = label(n)
    if (related(n) || n.kind==='question') {
      const state = document.createElement('small')
      state.textContent = btn.title
      btn.append(state)
    }
    btn.onclick = () => {
      if (n.kind==='free') {
        setPage('read')
        conversation.scrollToMessage(n.strokes[0].messageId)
        return
      }
      if (n.anchor) {
        setPage('read')
        conversation.scrollToNote(n)
      }
      hideRail()
      openEditor(n.id, null, keyboardOnOpen())
    }
    into.append(btn)
  }
  function group(heading, entries, kind, summary) {
    const section = document.createElement('div')
    section.className = 'note-group ' + kind
    const title = document.createElement('h4')
    title.textContent = heading
    section.append(title)
    if (summary) {
      const details = document.createElement('details')
      const toggle = document.createElement('summary')
      toggle.textContent = '总说明'
      details.append(toggle, empty(summary))
      section.append(details)
    }
    for (const n of entries) addItem(n, section)
    const target = kind === 'history-group' ? past : list
    target.append(section)
  }
  group('第 ' + round + ' 轮 · ' + (frozen()?'已交接':'待发'), draft, 'draft-group', '')
  if (!draft.length) list.lastChild.append(empty(dual ? '圈画后创建批注，再交给 Mac。' : '用笔圈画正文，创建的批注会出现在这里。'))
  for (const g of [...history].reverse())
    group(g.round ? '第 ' + g.round + ' 轮' : '发送记录待核对', g.items, 'history-group', g.summary)
  if (questions.length) group('问题', questions, 'question-group', '')
  refreshSend()
}
function empty(s) {
  const el = document.createElement('p')
  el.className = 'empty'
  el.textContent = s
  return el
}
function pending() {
  return annotationGroups().draft
}
function summaryKey(round = annotationGroups().round) {
  return 'summary-round-' + round
}
function summaryText(round) {
  return docs.get(summaryKey(round))?.value?.text || ''
}
const commentVoice = createVoice($('comment-voice'), $('comment'), () => showTypingEntry(false),
  active => { $('editor-done').disabled = busy || (active && note(opened)?.kind === 'question') })
const summaryVoice = createVoice($('summary-voice'), $('summary-text'))
function openSummary() {
  closeEditor()
  editingSummaryRound = annotationGroups().round
  $('summary-title').textContent = '第 ' + editingSummaryRound + ' 轮 · 总说明'
  $('summary-text').value = summaryText(editingSummaryRound)
  $('summary-editor').hidden = false
  $('round-summary').setAttribute('aria-expanded', 'true')
  $('summary-text').focus({ preventScroll: true })
}
function closeSummary() {
  summaryVoice.close()
  if (document.activeElement === $('summary-text')) $('summary-text').blur()
  editingSummaryRound = null
  $('summary-editor').hidden = true
  $('round-summary').setAttribute('aria-expanded', 'false')
}
function refreshSend() {
  refreshHistory()
  const draft=pending()
  $('dual').hidden = !showDual() && !dual && !frozen()
  preferences.sync()
  const count = draft.length
  const wide = !$('side-panel').hidden && !compact.matches
  $('send-main').querySelector('span').textContent = wide ? '发送批注' : '发送'
  const badge = $('send-main').querySelector('b')
  badge.hidden = !count
  badge.textContent = count || ''
  $('mode').querySelector('span').textContent = wide ? (mode ? '返回阅读' : '批注模式') : (mode ? '阅读' : '批注')
  $('send-main').disabled = !count || busy
  renderCollab({dual,state:handoff(),mode,page,draft,busy,checking:checking||initial,
    summary:!!summaryText().trim(),warning:handoffWarning})
  if (wide && !dual) $('note-heading').textContent = '我的批注'
  $('classic-label').textContent = mode ? '批注中' : '阅读'
  $('margin-summary').hidden = $('round-summary').hidden
  $('mode').setAttribute('aria-label',dual ? $('mode').textContent : mode ? '返回阅读' : '批注模式')
  $('send-main').setAttribute('aria-label',dual ? $('send-main').querySelector('span').textContent : '发送批注')
}
function updateNote(change) {
  if (!opened) return
  const n = note(opened)
  if (!n || sealed(n)) return
  if (change.kind === 'question' && n.kind !== 'question') change.questionAt = Date.now()
  save(n.id, { ...n, ...change }, { defer: 'drawing' in change })
  if (!('drawing' in change)) updateCardText(note(n.id))
  // Typing and ink updates do not move the arrow or its numbered pin.
  if ('kind' in change) renderNotes()
}
function setMode(value) {
  const entering = value && !mode
  mode = value
  conversation.setMode(mode)
  $('mode').setAttribute('aria-pressed', String(mode))
  $('workbench').classList.toggle('marking',mode)
  $('gesture-help').hidden = !mode || page !== 'read'
  if (entering) chooseMarkTool(defaultMarkTool())
  if (!mode) lineHint.hidden = true
  refreshSend()
}
function setPage(p) {
  if (p==='sketch' && page==='read' && !switching) keepView()
  page = p
  closeEditor()
  closeSummary()
  if (p !== 'sketch') sketchExpansion.close()
  hideRail()
  $('reader').hidden = p !== 'read'
  $('sketch').hidden = p !== 'sketch'
  $('mode').hidden = p !== 'read'
  $('send-main').hidden = p !== 'read'
  $('round-summary').hidden = p !== 'read'
  $('read-tab').setAttribute('aria-pressed', p === 'read')
  $('sketch-tab').setAttribute('aria-pressed', p === 'sketch')
  $('workbench').classList.toggle('sketching',p==='sketch')
  $('gesture-help').hidden = !mode || p !== 'read'
  if (p !== 'read') lineHint.hidden = true
  refreshHistory()
  refreshJump()
  if (p === 'sketch' && !sketchWidget) mountSketch()
  localStorage.setItem(localKey('page'), p)
  refreshSend()
}
function mountSketch() {
  sketchWidget?.destroy()
  sketchWidget = createDrawing($('sketch-drawing'), {
    preferenceKey: 'pencil.sketchTools',
    value: docs.get('sketch')?.value?.drawing,
    onChange: (drawing) => save('sketch', { type: 'sketch', drawing }, { defer: true }),
  })
}
function showTypingEntry(show) {
  $('start-typing').hidden = !show
  $('comment').hidden = show
  document.querySelector('.editor-compose label').htmlFor = show ? 'start-typing' : 'comment'
}
function focusDraftComment(id) {
  const comment = $('comment')
  if (opened !== id || comment.readOnly) return
  // Like Summary, reveal and focus the textarea synchronously in the
  // trusted button click. The first Pencil tap never targets a text field.
  showTypingEntry(false)
  comment.focus({ preventScroll: true })
}
function openEditor(id, rect, focusComment = false) {
  const n = note(id)
  if (!n) return
  closeEditor()
  closeSummary()
  opened = id
  conversation.highlight(id)
  editRect = rect
  inkShown = !!hasDrawing(n.drawing)
  full = false
  $('expand').textContent = '展开整页'
  $('editor').hidden = false
  renderEditor(true)
  positionEditor()
  if (focusComment && !dual) focusDraftComment(id)
}
function closeEditor() {
  commentVoice.close()
  if (document.activeElement === $('comment')) $('comment').blur()
  if (opened && drawingDrafts.has(opened)) flushDrawingDrafts(true)
  if (opened && note(opened)) {
    updateCardText(note(opened))
    margin.schedule()
  }
  opened = null
  conversation.highlight(null)
  inkWidget?.destroy()
  inkWidget = null
  $('editor').hidden = true
  showTypingEntry(false)
  $('editor').classList.remove('full')
  refreshHistory()
}
// Observe taps without an overlay: scrolling, Pencil strokes and pin clicks
// must still reach the conversation. Only close the panel open at press time.
let outsideTap = null
document.addEventListener('pointerdown', e => {
  outsideTap = null
  if ((!opened && editingSummaryRound === null) || !e.isPrimary || e.button !== 0 || drawingInProgress()) return
  // Leave the panel's own toggle to its click handler so it doesn't reopen.
  if (e.target.closest(opened ? '#editor, .pd-note-pin' : '#summary-editor, #round-summary, #margin-summary')) return
  outsideTap = { id: e.pointerId, note: opened, round: editingSummaryRound, x: e.clientX, y: e.clientY }
}, true)
function beyondTap(e) {
  return Math.hypot(e.clientX - outsideTap.x, e.clientY - outsideTap.y) > 8
}
document.addEventListener('pointermove', e => {
  if (outsideTap?.id === e.pointerId && beyondTap(e)) outsideTap = null
}, true)
document.addEventListener('pointercancel', e => {
  if (outsideTap?.id === e.pointerId) outsideTap = null
}, true)
document.addEventListener('pointerup', e => {
  if (outsideTap?.id !== e.pointerId) return
  const dismiss = outsideTap.note === opened && outsideTap.round === editingSummaryRound &&
    !beyondTap(e) && !$(opened ? 'editor' : 'summary-editor').contains(e.target)
  outsideTap = null
  if (!dismiss) return
  if (opened) closeEditor()
  else closeSummary()
}, true)
function positionEditor() {
  if (!opened) return
  const editor = $('editor')
  // Keep the input above the keyboard before focus, with no dependence on
  // the visual viewport's transient offsets or keyboard dismissal events.
  const touch = matchMedia('(any-pointer: coarse)').matches
  editor.classList.toggle('touch-editor', touch)
  if (touch || full) {
    editor.style.removeProperty('left')
    editor.style.removeProperty('top')
    return
  }
  const host = $('workbench').getBoundingClientRect()
  const w = editor.offsetWidth,
    h = editor.offsetHeight
  const left = editRect
    ? editRect.right - host.left + w + 12 < host.width
      ? editRect.right - host.left + 9
      : editRect.left - host.left - w - 9
    : host.width - w - 22
  const y = editRect ? editRect.top - host.top : 84
  editor.style.left = Math.max(8, Math.min(host.width - w - 8, left)) + 'px'
  editor.style.top = Math.max(8, Math.min(host.height - h - 8, y)) + 'px'
}
function describeAnchor(n) {
  if (n.anchor?.more) {
    const parts = readingParts(n.anchor,messages)
    return (1+n.anchor.more.length)+' 笔 · '+readingPreview(parts,describePart)
  }
  return describePart(n.anchor)
}
function describePart(anchor) {
  const loc = anchor?.locator
  if (loc?.kind==='lines') return loc.label+' · '+loc.sample
  if (loc && loc.kind !== 'text')
    return (loc.kind === 'section' ? '整节 · ' : '整项 · ' + loc.label + ' ') + loc.sample
  return anchor?.quote || (anchor ? '圈选的区域' : '草图')
}
function renderAnchor(n, reset = false) {
  const capturing = anchorImages.has(n.id)
  const detail = capturing
    ? '（正在截取圈选区域…）'
    : n.anchor?.imageUnavailable
      ? '（局部截图不可用，可附参考图）'
      : ''
  $('quote').textContent = describeAnchor(n) + detail
  const preview = $('anchor-preview')
  const image = preview.querySelector('img')
  preview.hidden = !n.anchor?.image
  if (reset) preview.open = false
  if (n.anchor?.image && image.src !== n.anchor.image) image.src = n.anchor.image
  if (!n.anchor?.image) image.removeAttribute('src')
}
function renderEditor(recreate) {
  const n = note(opened)
  if (!n) return
  const locked = !!sealed(n),
    q = n.kind === 'question',
    job = related(n)
  const groups = annotationGroups()
  const displayed = (
    q ? groups.questions : [...groups.draft, ...groups.history.flatMap((g) => g.items)]
  ).find((entry) => entry.id === n.id)
  $('editor-number').textContent = displayed
    ? q || !displayed.round
      ? displayed.pinLabel
      : '第 ' + displayed.round + ' 轮 · ' + displayed.index
    : ''
  $('editor').classList.toggle('question-editor', q)
  const paired = dual && !q && (!locked || job?.kind==='collab')
  $('editor-title').textContent = q ? '问题批注' : paired ? '协作批注' : '普通批注'
  document.querySelector('.editor-compose').hidden = paired && !n.text
  $('mac-tip').hidden = !paired || locked
  $('mac-tip').textContent = '在 Mac 的 Codex 输入框用 '+(displayed?.index||'')+'. 写说明。'
  renderAnchor(n, recreate)
  $('normal-kind').setAttribute('aria-pressed', !q)
  $('question-kind').setAttribute('aria-pressed', q)
  $('normal-kind').disabled = locked
  $('question-kind').disabled = locked
  $('editor-status').textContent = label(n)
  if ($('comment').value !== n.text) $('comment').value = n.text || ''
  $('comment').readOnly = locked
  commentVoice.lock(locked || busy)
  if ((locked || n.text) && !$('start-typing').hidden) showTypingEntry(false)
  $('photo-label').hidden = locked
  $('delete-note').hidden = locked
  $('toggle-ink').hidden = locked && !n.drawing
  $('toggle-ink').setAttribute('aria-pressed', inkShown)
  $('photo-strip').replaceChildren()
  for (const [i, src] of (n.photos || []).entries()) {
    const item = document.createElement('div')
    item.className = 'thumb'
    const img = new Image()
    img.src = src
    img.alt = '引用图片 ' + (i + 1)
    item.append(img)
    if (!locked) {
      const del = document.createElement('button')
      del.textContent = '×'
      del.setAttribute('aria-label', '移除图片')
      del.onclick = () => {
        updateNote({ photos: note(opened).photos.filter((_, j) => i !== j) })
        renderEditor(false)
      }
      item.append(del)
    }
    $('photo-strip').append(item)
  }
  if (recreate) {
    inkWidget?.destroy()
    inkWidget = null
    $('note-ink').replaceChildren()
  }
  $('note-ink').hidden = !inkShown
  if (inkShown && !locked && !inkWidget)
    inkWidget = createDrawing($('note-ink'), {
      preferenceKey: 'pencil.noteTools',
      value: n.drawing,
      onChange: (drawing) => updateNote({ drawing }),
    })
  if (inkShown && locked && recreate && hasDrawing(n.drawing)) {
    const img = new Image()
    img.alt = '附带的手绘'
    img.style.width = '100%'
    $('note-ink').append(img)
    drawingPNG(n.drawing)
      .then((url) => (img.src = url))
      .catch(() => {})
  }
  $('answer-area').hidden = !job || job.kind==='collab' || (!q && !['failed', 'uncertain'].includes(job.status))
  $('answer-area').querySelector('h3').textContent = q
    ? job?.result?.mode === 'fork'
      ? '关联分支的回答'
      : '侧边回答'
    : '提交回执'
  $('answer-text').textContent =
    job?.result?.answer ||
    job?.result?.error ||
    (job?.status === 'uncertain'
      ? 'Mac 服务曾中断，请先核对 Codex 对话中的投递情况。'
      : '已发出问题，回答会保存在这条批注中。')
  $('answer-text').classList.toggle('pd-message-body', !!job?.result?.answer)
  if (job?.result?.answer) renderMessageBody($('answer-text'), { text: job.result.answer })
  $('editor-done').textContent = q && !locked ? '提问' : '收起并保存'
  if (locked) $('editor-done').textContent = '收起'
  $('editor-done').disabled = busy || (q && commentVoice.active)
  refreshHistory()
}
function hideRail() {
  $('rail').classList.remove('open')
  $('side-panel').classList.remove('open')
  syncRail()
}
function showMainReview(viewOnly=false) {
  const { draft, round } = annotationGroups()
  const all = viewOnly ? handoff().job.refs.map(id=>draft.find(n=>n.id===id)).filter(Boolean) : draft
  if (!all.length) return
  // Start the local write before previewing. A quick cancel + reload can
  // otherwise race the delayed pen save and the pagehide transaction.
  flushDrawingDrafts()
  closeSummary()
  const summary = summaryText(round).trim()
  try {
    for (const n of all) if (n.kind==='free') n.groups=conversation.inspectFree(n.strokes)
  } catch (e) { return toast(e.message) }
  reviewedBatch = { notes: all, round, summary, viewOnly, paired:dual }
  const ready=()=>{
    if (reviewedBatch?.notes===all)
      $('confirm-review').disabled=busy || all.some(n=>n.groups?.some(g=>!g.ready))
  }
  $('review-title').textContent = (dual?'协作 · ':'发送')+'第 ' + round + ' 轮批注'
  const project=$('thread-project').textContent
  $('review-destination').hidden=!project
  $('review-destination').textContent=project ? project+' ／ '+$('thread-title').textContent : ''
  $('review-hint').textContent=viewOnly?'等待 Mac 发送。需要修改时请先撤回交接。':
    dual?'核对自由标画后暂存，最后在 Mac 的 Codex 里发送。':'核对批注和自由标画后，一起发给 Mac 上的 Codex。'
  $('confirm-review').hidden=viewOnly
  $('confirm-review').textContent=dual?'交给 Mac':'确认发送'
  $('review-summary').hidden = !summary
  $('review-summary').textContent = summary
  $('review-list').replaceChildren()
  for (const n of all) {
    if (n.kind==='free') {
      const heading=document.createElement('h3')
      heading.textContent='自由标画'
      $('review-list').append(heading)
      if (viewOnly) $('review-list').append(empty('已随本轮交接，可在原文查看笔迹。'))
      else reviewFree($('review-list'),n.groups,ready)
      continue
    }
    const el = document.createElement('div')
    el.className = 'review-item'
    const title = document.createElement('strong')
    title.textContent = '#' + n.index + '　' + describeAnchor(n).slice(0, 75)
    const detail = document.createElement('small')
    detail.textContent =
      (n.text || '附带圈画或草图') + (n.photos?.length ? ' · ' + n.photos.length + ' 张图' : '')
    el.append(title, detail)
    if (n.anchor?.image || n.photos?.length || hasDrawing(n.drawing)) {
      const media = document.createElement('details')
      const summary = document.createElement('summary')
      summary.textContent = '预览随附图像'
      media.append(summary)
      media.addEventListener('toggle', async () => {
        if (!media.open || media.childElementCount > 1) return
        try {
          const { images } = await toPayload(n)
          for (const src of images) {
            const img = new Image()
            img.alt = '批注随附图像'
            img.src = src
            media.append(img)
          }
        } catch {
          toast('图像预览失败，请重新打开批注检查')
        }
      })
      el.append(media)
    }
    $('review-list').append(el)
  }
  ready()
  $('review').showModal()
  return reviewedBatch
}
async function toPayload(n) {
  if (n.kind==='free') return freePayload(n)
  await anchorImages.get(n.id)
  const original = note(n.id)?.anchor || n.anchor || {}
  const parts = readingParts(original, messages)
  const a = parts[0], images = []
  if (original.image) images.push(original.image)
  if (hasDrawing(n.drawing)) images.push(await drawingPNG(n.drawing))
  images.push(...(n.photos || []))
  const quote = (a.quote || '').trim()
  const source = messages.find((m) => m.id === a.messageId)?.text || ''
  const before = a.affix?.before?.trim() || ''
  const after = a.affix?.after?.trim() || ''
  const repeated = !!quote && source.indexOf(quote) !== source.lastIndexOf(quote)
  const context =
    a.reference === 'text' && (!a.locator || a.locator.kind === 'text') && quote && (quote.length <= 12 || repeated)
      ? [before.slice(-45), '「' + quote.slice(0, 70) + '」', after.slice(0, 45)].filter(Boolean).join(' ')
      : ''
  return {
    id: n.id,
    messageId: a.messageId || '',
    ...(a.locator ? { locator: a.locator } : {}),
    ...(a.sourceRef ? { sourceRef: a.sourceRef } : {}),
    ...(parts.length>1 ? { targets:parts.map(({messageId,sourceRef,locator,quote}) =>
      ({messageId,sourceRef,locator,quote})) } : {}),
    quote,
    ...(context && (before || after) ? { context, contextNeeded: true } : {}),
    text: n.text || '',
    index: n.index,
    images,
  }
}
async function sendNotes(kind, batch, meta = {}) {
  if (busy || !batch.length) return
  busy = true
  refreshSend()
  $('editor-done').disabled = true
  commentVoice.lock(true)
  $('confirm-review').disabled = true
  try {
    await syncDocs()
    const refs = batch.map((n) => n.id)
    const key = kind + ':' + refs.join('|')
    let saved = await read(localKey('outbox:' + key))
    const payload = await Promise.all(batch.map(toPayload))
    if (
      saved &&
      (JSON.stringify(saved.notes) !== JSON.stringify(payload) ||
        saved.round !== meta.round ||
        (saved.summary || '') !== (meta.summary || ''))
    ) {
      const existing = (await request('jobs')).find((job) => job.id === saved.id)
      if (existing && existing.status !== 'failed') {
        jobs.set(existing.id, existing)
        await write(localKey('outbox:' + key), null)
        throw new Error('上次发送已受理，保留原回执。')
      }
      saved = null
    }
    if (!saved) {
      saved = { id: uuid(), kind, notes: payload, ...meta }
      await write(localKey('outbox:' + key), saved)
    }
    const links = kind==='batch' ? accelerators() : []
    const receipt = await request('jobs', links.length ? {...saved, accelerators:links} : saved)
    jobs.set(receipt.id, { ...receipt, created: receipt.created || Date.now() / 1000 })
    if (kind === 'batch') redoStack.length = freeUndo.length = freeRedo.length = 0
    await write(localKey('outbox:' + key), null)
    if (kind === 'batch' && mode) setMode(false)
    if ($('review').open) $('review').close()
    toast(kind === 'question' ? '已提交问题，回答将回到这里' : '已提交，正在向主对话投递')
    if (opened) renderEditor(true)
    await pollJobs()
  } catch (e) {
    if (e.status === 409) {
      $('review').close()
      await pollJobs().catch(() => {})
    }
    toast(e.message || '投递未确认，重新点击可查询同一回执')
  } finally {
    busy = false
    refreshSend()
    $('confirm-review').disabled = false
    if (opened) renderEditor(false)
    renderNotes()
  }
}
function syncHandoff() {
  const state=handoff()
  if (state.active) {
    dual=true
    if (page!=='read') setPage('read')
  }
  if (dual && (state.active || state.done) && mode) setMode(false)
}
function toggleDual(value) {
  closeEditor()
  closeSummary()
  dual=value
  handoffWarning=''
  localStorage.setItem('pencil.dual',dual?'on':'off')
  if (handoff().done) localStorage.setItem(localKey('dismissedHandoff'),handoff().job.id)
  setMode(dual)
  renderNotes()
}
async function enableDual(){
  if(checking || busy || switching || initial || frozen()) return
  checking=true
  $('check-hook').disabled=true
  const started=epoch
  refreshSend()
  try {
    const state=await request('collab')
    if(started!==epoch || frozen()) return
    if(!state.ready) return showSetup(state)
    $('collab-setup').close()
    toggleDual(true)
  } catch(e){
    if(started===epoch) showSetup({message:e.message || '请检查 Mac 连接后重新检测'})
  } finally {
    checking=false
    $('check-hook').disabled=false
    refreshSend()
  }
}
function checkActions(){
  if (conversation.hasGesture()) return '请先创建批注或撤回当前圈画'
  if (busy || switching || photoImports || drawingInProgress() || sketchWidget?.isImporting() || inkWidget?.isImporting())
    return '正在保存，请稍后再试'
}
async function transfer({notes:batch,round,summary}={}) {
  const problem=checkActions()
  if(problem) return toast(problem)
  const {job,ready,claimed}=handoff()
  if(claimed || (!ready && !batch?.length)) return
  const withdraw=!batch
  if (withdraw!==!!ready) return toast('交接状态已改变，请核对')
  busy=true
  handoffWarning=''
  $('workbench').inert=true
  $('confirm-review').disabled=true
  refreshSend()
  try {
    let data
    if (withdraw) {
      data={action:'withdraw',id:job.id}
    } else {
      await saveBeforeSwitch()
      const latest=annotationGroups()
      if (latest.round!==round || latest.draft.length!==batch.length || summaryText(round).trim()!==summary ||
          batch.some((n,i)=>n.id!==latest.draft[i].id || n.strokes!==latest.draft[i].strokes ||
            n.drawing!==latest.draft[i].drawing || n.text!==latest.draft[i].text ||
            n.photos!==latest.draft[i].photos))
        throw new Error('草稿刚刚更新，请核对后重新交接')
      const versions=Object.fromEntries(batch.map(n=>[n.id,docs.get(n.id).version]))
      const payload=await Promise.all(batch.map(toPayload))
      data={action:'stage',id:uuid(),round,summary,notes:payload,versions}
    }
    const receipt=await request('collab',data)
    jobs.set(receipt.id,receipt)
    await write(localKey('jobs'),[...jobs.values()]).catch(()=>{})
    if (withdraw) {
      setMode(true)
      toast('已撤回，Mac 输入框中的文字保持不变')
    } else {
      syncHandoff()
    }
  } catch(e){
    await pollJobs().catch(()=>{})
    if(!frozen()) {
      handoffWarning=e.message || '暂时无法确认交接，请检查 Mac 连接'
      if (handoffWarning.includes('Hook') || handoffWarning.includes('UserPromptSubmit'))
        showSetup(await request('collab').catch(()=>({message:handoffWarning})))
    } else toast(e.message || '请核对当前状态')
  } finally {
    busy=false
    $('workbench').inert=false
    if($('review').open) $('review').close()
    syncHandoff()
    renderNotes()
  }
}
async function pollJobs() {
  const started=epoch
  const previous=handoff()
  const result = await request('jobs')
  if (started!==epoch) return
  const before = opened ? JSON.stringify(related(note(opened) || {})) : ''
  let changed = false
  for (const j of result) {
    // An older in-flight GET may return after staging, withdrawal or completion.
    const old=jobs.get(j.id)
    if (old?.kind==='collab' && (['failed','done'].includes(old.status) ||
        (old.status==='claimed' && j.status==='ready'))) continue
    if (JSON.stringify(jobs.get(j.id)) !== JSON.stringify(j)) changed = true
    jobs.set(j.id, j)
  }
  syncHandoff()
  if (changed) {
    const now=handoff()
    if (previous.active && !now.active) {
      if ($('review').open) $('review').close()
      if (now.done) redoStack.length=freeUndo.length=freeRedo.length=0
      else if (dual) setMode(true)
    }
    write(localKey('jobs'), [...jobs.values()]).catch(() => {})
    renderNotes()
    if (opened && before !== JSON.stringify(related(note(opened) || {}))) renderEditor(true)
  }
}
// Preserve the reading anchor, including while drawing or editing. Offer
// a jump only when there really is a newer message below the viewport.
let unseen = null
function refreshJump() {
  const reader = $('reader')
  if (unseen && page === 'read') {
    const latest = reader.querySelector('.pd-message:last-child')
    if (!latest || latest.getBoundingClientRect().top < reader.getBoundingClientRect().bottom - 28)
      unseen = null
  }
  $('jump-latest').hidden = !unseen || page !== 'read' || conversation.hasGesture()
}
$('jump-latest').onclick = () => {
  if (unseen) conversation.scrollToMessage(unseen)
  unseen = null
  refreshJump()
}
function present(data) {
  const previous = messages.at(-1)?.id
  messages = data.messages || []
  const title = data.title || '当前 Codex 会话'
  $('thread-title').textContent = title
  $('source-name').textContent = $('source-name').title = title
  $('menu').title = '对话目录 · ' + title
  $('thread-project').hidden = !data.vscodeProject
  $('thread-project').textContent = data.vscodeProject ? 'VS Code · '+data.vscodeProject : ''
  $('thread-controls').classList.toggle('on-vscode',!!data.vscodeProject)
  conversation.setMessages(messages)
  if (previous && previous !== messages.at(-1)?.id)
    unseen = messages.some(m => m.id === previous) ? messages.at(-1)?.id : null
  refreshJump()
  if ($('directory').open || !$('side-panel').hidden) renderOutline()
  if (firstPaint && messages.length) {
    firstPaint = false
    let view
    try {
      view = JSON.parse(localStorage.getItem(localKey('view')) || 'null')
    } catch {}
    const id = (messages.filter((m) => m.role === 'assistant').at(-1) || messages.at(-1)).id
    const locate = () => (view ? conversation.restoreView(view) : conversation.scrollToMessage(id))
    locate()
    // Initial image decode changes the height of older messages. Keep the chosen
    // message in place until the reader starts interacting with the page.
    const reader = $('reader'),
      guard = new AbortController()
    let touched = false
    const stop = () => {
      touched = true
      guard.abort()
    }
    for (const t of ['wheel', 'touchstart', 'pointerdown', 'keydown'])
      reader.addEventListener(t, stop, { once: true, passive: true, signal: guard.signal })
    const imgs = [...reader.querySelectorAll('img')].filter((im) => !im.complete)
    const paintEpoch=epoch
    const stable = () => {
      if (paintEpoch===epoch && !touched && page === 'read') locate()
    }
    for (const im of imgs) im.addEventListener('load', stable, { once: true, signal: guard.signal })
    Promise.race([
      Promise.allSettled([document.fonts.ready, ...imgs.map((im) => im.decode())]),
      new Promise((r) => setTimeout(r, 1600)),
    ]).then(() => {
      requestAnimationFrame(() => {
        stable()
        guard.abort()
      })
    })
  }
}
async function history() {
  const started=epoch
  const res = await fetch(apiURL('history',thread), {
    cache: 'no-store',
    headers: historyTag ? { 'If-None-Match': historyTag, 'X-Desk-Delta': '1' } : {},
  })
  if (res.status === 304) return
  const data = await res.json()
  if (started!==epoch) return
  if (!res.ok) {
    const e = new Error(data.error || '无法读取对话')
    e.status = res.status
    throw e
  }
  if (data.base) {
    if (data.base !== historyTag || !Number.isInteger(data.keep) || data.keep < 0 || data.keep > messages.length) {
      historyTag = ''
      enqueue('history')
      return
    }
    data.messages = messages.slice(0, data.keep).concat(data.messages)
    delete data.base
    delete data.keep
  }
  const tag = res.headers.get('ETag')
  if (tag !== historyTag || !messages.length) {
    historyTag = tag
    present(data)
    write(localKey('history'), { tag, data }).then(()=>rememberTag(tag)).catch(() => {})
  }
}
const pendingUpdates = new Set()
let stream = null, updateTimer
function enqueue(topic) {
  if (switching) return
  if (topic === 'ready') {
    for (const key of ['history', 'jobs', 'docs']) pendingUpdates.add(key)
  } else pendingUpdates.add(topic)
  if (!polling && !updateTimer) updateTimer = setTimeout(drainUpdates, 55)
}
async function drainUpdates() {
  clearTimeout(updateTimer)
  updateTimer = null
  if (switching || polling || document.hidden || !pendingUpdates.size) return
  const next = new Set(pendingUpdates)
  pendingUpdates.clear()
  polling = true
  const started=epoch
  try {
    const work = []
    if (next.has('history')) work.push(history().then(()=>started===epoch && pollJobs()))
    else if (next.has('jobs')) work.push(pollJobs())
    if (next.has('docs')) work.push(syncDocs())
    await Promise.all(work)
    if (started!==epoch) return
    connection(true)
    $('gate').hidden = true
  } catch (e) {
    if (started!==epoch) return
    connection(false)
    if (e.status === 401) gate(e.message)
    else if (!messages.length) {
      $('gate').hidden = false
      $('gate-info').textContent = '读取对话时遇到问题：' + e.message
    }
  } finally {
    if (started===epoch) {
      polling = false
      if (pendingUpdates.size) updateTimer = setTimeout(drainUpdates, 55)
    }
  }
}
function resync() { enqueue('ready') }
function watchdog(ms) {
  clearInterval(pollTimer)
  pollTimer = setInterval(() => {
    resync()
    if (stream?.readyState !== 1) checkBinding()
  }, ms)
}
function pauseUpdates() {
  clearInterval(pollTimer)
  stream?.close()
  stream = null
}
function connectUpdates() {
  if (!thread || document.hidden || initial || switching) return
  pauseUpdates()
  watchdog(4500)
  resync()
  if (!window.EventSource) return
  const feed = stream = new EventSource(apiURL('events',thread))
  feed.onmessage = e => {
    if (stream !== feed) return
    if (e.data === 'binding') return checkBinding()
    if (e.data === 'ready') watchdog(30000)
    enqueue(e.data)
  }
  feed.onerror = () => {
    if (stream !== feed) return
    watchdog(4500)
    // EventSource retries interrupted streams. An unrecoverable HTTP
    // response (e.g. old service during an update) closes it permanently.
    if (feed.readyState === EventSource.CLOSED) {
      stream = null
      setTimeout(() => { if (!stream && !document.hidden) connectUpdates() }, 30000)
    }
  }
}
function rememberThread() {
  localStorage.setItem('pencil.lastThread',thread)
  sessionStorage.setItem('pencil.openThread',thread)
}
function lastThread() {
  return sessionStorage.getItem('pencil.openThread') || localStorage.getItem('pencil.lastThread')
}

async function saveBeforeSwitch() {
  keepView()
  closeEditor()
  closeSummary()
  await Promise.all(anchorImages.values())
  flushDrawingDrafts(true)
  // An older in-flight save may not include the last keystroke.
  const dirty=()=>[...docs.values()].some(d=>d.dirty)
  if (syncing) await syncing
  if (dirty()) await syncDocs()
  if (dirty()) throw new Error('草稿尚未同步，已保留当前页面。请恢复连接后重试')
}

function installWorkspace(result, next) {
  const {threadId,history,tag}=result
  const changed=threadId!==thread
  if (changed) {
    // Clear every page-local reference before exposing a new destination.
    clearTimeout(scrollTimer)
    sketchWidget?.destroy()
    sketchWidget=null
    reviewedBatch=null
    createdHere.length=redoStack.length=freeUndo.length=freeRedo.length=0
    messages=[]
    unseen=null
    firstPaint=true
    conversation.setMessages([])
    docs.clear()
    jobs.clear()
    thread=threadId
    prefix=next.prefix
    watermark=next.watermark
    for (const [id,record] of next.docs) docs.set(id,record)
    for (const job of next.jobs) jobs.set(job.id,job)
    rememberThread()
    handoffWarning=''
    setMode(dual && !frozen() && !handoff().done)
    setPage('read')
  }
  if (changed || historyTag!==tag || !messages.length) {
    historyTag=tag
    present(history)
  }
  if (changed) {
    renderNotes()
    if (next.page==='sketch' && !frozen()) setPage('sketch')
    write(localKey('jobs'),next.jobs).catch(()=>{})
  }
  if (!result.fromCache)
    write(localKey('history'),{tag,data:history}).then(()=>rememberTag(tag)).catch(()=>{})
  connection(true)
  $('gate').hidden=true
  toast(changed ? '已切换至「'+history.title+'」' : '当前对话已更新')
}

// A Mac command is a one-time selection, never a retargeting of the
// workspace being edited. Keep the old page interactive until it can save.
let pendingBinding, stagedSelection, bindingCheck = 0
async function checkBinding() {
  if (initial || switching || document.hidden) return
  const seq = ++bindingCheck
  const live = await request('session').catch(() => null)
  if (!live || seq !== bindingCheck || switching || live.threadId !== thread) return
  if (pendingBinding === live.binding || (!live.binding && stagedSelection)) return
  stagedSelection = undefined
  pendingBinding = live.binding
  $('skill-switch').hidden = !pendingBinding
  if (!pendingBinding || busy || document.hidden || page === 'sketch' ||
      !$('editor').hidden || !$('summary-editor').hidden ||
      document.querySelector('dialog[open]') || conversation.hasGesture() ||
      drawingInProgress() || conversation.drawing() || photoImports ||
      sketchWidget?.isImporting() || inkWidget?.isImporting()) return
  await refreshThread(undefined,pendingBinding)
}
$('skill-switch').onclick = () => {
  if (pendingBinding) refreshThread(undefined,pendingBinding)
}
async function refreshThread(choice,binding) {
  if (initial || switching) return
  if (busy || $('review').open) return toast('请等待当前提交完成')
  if (drawingInProgress() || conversation.drawing()) return toast('请先完成当前这笔')
  if (conversation.hasGesture()) return toast('还有未创建的圈画，请先创建批注或撤回')
  if (photoImports || sketchWidget?.isImporting() || inkWidget?.isImporting())
    return toast('正在载入图片，请稍后再刷新')
  switching=true
  refreshControl.busy(true)
  epoch++
  pauseUpdates()
  clearTimeout(syncTimer)
  clearTimeout(updateTimer)
  updateTimer=null
  polling=false
  pendingUpdates.clear()
  try {
    await saveBeforeSwitch()
    // /bind consumes a one-time ticket. Keep its verified selection in
    // this tab until docs and jobs arrive, so a retry never replays it.
    if (binding && !stagedSelection) stagedSelection = await request('bind',{binding})
    const result = binding ? stagedSelection : await readSelection(request,choice)
    const next=result.threadId===thread ? null : await loadWorkspace(result,request)
    installWorkspace(result,next)
    bindingCheck++
    stagedSelection = undefined
    pendingBinding = undefined
    $('skill-switch').hidden = true
  } catch (e) {
    if (e.status===401) gate(e.message)
    else toast(e instanceof TypeError || e.name==='TimeoutError' ? '暂时无法连接 Mac，已保留当前页面' : e.message)
  } finally {
    switching=false
    refreshControl.busy(false)
    connectUpdates()
    if (binding && pendingBinding && !stagedSelection) checkBinding()
  }
}

async function start() {
  try {
    const params = new URLSearchParams(location.hash.slice(1))
    if (params.has('pair')) {
      const code = params.get('pair')
      window.history.replaceState(null, '', location.pathname)
      try {
        await request('pair', { code })
      } catch (e) {
        if (!(await request('session').catch(() => null))) throw e
      }
    }
    let live
    try {
      live = await request('session',undefined,lastThread())
    } catch (e) {
      if (e.status === 401) throw e
      const old = lastThread()
      if (!old) throw e
      live = { threadId: old }
    }
    thread = live.threadId
    prefix = 'doc:' + thread + ':'
    rememberThread()
    for (const [id, r] of await entries(prefix)) docs.set(id, r)
    for (const j of (await read(localKey('jobs'))) || []) jobs.set(j.id, j)
    const data = await read(localKey('history'))
    if (data) {
      historyTag = data.tag
      rememberTag(historyTag)
      present(data.data)
    }
    renderNotes()
    initial = false
    refreshControl=setupRefresh(refreshThread,request)
    syncHandoff()
    setPage(!frozen() && localStorage.getItem(localKey('page')) === 'sketch' ? 'sketch' : 'read')
    setMode(dual && !frozen() && !handoff().done)
    connectUpdates()
    if (live.binding) checkBinding()
  } catch (e) {
    gate(e.message || '请扫描 Mac 上的配对二维码')
  }
}
function resizeImage(file) {
  return new Promise((resolve, reject) => {
    const img = new Image(),
      url = URL.createObjectURL(file)
    img.onload = () => {
      try {
        const s = Math.min(1, 1800 / Math.max(img.width, img.height))
        const c = document.createElement('canvas')
        c.width = Math.max(1, Math.round(img.width * s))
        c.height = Math.max(1, Math.round(img.height * s))
        const ctx = c.getContext('2d')
        ctx.fillStyle = '#fff'
        ctx.fillRect(0, 0, c.width, c.height)
        ctx.drawImage(img, 0, 0, c.width, c.height)
        resolve(c.toDataURL('image/jpeg', 0.85))
      } catch (e) {
        reject(e)
      } finally {
        URL.revokeObjectURL(url)
      }
    }
    img.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('此图片格式无法打开'))
    }
    img.src = url
  })
}
$('read-tab').onclick = () => setPage('read')
$('sketch-tab').onclick = () => setPage('sketch')
const lineHint = $('line-hint')
lineHint.onanimationend = () => { lineHint.hidden = true }
const freeTools = setupFreeTools($('free-dock'), conversation)
function chooseMarkTool(name) {
  if (conversation.drawing()) return
  freeMode = name === 'free'
  if (freeMode) {
    closeEditor()
    freeTools.choose('pen')
  } else {
    freeTools.close()
    conversation.setTool(name)
  }
  lineHint.hidden = name !== 'line' || !showOperationHints()
  if (!lineHint.hidden) {
    for (const animation of lineHint.getAnimations()) animation.currentTime = 0
  }
  for (const tool of $('mark-tools').children)
    tool.setAttribute('aria-pressed', String(tool.dataset.tool === name))
  refreshHistory()
}
for (const button of $('mark-tools').querySelectorAll('button'))
  button.onclick = () => chooseMarkTool(button.dataset.tool)
function unfinishedMark() {
  if (!conversation.hasGesture()) return false
  if (freeMode && conversation.count()) chooseMarkTool('line')
  toast('还有未创建的普通批注，请先创建批注或撤回')
  return true
}
$('create-note').onclick = () => conversation.createNote()
$('dual').onclick=()=>{
  const problem=checkActions()
  if(problem) return toast(problem)
  if(dual) toggleDual(false)
  else enableDual()
}
$('check-hook').onclick=enableDual
$('skip-hook').onclick=()=>{
  $('collab-setup').close()
  if(dual && !frozen()) toggleDual(false)
}
$('mode').onclick = () => {
  if (dual && handoff().ready) return showMainReview(true)
  if (frozen()) return
  if (mode && unfinishedMark()) return
  setMode(!mode)
  if (!mode) closeEditor()
}
$('round-summary').onclick = () => (editingSummaryRound === null ? openSummary() : closeSummary())
$('close-summary').onclick = closeSummary
$('summary-text').oninput = () => {
  if (editingSummaryRound === null) return
  const text = $('summary-text').value
  save(summaryKey(editingSummaryRound), { type: 'summary', text })
  $('round-summary').classList.toggle('has-summary', !!text.trim())
  $('margin-summary').textContent = text.trim() ? '查看本轮总说明' : '＋ 本轮总说明'
}
$('summary-editor').onkeydown = (e) => {
  if (e.key === 'Escape') closeSummary()
}
$('send-main').onclick = () => {
  if (!dual) {
    if (unfinishedMark()) return
    const problem = checkActions()
    if (problem) return toast(problem)
    if (opened) closeEditor()
    return showMainReview()
  }
  const state=handoff()
  if (state.ready) return transfer()
  if (state.done) {
    localStorage.setItem(localKey('dismissedHandoff'),state.job.id)
    setMode(true)
    renderNotes()
    return
  }
  const problem=checkActions()
  if(problem) return toast(problem)
  if(state.active) return
  const {draft,round}=annotationGroups()
  if (draft.some(n=>n.kind==='free')) return showMainReview()
  return transfer({notes:draft,round,summary:summaryText(round).trim()})
}
$('cancel-review').onclick = () => $('review').close()
$('confirm-review').onclick = () => {
  if (!reviewedBatch || reviewedBatch.viewOnly) return
  if (reviewedBatch.paired) return transfer(reviewedBatch)
  const { notes, round, summary } = reviewedBatch
  sendNotes('batch', notes, { round, summary })
}
$('expand').onclick = () => {
  full = !full
  $('editor').classList.toggle('full', full)
  $('expand').textContent = full ? '恢复浮窗' : '展开整页'
  positionEditor()
}
$('fold').onclick = closeEditor
$('undo-annotation').onclick = $('undo-open').onclick = undoAnnotation
$('redo-annotation').onclick = redoAnnotation
$('start-typing').onclick = () => focusDraftComment(opened)
$('comment').oninput = () => updateNote({ text: $('comment').value })
for (const [id, kind] of [
  ['normal-kind', 'normal'],
  ['question-kind', 'question'],
])
  $(id).onclick = () => {
    updateNote({ kind })
    renderEditor(false)
  }
$('toggle-ink').onclick = () => {
  inkShown = !inkShown
  renderEditor(true)
  positionEditor()
}
$('photos').onchange = async (e) => {
  const id = opened,
    n = note(id)
  if (!n) return
  photoImports++
  try {
    const files = [...e.target.files]
    if ((n.photos?.length || 0) + files.length > 8) throw new Error('每条批注最多可引用 8 张图片')
    const added = await Promise.all(files.map(resizeImage))
    patchDraft(id, latest => ({ ...latest, photos: [...(latest.photos || []), ...added] }))
    if (opened === id) renderEditor(false)
  } catch (err) {
    toast(err.message)
  } finally { photoImports-- }
  e.target.value = ''
}
$('editor-done').onclick = () => {
  const n = note(opened)
  if (n?.kind === 'question' && !sealed(n)) {
    const indexed = annotationGroups().questions.find((q) => q.id === n.id)
    sendNotes('question', indexed ? [indexed] : [n])
  } else closeEditor()
}
$('delete-note').onclick = () => {
  const n = note(opened)
  if (n && !sealed(n) && confirm('删除这条批注？')) {
    forgetCreation(n.id)
    save(n.id, null)
    closeEditor()
    renderNotes()
  }
}
$('attach-sketch').onclick = () => {
  if (frozen() || busy) return
  if (conversation.hasGesture()) return toast('请先回到对话，创建批注或撤回未完成的笔迹')
  const drawing = sketchWidget?.value()
  if (!hasDrawing(drawing)) {
    toast('请先画一笔或选择背景图片')
    return
  }
  if (dual && handoff().done) localStorage.setItem(localKey('dismissedHandoff'),handoff().job.id)
  const prior=dual && pending().find(n=>n.sharedSketch)
  const id = prior?.id || uuid()
  save(id, {
    id,
    type: 'note',
    kind: 'normal',
    created: Date.now(),
    text: '',
    photos: [],
    ...(prior ? note(id) : {}),
    ...(dual ? {sharedSketch:true} : {}),
    drawing,
  })
  setPage('read')
  setMode(dual)
  renderNotes()
  if (dual) {
    if (!prior) createdHere.push(id)
    redoStack.length=0
    refreshHistory()
    return toast('草图已'+(prior?'更新':'加入本轮')+' · 第 '+pending().find(n=>n.id===id).index+' 项')
  }
  openEditor(id, null)
}
function renderOutline() {
  const list = $('outline')
  list.replaceChildren()
  const userMessages = messages.filter((m) => m.role === 'user')
  $('outline-all').hidden = userMessages.length <= 3
  const expanded = $('outline-all').getAttribute('aria-expanded') === 'true'
  for (const m of (expanded ? userMessages : userMessages.slice(-3)).reverse()) {
    const btn = document.createElement('button')
    btn.className = 'railitem'
    btn.textContent = (m.text?.split('# My request:').at(-1) || '图片')
      .replace(/^#+\s*/, '')
      .trim()
      .slice(0, 80)
    btn.onclick = () => {
      setPage('read')
      conversation.scrollToMessage(m.id)
      $('directory').close()
    }
    list.append(btn)
  }
  if (!userMessages.length) list.append(empty('等待对话内容'))
}
const directory = $('directory')
$('menu').onclick = () => {
  hideRail()
  $('outline-all').setAttribute('aria-expanded','false')
  $('outline-all').textContent = '全部'
  renderOutline()
  directory.showModal()
  directory.scrollTop = 0
}
$('outline-all').onclick = () => {
  const show = $('outline-all').getAttribute('aria-expanded') !== 'true'
  $('outline-all').setAttribute('aria-expanded',String(show))
  $('outline-all').textContent = show ? '收起' : '全部'
  renderOutline()
}
$('close-directory').onclick = () => directory.close()
directory.onclick = e => {
  if (e.target !== directory) return
  const r=directory.getBoundingClientRect()
  if (e.clientX<r.left || e.clientX>r.right || e.clientY<r.top || e.clientY>r.bottom) directory.close()
}
const compact = matchMedia('(max-width: 709px)')
function syncRail() {
  const classic = document.documentElement.dataset.surface === 'classic'
  const visible = compact.matches
    ? $(classic ? 'side-panel' : 'rail').classList.contains('open')
    : !$('workbench').classList.contains('no-notes')
  $('classic-menu').setAttribute('aria-expanded',String(visible))
  $('notes-toggle').setAttribute('aria-expanded',String(visible))
  $('rail-shade').hidden = !compact.matches || !visible
}
function toggleRail() {
  if (compact.matches) $('rail').classList.toggle('open')
  else {
    const view = page==='read' ? conversation.captureView() : null
    const collapsed = $('workbench').classList.toggle('no-notes')
    conversation.restoreView(view)
    localStorage.setItem('pencil.marginCollapsed',collapsed?'yes':'no')
  }
  syncRail()
}
$('workbench').classList.toggle('no-notes',localStorage.getItem('pencil.marginCollapsed')==='yes')
syncRail()
$('classic-menu').onclick = () => {
  $('side-panel').classList.toggle('open')
  syncRail()
}
$('side-close').onclick = hideRail
$('desk-home').onclick = $('desk-back').onclick = () => setPage('read')
$('notes-toggle').onclick = $('close-rail').onclick = toggleRail
$('rail-shade').onclick = hideRail
$('margin-summary').onclick = () => {
  hideRail()
  $('round-summary').click()
}
document.addEventListener('keydown', e => {
  if (e.key==='Escape' && !$('rail-shade').hidden) hideRail()
})
let scrollTimer
function keepView() {
  if (!initial && page === 'read' && messages.length) {
    const v = conversation.captureView()
    if (v) localStorage.setItem(localKey('view'), JSON.stringify(v))
  }
}
$('reader').addEventListener(
  'scroll',
  () => {
    if (unseen) refreshJump()
    clearTimeout(scrollTimer)
    scrollTimer = setTimeout(keepView, 170)
  },
  { passive: true },
)
window.addEventListener('pagehide', () => {
  pauseUpdates()
  keepView()
  flushDrawingDrafts(true)
})
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    pauseUpdates()
    keepView()
    flushDrawingDrafts(true)
  } else connectUpdates()
})
window.addEventListener('online', connectUpdates)
window.addEventListener('pageshow', e => { if (e.persisted) connectUpdates() })
window.addEventListener('resize', positionEditor)
$('editor').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    e.stopPropagation()
    closeEditor()
  }
})
setupScan(async code => {
  // Redeem at this origin only. Keep local drafts, selected thread and unsent ink.
  await request('pair', {code}, null)
  if (initial) await start()
  else connectUpdates()
  toast('配对成功')
})
const preferences = settings({request, refresh:refreshSend, collaboration:()=>dual || frozen(), frozen})
setupLayouts({
  compact,
  capture: () => page === 'read' ? conversation.captureView() : null,
  restore(view) {
    conversation.restoreView(view)
    margin.schedule()
  },
  outline: renderOutline,
  refresh() { syncRail(); refreshSend() },
  closeOverlays() {
    flushDrawingDrafts()
    hideRail()
    directory.close()
    freeTools.close()
  }
})
start()
