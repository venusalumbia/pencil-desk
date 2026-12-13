// Map only unambiguous rendered text to the original Markdown. The WeakMap
// belongs to the rendered DOM and never goes into draft storage.
const blocks = new WeakMap()
const blockTags = { heading:'H', paragraph:'P', list:'LIST', code:'PRE',
  table:'TABLE', blockquote:'BLOCKQUOTE', hr:'HR' }

function listItems(list, token, raw, start) {
  const children = Array.from(list.children).filter(el => el.tagName === 'LI')
  if (children.length !== token.items.length) return
  let at = start
  for (const [i,item] of token.items.entries()) {
    // Nested Marked tokens may have lost their parent indentation. Match
    // each line in order, accepting only whitespace before a continuation.
    const lines = item.raw.trimEnd().split('\n')
    const begin = at
    for (const line of lines) {
      const end = raw.indexOf('\n',at)
      const original = raw.slice(at,end < 0 ? raw.length : end)
      if (original.trim() !== line.trim()) return
      at += original.length + 1
    }
    const li = children[i]
    const stop = at - 1
    blocks.set(li,{start:begin,end:stop})
    let next = begin
    const lists = Array.from(li.children).filter(el => el.matches('ul,ol'))
    for (const child of item.tokens.filter(t => t.type === 'list')) {
      const element = lists.shift()
      const first = child.raw.split('\n')[0].trim()
      const pos = raw.indexOf(first, next)
      if (!element || pos < 0 || pos >= stop) break
      const row = raw.lastIndexOf('\n',pos-1)+1
      if (row <= begin || raw.slice(row,pos).trim()) break
      listItems(element,child,raw,row)
      next = pos + first.length
    }
    while (at < raw.length && raw[at] === '\n') at++
  }
}

export function indexBlocks(body, source, tokens) {
  const raw = source.replace(/\r\n?/g,'\n')
  const nodes = [...body.children].filter(el => !el.matches('img,.pd-missing-image'))
  const elements = tokens.filter(t => blockTags[t.type])
  if (nodes.length !== elements.length) return
  let cursor = 0, index = 0
  const sections = []
  for (const t of tokens) {
    const start = raw.indexOf(t.raw,cursor)
    if (start < 0) return
    cursor = start + t.raw.length
    if (!blockTags[t.type]) continue
    const el = nodes[index++]
    if (t.type === 'heading' ? el.tagName !== 'H'+t.depth :
        t.type === 'list' ? !el.matches('ol,ul') :
        t.type === 'table' ? !el.matches('.pd-table') : el.tagName !== blockTags[t.type]) return
    const info = {start,end:start+t.raw.trimEnd().length}
    blocks.set(el,info)
    if (t.type === 'heading') {
      while (sections.length && sections.at(-1).depth >= t.depth)
        sections.pop().sectionEnd = raw.slice(0,start).trimEnd().length
      info.depth = t.depth
      info.sectionEnd = raw.trimEnd().length
      sections.push(info)
    }
    if (t.type === 'list') listItems(el,t,raw,start)
  }
  blocks.set(body,{raw,source})
}

function positions(el, raw) {
  const info = blocks.get(el)
  if (info.positions) return info.positions
  const walker = document.createTreeWalker(el,NodeFilter.SHOW_TEXT)
  const nodes = []
  while (walker.nextNode()) if (walker.currentNode.data.trim()) nodes.push(walker.currentNode)
  const pos = new Map()
  let cursor = info.start
  for (const node of nodes) {
    const at = raw.indexOf(node.data,cursor)
    if (at < 0 || at+node.length > info.end) return new Map()
    pos.set(node,at)
    cursor = at + node.length
  }
  // Ignore hidden URL text, markup and entity ambiguity instead of guessing
  // the first occurrence. Both directions must select the same instance.
  cursor = info.end
  for (const node of nodes.reverse()) {
    const at = raw.lastIndexOf(node.data,cursor-node.length)
    if (at !== pos.get(node)) pos.delete(node)
    cursor = at
  }
  info.positions = pos
  return pos
}

export function locateSource(body, hit, target, version) {
  const doc = blocks.get(body)
  if (!doc || !version) return
  const {raw,source} = doc
  const ranges = []
  if (target?.rect || target?.locator.kind === 'section') {
    const el = target.rect ? body.querySelectorAll('.pd-marker')[target.marker]?.parentElement :
      hit.firstNode.parentElement.closest('h1,h2,h3,h4,h5,h6')
    const info = blocks.get(el)
    if (!info) return
    ranges.push([info.start,info.sectionEnd ?? info.end])
  } else {
    for (const {node,span,base} of hit.parts) {
      if (!span.text.trim()) continue
      let el = node.parentElement
      while (el && !blocks.has(el)) el = el.parentElement
      if (!el || el === body) return
      const at = positions(el,raw).get(node)
      if (at === undefined) return
      const start = at + span.start - base, end = at + span.end - base
      if (raw.slice(start,end) !== span.text) return
      if (target?.locator.kind === 'item') {
        const left = raw.lastIndexOf('\n',start-1)+1
        const right = raw.indexOf('\n',start)
        ranges.push([left,right < 0 ? raw.length : right])
        break
      }
      ranges.push([start,end])
    }
  }
  if (target?.locator.kind === 'lines' && ranges.length) {
    // Wrapped lines may begin halfway through a paragraph. Only include
    // a list marker if the first selected word starts that list item.
    let start = ranges[0][0]
    const line = raw.lastIndexOf('\n',start-1)+1
    if (/^\s*(?:[-*+]|\d+[.)])?\s*[*_`]*$/.test(raw.slice(line,start))) start=line
    ranges.splice(0,ranges.length,[start,ranges.at(-1)[1]])
  }
  if (!ranges.length || ranges.length > 128) return
  // Marked normalizes CRLF. Store offsets against the unmodified message.
  if (raw.length !== source.length) {
    let offset = 0, extra = 0
    for (const pair of ranges) for (const i of [0,1]) {
      while (offset < pair[i]) {
        if (source.startsWith('\r\n',offset+extra)) extra++
        offset++
      }
      pair[i] += extra
    }
  }
  return {version, ranges}
}
