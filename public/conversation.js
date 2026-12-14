import { thickness } from './free-paint.js'
import { renderRegion } from './free-crop.js'
import { recordStroke, projectStrokes, inspectInk, erased } from './free-layer.js'
import { pinLayout, combinePictures } from './mark-group.js'
import { indexBlocks, locateSource } from './source-map.js'
import { marked } from './vendor/conversation/marked.esm.js'
import DOMPurify from './vendor/conversation/purify.es.js'

const LINE_SNAP_SLOPE = Math.tan(12 * Math.PI / 180)
const NS = 'http://www.w3.org/2000/svg'
const INK = '#ad5b38'
const QUESTION_INK = '#2463b5'
const tags =
  'p br a strong b em i del s code pre blockquote ul ol li h1 h2 h3 h4 h5 h6 hr table thead tbody tr th td img'.split(
    ' '
  )
const snip = (value, min, max) => Math.max(min, Math.min(max, value))
const length = (a, b) => Math.hypot(a.x - b.x, a.y - b.y)
const svg = (tag, attrs = {}) => {
  const el = document.createElementNS(NS, tag)
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value)
  return el
}
function make(tag, cls) {
  const el = document.createElement(tag)
  el.className = cls
  return el
}
function allowedUrl(value, image = false) {
  if (!value) return false
  if (image && /^data:image\/(png|jpeg|gif|webp|avif);base64,/i.test(value)) return true
  try {
    const url = new URL(value, location.href)
    return (
      ['http:', 'https:'].includes(url.protocol) ||
      (!image && url.protocol === 'mailto:') ||
      (image && url.protocol === 'blob:' && url.origin === location.origin)
    )
  } catch {
    return false
  }
}
function renderBody(el, message) {
  const renderer = new marked.Renderer()
  renderer.html = ({ text }) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const source = String(message.text || '')
  const options = { ...marked.defaults, renderer, breaks: true, gfm: true }
  const tokens = marked.lexer(source,options)
  const html = marked.parser(tokens,options)
  const fragment = DOMPurify.sanitize(html, {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_TAGS: tags,
    ALLOWED_ATTR: ['href', 'src', 'alt', 'title', 'start'],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false
  })
  for (const a of fragment.querySelectorAll('a')) {
    if (allowedUrl(a.getAttribute('href'))) {
      a.target = '_blank'
      a.rel = 'noopener noreferrer'
    } else a.removeAttribute('href')
  }
  for (const img of fragment.querySelectorAll('img')) {
    if (!allowedUrl(img.getAttribute('src'), true)) img.remove()
  }
  for (const table of fragment.querySelectorAll('table')) {
    const scroll = make('div', 'pd-table')
    table.replaceWith(scroll)
    scroll.append(table)
  }
  for (const url of message.images || []) {
    if (!allowedUrl(url, true)) continue
    const img = document.createElement('img')
    img.alt = '消息附图'
    img.src = url
    fragment.append(img)
  }
  for (const label of message.imagesUnavailable || []) {
    const placeholder = make('p', 'pd-missing-image')
    placeholder.textContent = label ? '图片暂缺 · ' + label : '图片暂缺'
    fragment.append(placeholder)
  }
  numberLists(fragment)
  el.replaceChildren(fragment)
  indexBlocks(el, source, tokens)
}
// Browser list markers are not text nodes. Use a measurable, empty span
// with generated content so offsets in existing annotations stay unchanged.
function numberLists(fragment) {
  for (const list of fragment.querySelectorAll('ol, ul')) {
    let number = list.tagName === 'OL' ? list.start : null
    for (const li of list.children) {
      if (li.tagName !== 'LI') continue
      const marker = make('span', 'pd-marker')
      marker.dataset.label = number === null ? '•' : number++ + '.'
      marker.setAttribute('aria-hidden', 'true')
      li.prepend(marker)
    }
  }
}
const headings = 'h1,h2,h3,h4,h5,h6'
const prefixNumber = /^(?:[①-⑳]|[（(][0-9一二三四五六七八九十]+[）)]|(?:\d{1,4}|[一二三四五六七八九十百]+)[、.．)）](?!\d))/
const compact = text => text.replace(/\s+/g, ' ').trim()
function previousHeading(body, block) {
  let heading = ''
  for (const h of body.querySelectorAll(headings)) {
    if (h === block || !(h.compareDocumentPosition(block) & Node.DOCUMENT_POSITION_FOLLOWING)) break
    heading = compact(h.textContent)
  }
  return heading.slice(0, 64)
}
function structure(body, hit, loop, box, open) {
  // Only promote a marker when the stroke targets the gutter. A long
  // selection crossing it, or a word inside the item, stays literal.
  if (!open && box.width < 85) {
    const markers = [...body.querySelectorAll('.pd-marker')]
    const matches = markers.filter(m => selected(m.getBoundingClientRect(), loop))
    if (matches.length === 1) {
      const marker = matches[0], li = marker.parentElement, rect = marker.getBoundingClientRect()
      const sample = compact(li.innerText.split('\n').find(s => s.trim()) || '').slice(0, 88)
      if (sample && (box.left+box.right)/2 <= rect.right + 2) {
        return { marker: markers.indexOf(marker), rect, locator: {
          kind: 'item', label: marker.dataset.label, heading: previousHeading(body,li), sample
        }}
      }
    }
  }
  if (!hit.quote || !hit.firstNode) return
  const block = hit.firstNode.parentElement.closest(headings+',li,p,td,th,pre,blockquote')
  if (!block || !block.contains(hit.lastNode)) return
  const heading = previousHeading(body, block)
  const quote = compact(hit.quote)
  const title = compact(block.textContent)
  const label = title.match(prefixNumber)?.[0] || ''
  // A single Markdown paragraph may have several numbered lines, with
  // the number, bold text and links in separate nodes. Split at actual
  // line breaks, never at a soft wrap caused by the iPad's screen width.
  const range = document.createRange()
  function lines() {
    const fragment = range.cloneContents()
    for (const br of fragment.querySelectorAll('br')) br.replaceWith('\n')
    return fragment.textContent.split('\n')
  }
  range.selectNodeContents(block)
  range.setEnd(hit.firstNode,hit.firstOffset)
  const before = lines().at(-1)
  if (block.matches(headings) && (quote === title || (label && !before.trim() && label.startsWith(quote)))) {
    return { locator: { kind: 'section', heading: '', label: '', sample: title.slice(0,88) } }
  }
  range.selectNodeContents(block)
  range.setStart(hit.firstNode,hit.firstOffset)
  const after = lines()[0]
  if (!block.matches('pre,'+headings) && !hit.firstNode.parentElement.closest('code') && !before.trim()) {
    const number = after.match(prefixNumber)?.[0]
    if (number && number.startsWith(quote)) {
      const sample = compact(after.slice(number.length))
      if (sample) return { locator: { kind: 'item', label: number, heading, sample: sample.slice(0,88) } }
    }
  }
  const sample = compact(before.slice(-22) + after.slice(0, 56))
  return { locator: { kind: 'text', heading, label: '', sample: sample || quote.slice(0, 88) } }
}

function bounds(points) {
  let left = Infinity,
    right = -Infinity,
    top = Infinity,
    bottom = -Infinity
  for (const p of points) {
    left = Math.min(left, p.x)
    right = Math.max(right, p.x)
    top = Math.min(top, p.y)
    bottom = Math.max(bottom, p.y)
  }
  return { left, right, top, bottom, width: right - left, height: bottom - top }
}
function union(rects) {
  return bounds(
    rects.flatMap((r) => [
      { x: r.left, y: r.top },
      { x: r.right, y: r.bottom }
    ])
  )
}
function areaOverlap(a, b) {
  return (
    Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) *
    Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top))
  )
}
function inside(x, y, polygon) {
  let hit = false
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i],
      b = polygon[j]
    if (a.y > y !== b.y > y && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) hit = !hit
  }
  return hit
}
function selected(rect, polygon) {
  if (rect.width < 0.1 || rect.height < 0.1) return false
  const x = (rect.left + rect.right) / 2,
    y = (rect.top + rect.bottom) / 2
  return (
    inside(x, y, polygon) ||
    (inside(x - rect.width * 0.23, y, polygon) && inside(x + rect.width * 0.23, y, polygon))
  )
}
function textNodes(el) {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  const nodes = []
  let pos = 0
  while (walker.nextNode()) {
    const node = walker.currentNode
    nodes.push({ node, start: pos, end: pos + node.length })
    pos += node.length
  }
  return nodes
}
function padBounds(box, pad) {
  return bounds([
    { x: box.left - pad, y: box.top - pad },
    { x: box.right + pad, y: box.bottom + pad }
  ])
}

function hitOpenMark(rect, points) {
  if (!rect.width || !rect.height) return false
  const mid = (rect.left + rect.right) / 2
  const top = rect.top + rect.height * 0.18,
    bottom = rect.bottom + Math.min(8, rect.height * 0.45)
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1],
      b = points[i]
    if (Math.abs(a.x - b.x) < 1) {
      if (
        Math.abs(mid - a.x) < rect.width * 0.45 &&
        Math.min(a.y, b.y) <= bottom &&
        Math.max(a.y, b.y) >= top
      )
        return true
      continue
    }
    if (mid < Math.min(a.x, b.x) || mid > Math.max(a.x, b.x)) continue
    const y = a.y + ((b.y - a.y) * (mid - a.x)) / (b.x - a.x)
    if (y >= top && y <= bottom) return true
  }
  return false
}
// A single, mostly horizontal stroke selects a continuous interval on one
// visual row. The pen can drift below the text between the two endpoints.
function underlineRange(glyphs, points, forced) {
  let left = points[0], right = points.at(-1)
  if (left.x > right.x) [left, right] = [right, left]
  const box = bounds(points)
  const width = right.x - left.x
  if (!glyphs.length || width < (forced ? 6 : Math.max(3 * box.height, 0.8 * box.width))) return
  let travel = 0
  for (let i = 1; i < points.length; i++) travel += length(points[i-1],points[i])
  if (!forced && travel > 1.25 * width) return

  function endpoint(p, start) {
    let best = -1, distance = Infinity
    for (const [i,{rect}] of glyphs.entries()) {
      // A tiny overshoot at a boundary shouldn't pick up an adjacent letter.
      const inset = Math.min(1.5, rect.width * 0.15)
      if (start ? rect.right <= p.x + inset : rect.left >= p.x - inset) continue
      const gap = Math.max(rect.left - p.x, p.x - rect.right, 0)
      const dy = Math.abs(rect.bottom - p.y)
      // A natural pen lift often lands in the margin after the last glyph.
      if (gap > Math.min(64,rect.height*3) || dy > rect.height * (forced ? 0.8 : 0.55)) continue
      if (gap + dy < distance) {
        best = i
        distance = gap + dy
      }
    }
    return best
  }
  const start = endpoint(left, true), end = endpoint(right, false)
  if (start < 0 || end < start) return
  const first = glyphs[start], last = glyphs[end]
  const block = first.node.parentElement.closest(headings+',li,p,td,th,pre,blockquote')
  if (!block || !block.contains(last.node) || box.height > first.rect.height) return
  const interval = glyphs.slice(start, end + 1)
  if (rowBoxes(interval.map(g => g.rect)).length !== 1) return
  return interval
}

function hitText(body, points, box, open, forced=false) {
  const glyphs = []
  const r = document.createRange()
  for (const { node, start: base } of textNodes(body)) {
    r.selectNodeContents(node)
    if (!areaOverlap(r.getBoundingClientRect(), box)) continue
    // Split long text ranges spatially before measuring individual glyphs.
    function visit(a, b) {
      if (a === b) return
      r.setStart(node, a)
      r.setEnd(node, b)
      if (b - a > 1) {
        if (!areaOverlap(r.getBoundingClientRect(), box)) return
        let mid = (a + b) >> 1
        if (/[\uDC00-\uDFFF]/.test(node.data[mid])) mid++
        if (mid < b) {
          visit(a, mid)
          visit(mid, b)
          return
        }
      }
      // At a soft wrap WebKit may include a zero-width caret on the
      // preceding row. Its union with the glyph spans the entire paragraph.
      const rect = Array.from(r.getClientRects()).find(r => r.width && r.height)
      if (!rect || !areaOverlap(rect, box)) return
      if (open || selected(rect, points)) glyphs.push({ node, base, a, b, rect })
    }
    visit(0, node.length)
  }
  const underline = open && underlineRange(glyphs, points, forced)
  const spans = [], parts = [], rects = [], lines = []
  for (const {node,base,a,b,rect} of underline || glyphs) {
    if (open && !underline && !hitOpenMark(rect, points)) continue
    const text = node.data.slice(a,b)
    const prior = parts.at(-1)
    if (prior?.node === node && prior.span.end === base+a) {
      prior.span.end = base+b
      prior.span.text += text
    } else {
      const span = {start:base+a, end:base+b, text}
      spans.push(span)
      parts.push({node,span,base})
    }
    rects.push(rect)
    const last = lines.at(-1)
    if (!last || Math.abs(last.y - rect.bottom) > Math.max(3, rect.height * 0.32))
      lines.push({ y:rect.bottom, text })
    else last.text += text
  }
  const first = parts[0]
  return {
    spans,
    rects,
    firstNode: first?.node,
    firstOffset: first && first.span.start - first.base,
    lastNode: parts.at(-1)?.node,
    parts,
    underline: !!underline,
    quote: lines
      .map((l) => l.text.trim())
      .filter(Boolean)
      .join('\n')
  }
}
// Braces and margin strokes refer to visual lines, including wrapped
// paragraphs. Reject strokes through the middle of prose in automatic mode.
function verticalHit(body, box, forced) {
  const r = body.getBoundingClientRect()
  const x = (box.left+box.right)/2
  // A brace often stops just inside the first or last line. Admit those
  // glyph centres without extending into an adjacent full line.
  const pad = Math.min(10, (parseFloat(getComputedStyle(body).lineHeight) || 28) * 0.33)
  const bounds = {left:r.left-1,right:r.right+1,top:box.top-pad,bottom:box.bottom+pad}
  const hit = hitText(body, [
    {x:bounds.left,y:bounds.top},{x:bounds.right,y:bounds.top},
    {x:bounds.right,y:bounds.bottom},{x:bounds.left,y:bounds.bottom}
  ],bounds,false)
  if (!hit.quote) return
  const rows = rowBoxes(hit.rects)
  const left = rows.every(row=>x <= row.left+7)
  const right = rows.every(row=>x >= row.right-7)
  if (!forced && !left && !right) return
  return {hit,side:left || (!right && x<r.left+r.width/2) ? 'left' : 'right'}
}

function findTextShift(full, anchor, spans) {
  const first = spans[0],
    last = spans.at(-1)
  if (!first?.text || !anchor.affix) return 0
  const { before, after } = anchor.affix
  if (
    full.slice(first.start, first.end) === first.text &&
    full.slice(Math.max(0, first.start - before.length), first.start) === before &&
    full.slice(last.end, last.end + after.length) === after
  )
    return 0
  let best = 0,
    score = -1,
    distance = Infinity
  for (let at = full.indexOf(first.text); at >= 0; at = full.indexOf(first.text, at + first.text.length)) {
    const shift = at - first.start
    if (!spans.every((s) => full.slice(s.start + shift, s.end + shift) === s.text)) continue
    let pre = 0,
      post = 0
    while (pre < before.length && full[at - pre - 1] === before[before.length - pre - 1]) pre++
    while (post < after.length && full[last.end + shift + post] === after[post]) post++
    if (pre + post > score || (pre + post === score && Math.abs(shift) < distance)) {
      score = pre + post
      best = shift
      distance = Math.abs(shift)
    }
  }
  return best
}
function spanRects(body, anchor) {
  const positions = textNodes(body)
  const full = body.textContent
  let spans = anchor.spans || []
  if (!spans.length && anchor.quote) {
    const at = full.indexOf(anchor.quote)
    if (at >= 0) spans = [{ start: at, end: at + anchor.quote.length, text: anchor.quote }]
  }
  const rects = []
  const shift = findTextShift(full, anchor, spans)
  for (const original of spans) {
    const s = { start: original.start + shift, end: original.end + shift, text: original.text }
    if (full.slice(s.start, s.end) !== s.text) continue
    const range = document.createRange()
    const a = positions.find((n) => n.end > s.start),
      b = positions.find((n) => n.end >= s.end)
    if (!a || !b) continue
    range.setStart(a.node, s.start - a.start)
    range.setEnd(b.node, s.end - b.start)
    for (const rect of range.getClientRects()) if (rect.width && rect.height) rects.push(rect)
  }
  return rects
}
function rowBoxes(rects) {
  const rows = []
  for (const r of rects) {
    const center = (r.top + r.bottom) / 2
    const same = rows.find(
      (row) => Math.abs(center - (row.top + row.bottom) / 2) < Math.min(row.height, r.height) * 0.42
    )
    if (same) Object.assign(same, union([same, r]))
    else rows.push(union([r]))
  }
  return rows
}
function localPoints(points, rect) {
  return points.map((p) => [
    (p.x - rect.left) / Math.max(1, rect.width),
    (p.y - rect.top) / Math.max(1, rect.height)
  ])
}
function screenPoints(points, rect) {
  return points.map(([x, y]) => ({ x: rect.left + x * rect.width, y: rect.top + y * rect.height }))
}
function path(points, origin, close = false) {
  const coords = points.map((p) => (p.x - origin.left).toFixed(2) + ' ' + (p.y - origin.top).toFixed(2))
  return coords.length ? 'M' + coords.join(' L') + (close ? ' Z' : '') : ''
}
function ellipse(rect) {
  return Array.from({ length: 41 }, (_, i) => {
    const a = (Math.PI * 2 * i) / 40
    return {
      x: (rect.left + rect.right) / 2 + Math.cos(a) * (rect.width / 2 + 5),
      y: (rect.top + rect.bottom) / 2 + Math.sin(a) * (rect.height / 2 + 3)
    }
  })
}
function hitImage(body, points, box) {
  const imgs = [...body.querySelectorAll('img')]
  let best = null,
    bestArea = 0
  for (const [index, img] of imgs.entries()) {
    const r = img.getBoundingClientRect()
    const overlap = areaOverlap(box, r)
    if (overlap <= bestArea) continue
    const intersects =
      points.some((p) => p.x >= r.left && p.x <= r.right && p.y >= r.top && p.y <= r.bottom) ||
      inside((r.left + r.right) / 2, (r.top + r.bottom) / 2, points) ||
      [
        [r.left, r.top],
        [r.right, r.top],
        [r.left, r.bottom],
        [r.right, r.bottom]
      ].some(([x, y]) => inside(x, y, points))
    if (intersects) {
      best = { index, rect: r, img }
      bestArea = overlap
    }
  }
  return best
}
function getGeometry(body, anchor) {
  const base = body.getBoundingClientRect(),
    rects = anchor.reference === 'marker' ? [] : spanRects(body, anchor)
  const rows = rowBoxes(rects)
  let reference = rects.length ? union(rects) : base
  if (anchor.reference === 'image') {
    const img = body.querySelectorAll('img')[anchor.imageIndex]
    if (img) reference = img.getBoundingClientRect()
  } else if (anchor.reference === 'marker') {
    const marker = body.querySelectorAll('.pd-marker')[anchor.marker]
    if (marker) reference = marker.getBoundingClientRect()
  } else if (anchor.reference === 'body') reference = base
  const ink = anchor.reference === 'text' && !rects.length ? anchor.fallbackInk : anchor.ink
  const raw = ink?.length ? screenPoints(ink, reference) : ellipse(reference)
  const reflow =
    anchor.reference === 'text' &&
    rows.length &&
    (rows.length !== anchor.rows ||
      (rows.length > 1 && Math.abs(reference.width - (anchor.sourceWidth || reference.width)) > 12))
  const shapes = anchor.side && rects.length
    ? [ink.map(([x,y]) => ({
        x:(anchor.side==='left' ? reference.left+x*anchor.sourceWidth :
          reference.right+(x-1)*anchor.sourceWidth),
        y:reference.top+y*reference.height
      }))]
    : reflow
    ? rows.map((row) =>
        anchor.strokeKind === 'underline'
          ? [
              { x: row.left, y: row.bottom + 1 },
              { x: row.right, y: row.bottom + 1 }
            ]
          : anchor.strokeKind === 'mark'
            ? screenPoints(ink, row)
            : ellipse(row)
      )
    : [raw]
  for (const stroke of anchor.extraInk || []) {
    if (reflow) for (const row of rows) shapes.push(screenPoints(stroke, row))
    else shapes.push(screenPoints(stroke, reference))
  }
  const box = bounds(shapes.flat())
  const end = anchor.leader?.at(-1) || [24, 0]
  const anchorPoint = { x: box.right, y: (box.top + box.bottom) / 2 }
  const leader = (anchor.leader || [[0, 0], end]).map(([dx, dy]) => ({
    x: anchorPoint.x + dx,
    y: anchorPoint.y + dy
  }))
  return { shapes, box, reference, leader, endpoint: leader.at(-1) }
}
function leaderPoints(trajectory, box) {
  const base = { x: box.right, y: (box.top + box.bottom) / 2 }
  return trajectory.map((p) => [p.x - base.x, p.y - base.y])
}
function readableQuote(anchor, image) {
  if (anchor.quote) return anchor.quote
  return image?.img.alt || (image ? '图片选区' : '手绘选区')
}
function shrinkPoints(points, max = 220) {
  if (points.length <= max) return points
  return Array.from({ length: max }, (_, i) => points[Math.round((i * (points.length - 1)) / (max - 1))])
}
// Recognize a single continuous loop with an outgoing tail, or a separate loop.
function splitGesture(points) {
  const first = points[0]
  let area = 0,
    travel = 0,
    nearest = null,
    entered = false
  const all = bounds(points)
  const tolerance = snip(Math.min(all.width, all.height) * 0.38, 6, 17)
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1],
      b = points[i]
    travel += length(a, b)
    area += (a.x - first.x) * (b.y - first.y) - (a.y - first.y) * (b.x - first.x)
    const dist = length(first, b)
    if (travel < 26 || Math.abs(area) < 70) continue
    if (dist <= tolerance) {
      entered = true
      if (!nearest || dist < nearest.dist) nearest = { i, dist }
    } else if (entered && dist > tolerance * 1.5) break
  }
  if (nearest && nearest.i < points.length - 2 && length(points.at(-1), points[nearest.i]) >= 20) {
    return { loop: points.slice(0, nearest.i + 1), tail: points.slice(nearest.i) }
  }
  return { loop: points, tail: null }
}
function paintInk(ctx, shapes, leader, color = INK) {
  ctx.strokeStyle = color
  ctx.lineWidth = 1.7
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  for (const points of [...shapes, ...(leader ? [leader] : [])]) {
    ctx.beginPath()
    points.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)))
    ctx.stroke()
  }
}
async function snapshot(body, shapes, box, image, existing) {
  const base = body.getBoundingClientRect()
  const left = Math.floor(box.left) - 12,
    top = Math.floor(box.top) - 12
  const right = Math.ceil(box.right) + 12,
    bottom = Math.ceil(box.bottom) + 12
  const width = right - left,
    height = bottom - top
  if (width < 1 || height < 1) return null
  const scale = Math.min(2, 900 / Math.max(width, height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.ceil(width * scale)
  canvas.height = Math.ceil(height * scale)
  const ctx = canvas.getContext('2d')
  ctx.scale(scale, scale)
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, width, height)
  // An opaque cross-origin picture cannot be copied into a readable canvas.
  // First try a CORS-enabled copy. If the host declines, preserve the URL in
  // the anchor and report the missing capture rather than returning white pixels.
  let source = image?.img
  if (source) {
    if (!source.complete || !source.naturalWidth) return null
    const url = new URL(source.currentSrc || source.src, location.href)
    if (/^https?:$/.test(url.protocol) && url.origin !== location.origin) {
      const readable = new Image()
      readable.crossOrigin = 'anonymous'
      readable.src = url.href
      try {
        await readable.decode()
        source = readable
      } catch {
        return null
      }
    }
  }
  const fullyInside =
    image &&
    left >= image.rect.left &&
    top >= image.rect.top &&
    right <= image.rect.right &&
    bottom <= image.rect.bottom
  if (!fullyInside) {
    const { default: html2canvas } = await import('./vendor/conversation/html2canvas.esm.js')
    const rendered = await html2canvas(body, {
      x: left - base.left,
      y: top - base.top,
      width: Math.ceil(width),
      height: Math.ceil(height),
      scale,
      backgroundColor: '#ffffff',
      useCORS: true,
      logging: false,
      imageTimeout: 3500,
      removeContainer: true
    })
    ctx.drawImage(rendered, 0, 0, width, height)
  }
  ctx.translate(-left, -top)
  if (source) {
    const r = image.rect
    ctx.drawImage(source, r.left, r.top, r.width, r.height)
  }
  for (const g of existing)
    if (areaOverlap(padBounds(g.box, 2), padBounds(box, 1))) paintInk(ctx, g.shapes, g.leader, g.color)
  paintInk(ctx, shapes)
  return canvas.toDataURL('image/png')
}

// A one-point stroke (e.g. a dot in handwriting) needs a visible round cap.
function visiblePath(points) {
  if (points.length!==1) return points
  const p=points[0]
  return [p,{x:p.x+.05,y:p.y}]
}

export function createConversation(
  container,
  { onCreate = () => {}, onOpen = () => {}, onStatus = () => {}, onPins = () => {},
    onGestureChange = () => {}, onMark = () => {}, onFree = () => {} } = {}
) {
  const thread = make('div', 'pd-thread'),
    messagesEl = make('div', 'pd-messages')
  const ink = svg('svg', { class: 'pd-ink', 'aria-hidden': 'true' })
  const savedInk = svg('g'),
    freeInk = svg('g'),
    queuedInk = svg('g'),
    liveInk = svg('g')
  ink.append(savedInk, freeInk, queuedInk, liveInk)
  const buttons = make('div', 'pd-note-pins')
  const hint = make('div', 'pd-gesture-hint')
  hint.setAttribute('role', 'status')
  thread.append(messagesEl, ink, buttons)
  container.classList.add('pd-conversation')
  container.replaceChildren(thread, hint)
  const controller = new AbortController(),
    signal = controller.signal
  const items = new Map()
  const measure = document.createElement('canvas').getContext('2d')
  measure.font = '650 12px system-ui'
  let notes = [],
    mode = false,
    active = null,
    pending = null,
    frame = 0,
    disposed = false
  let savedDirty = true,
    finger = null,
    fingerPlacement = null,
    momentum = 0
  let pencilContact = null
  let hasGesture = false
  let tool = null, highlighted = null
  let freeStrokes = [], freeDirty = true, drawnCount = 0
  let freeStyle = {color:INK, width:2, eraserWidth:20, eraseMode:'whole'}
  let maskId = 0
  const isFree = value => value === 'free' || value === 'eraser'
  const marks = []
  let previousCount = 0, marksDirty = true
  const placementHint = '从笔迹画出箭头，或用手指轻点落点直接键入'
  const eventPoint = (e) => ({ x: e.clientX, y: e.clientY })
  function status(msg) {
    hint.textContent = msg
    hint.hidden = !msg
    onStatus(msg)
  }
  status('')
  function currentGeometry(note) {
    const anchor = note.anchor,
      item = items.get(anchor?.messageId)
    if (!item) return null
    return { ...getGeometry(item.body, anchor), color: note.kind === 'question' ? QUESTION_INK : INK }
  }
  function draw() {
    frame = 0
    buttons.inert = !!pending || !!marks.length || (mode && isFree(tool))
    const origin = thread.getBoundingClientRect()
    const svgPath = (points, attrs = {}) => svg('path', { d: path(points, origin), ...attrs })
    if (savedDirty) {
      savedDirty = false
      const rendered = document.createDocumentFragment(),
        pins = document.createDocumentFragment()
      const positions = new Map()
      const place = pinLayout(origin,items)
      for (const note of notes) {
        const g = currentGeometry(note)
        if (!g) continue
        const question = note.kind === 'question'
        const group = svg('g', { 'data-note-id': note.id })
        if (question) group.setAttribute('stroke', g.color)
        rendered.append(group)
        if (highlighted===note.id) group.classList.add('pd-highlight')
        const parts=[note.anchor,...(note.anchor.more || [])]
        const geometries=parts.map((anchor,i)=>i ? currentGeometry({...note,anchor}) : g)
        for (const part of geometries) if (part)
          for (const shape of part.shapes) group.append(svgPath(shape, { 'data-note-ink': note.id }))
        const pin = make('button', 'pd-note-pin')
        pin.type = 'button'
        pin.classList.toggle('pd-question', question)
        const index = note.index ?? notes.indexOf(note) + 1
        pin.textContent = String(note.pinLabel || (question ? '问 ' + index : index))
        pin.setAttribute('aria-label', '打开批注 ' + pin.textContent)
        const auto=note.anchor.autoLeader
        const halfWidth = Math.max(auto?16:12, Math.ceil(measure.measureText(pin.textContent).width / 2) + 6)
        if (auto) {
          pin.classList.add('pd-main-pin')
          Object.assign(g,place(g,note.anchor.messageId,halfWidth,16))
          if (parts.length>1) geometries.forEach((part,i)=>{
            if (!part) return
            const mini=make('button','pd-note-pin pd-mini-pin')
            mini.type='button'
            mini.classList.toggle('pd-question',question)
            mini.textContent=pin.textContent
            mini.setAttribute('aria-label',pin.textContent+' · 第 '+(i+1)+' 笔')
            const {endpoint}=place(part,parts[i].messageId,Math.max(9,halfWidth-6),10,true)
            mini.style.left=(endpoint.x-origin.left)+'px'
            mini.style.top=(endpoint.y-origin.top)+'px'
            mini.addEventListener('click',()=>onOpen(note.id,mini.getBoundingClientRect()))
            pins.append(mini)
          })
        }
        const x = snip(g.endpoint.x - origin.left, halfWidth, Math.max(halfWidth, origin.width - halfWidth))
        const y = snip(g.endpoint.y - origin.top, 12, Math.max(12, origin.height - 12))
        const tip = { x: x + origin.left, y: y + origin.top }
        const leader = [...g.leader.slice(0, -1), tip]
        group.append(svgPath(leader, { class: 'pd-leader' }))
        const prev = leader
          .slice()
          .reverse()
          .find((p) => length(p, tip) > 16)
        if (prev) {
          const d = length(prev, tip),
            dx = (tip.x - prev.x) / d,
            dy = (tip.y - prev.y) / d
          const edge = Math.min(halfWidth / Math.abs(dx), (auto?16:12) / Math.abs(dy)) + 2
          const arrow = { x: tip.x - edge * dx, y: tip.y - edge * dy }
          group.append(
            svgPath(
              [
                { x: arrow.x - 5 * dx + 3 * dy, y: arrow.y - 5 * dy - 3 * dx },
                arrow,
                { x: arrow.x - 5 * dx - 3 * dy, y: arrow.y - 5 * dy + 3 * dx }
              ],
              { class: 'pd-leader' }
            )
          )
        }
        positions.set(note.id, y)
        pin.style.left = x + 'px'
        pin.style.top = y + 'px'
        pin.addEventListener('click', () => onOpen(note.id, pin.getBoundingClientRect()))
        pins.append(pin)
      }
      savedInk.replaceChildren(rendered)
      buttons.replaceChildren(pins)
      onPins(positions)
    }
    if (freeDirty) {
      freeDirty = false
      const layer = document.createDocumentFragment()
      // While handwriting, append only the latest strokes. Reproject the
      // entire layer only after a geometry change, undo or erasure.
      for (const line of projectStrokes(items, freeStrokes.slice(drawnCount))) {
        if (!line) continue
        const {points,stroke}=line
        const attrs={class:'pd-free-stroke',stroke:stroke.color,'stroke-width':thickness(stroke)}
        if (stroke.cuts?.length) {
          const id='free-cut-'+(++maskId)
          const mask=svg('mask',{id,maskUnits:'userSpaceOnUse',x:0,y:0,width:'100%',height:'100%'})
          mask.append(svg('rect',{width:'100%',height:'100%',fill:'white',stroke:'none'}))
          for (const cut of stroke.cuts) {
            const path=cut.points.map(p=>({x:p.x+points[0].x,y:p.y+points[0].y}))
            mask.append(svgPath(visiblePath(path),{stroke:'black','stroke-width':cut.size,fill:'none'}))
          }
          layer.append(mask)
          attrs.mask='url(#'+id+')'
        }
        layer.append(svgPath(visiblePath(points),attrs))
      }
      if (!drawnCount) freeInk.replaceChildren(layer)
      else freeInk.append(layer)
      drawnCount=freeStrokes.length
    }
    function previewSelection(selection, layer) {
      const item = items.get(selection.anchor.messageId)
      if (item)
        for (const shape of getGeometry(item.body, selection.anchor).shapes)
          layer.append(svgPath(shape, { class: 'pd-preview' }))
    }
    // Pending strokes stay in thread coordinates while the Pencil moves.
    if (marksDirty) {
      marksDirty = false
      const queued = document.createDocumentFragment()
      for (const selection of marks) previewSelection(selection, queued)
      queuedInk.replaceChildren(queued)
    }
    const preview = document.createDocumentFragment()
    if (pending) previewSelection(pending, preview)
    if (active?.points?.length) {
      const attrs = active.tool === 'eraser' ? {stroke:'#80998d','stroke-width':active.style.eraserWidth,opacity:.4} :
        active.tool === 'free' ? {stroke:active.style.color,'stroke-width':active.style.width} : {class:'pd-preview'}
      preview.append(svgPath(visiblePath(active.points), attrs))
    }
    liveInk.replaceChildren(preview)
  }
  function schedule() {
    const drawing = !!(active || pending)
    if (drawing !== hasGesture || previousCount !== marks.length) {
      if (previousCount !== marks.length) marksDirty = true
      previousCount = marks.length
      hasGesture = drawing
      onGestureChange()
    }
    if (!frame && !disposed) frame = requestAnimationFrame(draw)
  }
  function invalidate() {
    drawnCount = 0
    freeDirty = true
    marksDirty = true
    savedDirty = true
    schedule()
  }
  function cancel(clear = true) {
    if (clear) marks.length = 0
    const pointer = active?.id
    active = null
    if (pointer != null && thread.hasPointerCapture?.(pointer)) thread.releasePointerCapture(pointer)
    pending = null
    finger = null
    fingerPlacement = null
    pencilContact = null
    status('')
    schedule()
  }
  // Keep the original text/image anchor and pending capture. Re-project
  // against the current message when redoing after scrolling or reflow.
  function undoGesture() {
    const selection = active ? (active.points.length > 1 ? select(active.points, active.tool) : null) : pending || marks.pop()
    cancel(false)
    if (!selection) return null
    const { anchor, picture } = selection
    return { anchor, picture }
  }
  function redoGesture(selection) {
    const item = items.get(selection.anchor.messageId)
    if (!item || !mode || active || pending) return false
    if (tool) {
      marks.push(selection)
      schedule()
      return true
    }
    const body = item.body
    const existing = notes.filter(n => n.anchor?.messageId === selection.anchor.messageId)
      .map(currentGeometry).filter(Boolean)
    pending = { ...selection, body, existing, image: null }
    if (selection.anchor.reference === 'image') {
      const img = body.querySelectorAll('img')[selection.anchor.imageIndex]
      if (img) pending.image = { img, rect: img.getBoundingClientRect() }
    }
    status(placementHint)
    schedule()
    return true
  }
  function captureView() {
    const view = container.getBoundingClientRect()
    for (const [id, item] of items) {
      const r = item.article.getBoundingClientRect()
      if (r.bottom > view.top + 2)
        return { messageId: id, offset: r.top - view.top, scrollTop: container.scrollTop }
    }
    return { scrollTop: container.scrollTop }
  }
  function restoreView(view) {
    if (!view) return
    const item = items.get(view.messageId)
    if (item && Number.isFinite(view.offset)) {
      container.scrollTop +=
        item.article.getBoundingClientRect().top - container.getBoundingClientRect().top - view.offset
    } else if (Number.isFinite(view.scrollTop)) container.scrollTop = view.scrollTop
    schedule()
  }
  function setMessages(messages = []) {
    const view = captureView(),
      ids = new Set(messages.map((m) => m.id))
    if (pending && !ids.has(pending.anchor.messageId)) cancel()
    for (const [id, item] of items)
      if (!ids.has(id)) {
        observer.unobserve(item.article)
        item.article.remove()
        items.delete(id)
      }
    for (const [index, m] of messages.entries()) {
      let item = items.get(m.id)
      if (!item) {
        const article = make('article', 'pd-message'),
          head = make('div', 'pd-message-role'),
          body = make('div', 'pd-message-body')
        article.dataset.messageId = m.id
        article.append(head, body)
        item = { article, head, body }
        items.set(m.id, item)
        observer.observe(article)
      }
      item.article.dataset.role = m.role
      item.head.textContent = m.role === 'user' ? '你' : 'Codex'
      if (item.article !== messagesEl.children[index])
        messagesEl.insertBefore(item.article, messagesEl.children[index] || null)
      item.sourceVersion = m.sourceVersion
      const imageKey = JSON.stringify([m.images || [], m.imagesUnavailable || []])
      if (item.text !== m.text || item.imageKey !== imageKey) {
        renderBody(item.body, m)
        item.text = m.text
        item.imageKey = imageKey
      }
    }
    restoreView(view)
    invalidate()
  }
  function select(loop, strokeTool = tool) {
    const box = bounds(loop)
    const diagonal = Math.hypot(box.width, box.height)
    if (diagonal < 9) return null
    // Straighten the ink independently from interpreting the selection.
    // A deliberate diagonal is still a line, but needn't select entire rows.
    const line = strokeTool === 'line'
    const underline = line && box.width >= 2 * box.height
    const margin = line && box.height >= 2 * box.width
    const open = line || Math.min(box.width, box.height) < 4 ||
      length(loop[0], loop.at(-1)) > diagonal * 0.6
    const vertical = margin || (strokeTool === 'auto' && open && box.height>=25 &&
      box.height > box.width*2.2 && Math.abs(loop[0].y-loop.at(-1).y) > box.height*0.75)
    if (!open && box.width * box.height < 65) return null
    const search = open ? padBounds(box, underline ? 16 : 10) : box
    const pick = vertical ? {...search,left:search.left-60,right:search.right+60} : search
    let item = null,
      best = 0,
      messageId = null
    for (const [id, entry] of items) {
      const score = areaOverlap(pick, entry.body.getBoundingClientRect())
      if (score > best) {
        best = score
        item = entry
        messageId = id
      }
    }
    if (!item) return null
    const body = item.body
    const image = hitImage(body, loop, open ? padBounds(box, 1) : box)
    const verticalSelection = vertical && !image && verticalHit(body,box,margin)
    const hit = verticalSelection?.hit || hitText(body,loop,search,open,underline)
    const target = verticalSelection ? {locator:{
      kind:'lines', sample:compact(hit.quote.split('\n')[0]).slice(0,48),
      label:rowBoxes(hit.rects).length+' 行'
    }} : !image && structure(body, hit, loop, box, open)
    const reference = image ? 'image' : target?.rect ? 'marker' : hit.rects.length ? 'text' : 'body'
    // WebKit can round individual glyphs differently from a full text range.
    // Use the same reference as getGeometry so the endpoint stays put on lift.
    const ranges = line && reference === 'text' ? spanRects(body, {spans: hit.spans}) : []
    const rects = ranges.length ? ranges : hit.rects
    const r = image?.rect || target?.rect || (rects.length ? union(rects) : body.getBoundingClientRect())
    const full = body.innerText
    const plain = body.textContent,
      spans = hit.spans,
      start = spans[0]?.start,
      end = spans.at(-1)?.end
    const context =
      start == null
        ? full.slice(0, 1800)
        : plain.slice(Math.max(start - 450, 0), Math.min(end + 450, start + 2400))
    const frame = body.getBoundingClientRect()
    const anchor = {
      messageId,
      readingPoint: {x:(r.left-frame.left)/Math.max(1,frame.width), y:(r.top-frame.top)/Math.max(1,frame.height)},
      quote: hit.quote,
      context,
      spans,
      reference,
      ink: localPoints(shrinkPoints(loop), r),
      rows: rowBoxes(rects).length,
      sourceWidth: r.width
    }
    if (target?.locator) {
      anchor.locator = target.locator
      if (target.rect) anchor.marker = target.marker
      if (target.locator.kind !== 'text') anchor.quote = target.locator.sample
    }
    if (verticalSelection) {
      anchor.strokeKind='vertical'
      anchor.side=verticalSelection.side
    } else if (hit.underline) anchor.strokeKind = 'underline'
    else if (open) {
      const first = loop[0],
        last = loop.at(-1),
        dx = last.x - first.x,
        dy = last.y - first.y
      const chord = Math.max(1, length(first, last))
      const straight = loop.every(
        (p) => Math.abs(dx * (first.y - p.y) - (first.x - p.x) * dy) / chord <= Math.max(2, box.width * 0.025)
      )
      const row = rowBoxes(hit.rects)
      const travel = loop.slice(1).reduce((sum,p,i) => sum+length(loop[i],p),0)
      const shallow = row.length === 1 && box.height <= row[0].height * 0.4 &&
        box.width >= 4 * box.height && travel <= chord * 1.2 && box.top >= row[0].top + row[0].height * 0.55
      anchor.strokeKind = (straight && box.width > box.height * 3) || shallow ? 'underline' : 'mark'
    }
    if (spans.length) {
      anchor.affix = {
        before: plain.slice(Math.max(0, start - 36), start),
        after: plain.slice(end, end + 36)
      }
      anchor.fallbackInk = localPoints(shrinkPoints(loop, 80), body.getBoundingClientRect())
    }
    anchor.quote = readableQuote(anchor, image)
    if (image) {
      anchor.imageIndex = image.index
      if (/^https?:/.test(image.img.src)) anchor.imageSource = image.img.src
    }
    const existing = notes
      .filter((n) => n.anchor?.messageId === messageId)
      .map(currentGeometry)
      .filter(Boolean)
    if (!image) {
      const ref = locateSource(body,hit,target,item.sourceVersion)
      if (ref) anchor.sourceRef = ref
    }
    const separated = spans.some((s,i) => i && plain.slice(spans[i-1].end,s.start).trim())
    const ambiguous = !target || separated || (item.sourceVersion && !anchor.sourceRef)
    const capture = strokeTool === 'free' || !!image || !!ambiguous || anchor.strokeKind === 'mark' ||
      existing.some((g) => areaOverlap(padBounds(g.box, 2), search))
    anchor.confidence = capture ? 'low' : 'high'
    const picture = capture && !strokeTool ? snapshot(body, [loop], box, image, existing).catch(() => null) : null
    return { anchor, picture, body, image, existing }
  }
  // The second diagonal of an X crosses the middle of the first stroke
  // and stays near it. A connector heads out from the marked area.
  function addCrossStroke(selection, stroke) {
    const { anchor, body, image, existing } = selection
    if (!anchor.strokeKind || anchor.extraInk?.length || stroke.length < 2) return false
    const geometry = getGeometry(body, anchor),
      original = geometry.shapes[0]
    const a = original[0],
      b = original.at(-1),
      c = stroke[0],
      d = stroke.at(-1)
    const oldLen = length(a, b),
      newLen = length(c, d)
    if (oldLen < 8 || newLen < oldLen * 0.45 || newLen > oldLen * 1.65) return false
    const ux = b.x - a.x,
      uy = b.y - a.y,
      vx = d.x - c.x,
      vy = d.y - c.y
    const determinant = ux * vy - uy * vx
    if (Math.abs(determinant) < oldLen * newLen * 0.45) return false
    const t = ((c.x - a.x) * vy - (c.y - a.y) * vx) / determinant
    const u = ((c.x - a.x) * uy - (c.y - a.y) * ux) / determinant
    if (t < 0.18 || t > 0.82 || u < 0.18 || u > 0.82) return false
    anchor.strokeKind = 'mark'
    anchor.confidence = 'low'
    anchor.extraInk = [localPoints(shrinkPoints(stroke), geometry.reference)]
    const shapes = [...geometry.shapes, stroke]
    selection.picture = snapshot(body, shapes, bounds(shapes.flat()), image, existing).catch(() => null)
    return true
  }
  function finish(selected, stroke) {
    const geo = getGeometry(selected.body, selected.anchor)
    const end = stroke.at(-1)
    const center = { x: (geo.box.left + geo.box.right) / 2, y: (geo.box.top + geo.box.bottom) / 2 }
    // A tap places a pin. Start its connector at the closest point on the ring.
    if (stroke.length < 2 || length(stroke[0], end) < 4) {
      const next = geo.shapes
        .flat()
        .reduce((best, p) => (length(p, end) < length(best, end) ? p : best), center)
      stroke = [next, end]
    }
    selected.anchor.leader = leaderPoints(shrinkPoints(stroke, 80), geo.box)
    const rect = new DOMRect(end.x - 8, end.y - 8, 16, 16)
    pending = null
    active = null
    status('')
    schedule()
    // Start the image work independently of creating and focusing the editor.
    const capture =
      selected.picture?.then((image) => (image ? { image } : { imageUnavailable: true })) ?? null
    return onCreate(selected.anchor, rect, capture)
  }
  // Wait until creation to rasterise ambiguous marks. Neighbouring strokes
  // share the same crop, so a hand-drawn symbol retains its geometry.
  function groupPictures(batch) {
    const crops = [], pictures = []
    for (const {anchor} of batch) {
      if (anchor.confidence !== 'low') continue
      const body = items.get(anchor.messageId)?.body
      if (!body) {
        pictures.push(null)
        continue
      }
      const {shapes,box} = getGeometry(body,anchor)
      const img = anchor.reference === 'image' ? body.querySelectorAll('img')[anchor.imageIndex] : null
      const crop = {body, img, shapes, box, id:anchor.messageId}
      for (let i=crops.length-1; i>=0; i--) {
        const other = crops[i]
        if (body !== other.body || img !== other.img ||
            !areaOverlap(padBounds(crop.box,16),padBounds(other.box,16))) continue
        crop.shapes.push(...other.shapes)
        crop.box = union([crop.box,other.box])
        crops.splice(i,1)
      }
      crops.push(crop)
    }
    for (const {body,img,shapes,box,id} of crops) {
      const image = img && {img,rect:img.getBoundingClientRect()}
      const existing = notes.filter(n=>n.anchor?.messageId===id).map(currentGeometry).filter(Boolean)
      pictures.push(snapshot(body,shapes,box,image,existing).catch(()=>null))
    }
    return pictures
  }
  function createNote() {
    if (!marks.length || active) return
    const batch = marks.splice(0)
    const anchor = { ...batch[0].anchor, autoLeader:true }
    if (batch.length>1) anchor.more = batch.slice(1).map(m=>m.anchor)
    const pictures=groupPictures(batch)
    const capture=pictures.length ? combinePictures(pictures).catch(()=>({imageUnavailable:true})) : null
    const g=currentGeometry({anchor})
    const rect=g ? new DOMRect(g.box.right,g.box.top,16,16) : null
    status('')
    schedule()
    onCreate(anchor,rect,capture)
  }
  function samePenStart(point) {
    // A completed loop also ends at its start. Only pair start events
    // while there is no stroke trajectory yet.
    return active?.pointerType === 'pen' && active.points.length === 1 &&
      length(eventPoint(point), active.points[0]) < 16
  }
  function startStroke(point, pointerType, id, started) {
    if (active) {
      if (active.pointerType !== 'pen' || pointerType !== 'pen') return false
      // A new Pencil contact is a stroke boundary even if both end events
      // went missing. Keep the selection, but never submit a partial arrow.
      if (!pending) finishPointer(null, true)
      else active = null
    }
    pencilContact = null
    finger = fingerPlacement = null
    stopMomentum()
    active = { id, pointerType, started, tool, style:freeStyle, points: [eventPoint(point)] }
    schedule()
    return true
  }
  function pointerDown(e) {
    if (!mode || e.button !== 0) return
    fingerPlacement = null
    stopMomentum()
    if (e.pointerType === 'touch') {
      if (!active && e.isPrimary)
        finger = {
          id: e.pointerId,
          point: eventPoint(e),
          origin: eventPoint(e),
          started: e.timeStamp,
          moved: false,
          time: e.timeStamp,
          speed: 0,
          scroller: e.target.closest('.pd-table,pre')
        }
      return
    }
    if (!pending && e.target.closest('.pd-note-pin')) return
    // WebKit can deliver touchstart before pointerdown. Bind the two
    // streams to one stroke instead of treating that as a second pen.
    if (e.pointerType === 'pen' && samePenStart(e) && pencilContact?.stroke === active &&
        !pencilContact.pointerSeen) {
      active.id = e.pointerId
      pencilContact.pointerSeen = true
    } else if (!startStroke(e, e.pointerType, e.pointerId, e.timeStamp)) return
    e.preventDefault()
    try {
      thread.setPointerCapture(e.pointerId)
    } catch {}
  }
  function addPoint(e) {
    const p = eventPoint(e)
    if (active.tool === 'line') {
      const start = active.points[0]
      const dx = Math.abs(p.x - start.x), dy = Math.abs(p.y - start.y)
      // Apply the same angular tolerance to short and long strokes.
      if (dy <= dx * LINE_SNAP_SLOPE) p.y = start.y
      else if (dx <= dy * LINE_SNAP_SLOPE) p.x = start.x
      active.points[1] = p
    } else if (length(active.points.at(-1), p) > 0.7) active.points.push(p)
  }
  // In annotation mode the browser must not take a Pencil stroke for a pan.
  // One finger still scrolls the document, two fingers retain native zoom.
  function stopMomentum() {
    if (momentum) cancelAnimationFrame(momentum)
    momentum = 0
  }
  function glide(speed) {
    let last = performance.now()
    function tick(now) {
      const dt = Math.min(32, now - last),
        before = container.scrollTop
      last = now
      container.scrollTop += speed * dt
      speed *= Math.exp(-dt / 160)
      if (Math.abs(speed) > 0.045 && before !== container.scrollTop) momentum = requestAnimationFrame(tick)
      else momentum = 0
    }
    if (Math.abs(speed) > 0.15) momentum = requestAnimationFrame(tick)
  }
  function pointerMove(e) {
    if (finger?.id === e.pointerId) {
      const p = eventPoint(e),
        dt = Math.max(8, e.timeStamp - finger.time)
      if (length(p, finger.origin) > 8) finger.moved = true
      if (pending && !finger.moved) return
      const dy = finger.point.y - p.y
      container.scrollTop += dy
      if (finger.scroller) finger.scroller.scrollLeft += finger.point.x - p.x
      finger.speed = 0.45 * finger.speed + 0.55 * snip(dy / dt, -3, 3)
      finger.point = p
      finger.time = e.timeStamp
      return
    }
    if (!active || active.id !== e.pointerId || e.timeStamp < active.started) return
    e.preventDefault()
    for (const coalesced of e.getCoalescedEvents?.() || []) addPoint(coalesced)
    addPoint(e)
    schedule()
  }
  function finishPointer(end, interrupted = false) {
    if (!interrupted) addPoint(end)
    const id = active.id
    const pts = active.points
    const strokeTool = active.tool, style = active.style
    active = null
    if (id != null && thread.hasPointerCapture?.(id)) thread.releasePointerCapture(id)
    if (pending) {
      if (addCrossStroke(pending, pts)) {
        schedule()
        return
      }
      return finish(pending, pts)
    }
    if (isFree(strokeTool)) {
      if (strokeTool==='eraser') onFree(null,{points:pts,size:style.eraserWidth,mode:style.eraseMode})
      else {
        const stroke = recordStroke(items,pts,{color:style.color,penSize:style.width})
        if (stroke) onFree(stroke)
      }
      schedule()
      return
    }
    if (pts.length < 2) {
      schedule()
      return
    }
    if (strokeTool) {
      const selection = select(pts, strokeTool)
      if (selection) {
        marks.push({anchor:selection.anchor,picture:selection.picture})
        onMark()
      }
      schedule()
      return
    }
    const { loop, tail } = splitGesture(pts)
    const selection = select(loop)
    if (!selection) {
      schedule()
      return
    }
    pending = selection
    onMark()
    if (tail && !interrupted) return finish(selection, tail)
    else {
      status(placementHint)
      schedule()
    }
  }
  function pointerUp(e) {
    if (finger?.id === e.pointerId) {
      const point = eventPoint(e)
      if (pending && !finger.moved && length(point, finger.origin) <= 8 && e.timeStamp - finger.started < 450) {
        fingerPlacement = { point, at: performance.now() }
      } else if (e.timeStamp - finger.time < 95) {
        glide(finger.speed)
      }
      finger = null
      return
    }
    if (!active || active.id !== e.pointerId || e.timeStamp < active.started) return
    e.preventDefault()
    // Pencil opens the editor for typing, drawing or photos. Let a tap on
    // the field start text input, so iPadOS never enters editing on pen-up.
    const pen = active.pointerType === 'pen'
    const focus = finishPointer(e)
    if (!pen && typeof focus === 'function') focus()
  }
  function rememberPencil(e) {
    if (!mode || (!pending && e.target.closest('.pd-note-pin'))) return
    const touches = Array.from(e.changedTouches || [])
    const pencil = touches.find(touch => touch.touchType === 'stylus') ||
      touches.find(touch => touch.touchType == null && !pencilContact && samePenStart(touch))
    if (!pencil) return
    // Only own Pencil gestures on the annotating surface. Native finger
    // taps and pinch zoom must remain available, including on saved pins.
    const paired = !pencilContact && samePenStart(pencil)
    if (!paired && !startStroke(pencil, 'pen', null, e.timeStamp)) return
    if (e.cancelable) e.preventDefault()
    pencilContact = { id: pencil.identifier, stroke: active, pointerSeen: paired }
  }
  function pencilTouch(e) {
    if (!pencilContact) return
    const touch = Array.from(e.changedTouches || []).find(point =>
      point.identifier === pencilContact.id && point.touchType !== 'direct')
    if (touch && e.cancelable) e.preventDefault()
    return touch
  }
  function movePencilTouch(e) {
    const touch = pencilTouch(e)
    // Prefer coalesced pointer samples. Fall back to native points only
    // when the pointer stream never started or was interrupted.
    if (touch && active === pencilContact.stroke && active.id == null) {
      addPoint(touch)
      schedule()
    }
  }
  function endPencilTouch(e) {
    const touch = pencilTouch(e)
    if (!touch) return
    const { stroke } = pencilContact
    pencilContact = null
    if (active !== stroke) return
    if (e.type === 'touchcancel') {
      active = null
      schedule()
      return
    }
    finishPointer(touch)
  }
  const observer = new ResizeObserver(invalidate)
  observer.observe(thread)
  observer.observe(container)
  container.addEventListener('load', invalidate, { capture: true, signal })
  container.addEventListener(
    'scroll',
    (e) => {
      if (e.target !== container) invalidate()
      else if (active) schedule()
    },
    { capture: true, passive: true, signal }
  )
  thread.addEventListener('pointerdown', pointerDown, { signal, passive: false })
  thread.addEventListener('pointermove', pointerMove, { signal, passive: false })
  thread.addEventListener('pointerup', pointerUp, { signal, passive: false })
  thread.addEventListener('touchstart', rememberPencil, { signal, passive: false })
  thread.addEventListener('touchmove', movePencilTouch, { signal, passive: false })
  thread.addEventListener('touchend', endPencilTouch, { signal, passive: false, capture: true })
  thread.addEventListener('touchcancel', endPencilTouch, { signal, capture: true })
  thread.addEventListener(
    'pointercancel',
    (e) => {
      if (finger?.id === e.pointerId) finger = null
      if (active?.id === e.pointerId && e.timeStamp >= active.started) {
        if (pencilContact?.stroke === active) active.id = null
        else active = null
        schedule()
      }
    },
    { signal }
  )
  thread.addEventListener(
    'lostpointercapture',
    (e) => {
      if (active?.id === e.pointerId && e.timeStamp >= active.started) {
        // A late capture loss can refer to the previous stroke with the
        // same pointerId. Never discard a live, independently tracked pen.
        if (thread.hasPointerCapture?.(e.pointerId) || pencilContact?.stroke === active) return
        active = null
        schedule()
      }
    },
    { signal }
  )
  thread.addEventListener(
    'click',
    (e) => {
      if (!mode) return
      const placement = fingerPlacement
      fingerPlacement = null
      if (placement && pending && performance.now() - placement.at < 650 &&
          length(eventPoint(e), placement.point) < 24) {
        // A direct tap generates the same native click as the summary button.
        // Create the annotation and focus its field within that click.
        e.preventDefault()
        const focus = finish(pending, [placement.point])
        if (typeof focus === 'function') focus()
      } else if (e.target.closest('.pd-message-body a')) e.preventDefault()
    },
    { signal }
  )
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Escape' && (active || pending)) cancel(false)
      if (e.key === 'Enter' && pending && !e.target.closest('input,textarea,[contenteditable="true"]')) {
        e.preventDefault()
        const g = getGeometry(pending.body, pending.anchor)
        const focus = finish(pending, [{ x: g.box.right + 24, y: (g.box.top + g.box.bottom) / 2 }])
        if (typeof focus === 'function') focus()
      }
    },
    { signal }
  )
  document.fonts?.ready.then(invalidate)
  return {
    setMessages,
    hasGesture: () => !!(active || pending || marks.length),
    count: () => marks.length,
    drawing: () => !!active,
    setTool(value) { tool = value; schedule() },
    setFreeStyle(values) { freeStyle = {...values} },
    setFreeStrokes(strokes) {
      if (strokes.length<drawnCount || freeStrokes.some((s,i)=>i<drawnCount && s!==strokes[i])) drawnCount=0
      freeStrokes = strokes
      freeDirty = true
      schedule()
    },
    erase(strokes,eraser) { return erased(items,strokes,eraser) },
    inspectFree(strokes) {
      return inspectInk(items,strokes).map(group=>{
        const {targets,intent}=group
        const target=targets[0]
        let image
        return {target,targets,intent,focused:!!group.row,capture:()=>image ||= renderRegion(items,group)}
      })
    },
    highlight(id) {
      highlighted = id
      // Opening and folding only affect the ink. Preserve the pin buttons
      // and their hit targets while the editor changes focus.
      for (const group of savedInk.children)
        group.classList.toggle('pd-highlight', group.dataset.noteId === id)
    },
    createNote,
    undoGesture,
    redoGesture,
    setNotes(next = []) {
      notes = next
      invalidate()
    },
    setMode(value) {
      mode = !!value
      container.classList.toggle('pd-annotating', mode)
      schedule()
      if (!mode) {
        stopMomentum()
        finger = null
        cancel()
      }
    },
    scrollToNote(note) {
      const geometry = currentGeometry(note)
      if (!geometry) return this.scrollToMessage(note.anchor.messageId)
      const target = geometry.shapes[0]?.[0] || geometry.endpoint
      const view = container.getBoundingClientRect()
      if (target.y < view.top + 48 || target.y > view.bottom - 48)
        container.scrollTop += target.y - view.top - view.height * .32
      schedule()
    },
    scrollToMessage(id) {
      const item = items.get(id)
      if (item)
        container.scrollTop +=
          item.article.getBoundingClientRect().top - container.getBoundingClientRect().top - 12
      schedule()
    },
    captureView,
    restoreView,
    cancel,
    destroy() {
      disposed = true
      stopMomentum()
      pencilContact = null
      controller.abort()
      observer.disconnect()
      cancelAnimationFrame(frame)
      container.replaceChildren()
      container.classList.remove('pd-conversation', 'pd-annotating')
    }
  }
}

export { renderBody as renderMessageBody }
