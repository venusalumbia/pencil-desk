// Derive a reading view. Never reorder the anchors used for undo, pins or ink.
const plain = s => s.replace(/\s/g, '')
const literal = p => !p.locator || p.locator.kind === 'text'
const han = /[\u3400-\u9fff]/
function verified(part, message) {
  const ref = part.sourceRef
  if (!message || !ref?.ranges?.length || ref.version !== message.sourceVersion) return false
  const text = ref.ranges.map(([a,b]) => message.text.slice(a,b)).join('')
  return !literal(part) || (text && plain(text) === plain(part.quote || ''))
}

// Mirror read_note.gap_text. A visual wrap has no intervening characters.
// A literal operator, punctuation, paragraph break or skipped word is a gap.
function joiner(text, a, b) {
  if (a === b) return ''
  const gap = text.slice(a,b)
  if (!/^(?:\s|\*\*|__|~~|`)+$/.test(gap) || /\n\s*\n/.test(gap)) return null
  if (/\s(?:\*\*|__|~~|`)+\s/.test(gap)) return null
  if (gap.includes('\n')) {
    const prev = text.slice(text.lastIndexOf('\n',a-1)+1,a)
    if (/^\s*(?:#{1,6} |\||> |\x60{3}|~{3})/.test(prev) || / {2}\r?\n/.test(gap)) return null
    if (han.test(text[a-1]) && han.test(text[b])) return ''
  }
  return /\s/.test(gap) ? ' ' : ''
}

function combine(message, group) {
  const runs = []
  for (const part of group) {
    const ref = part.sourceRef
    const last = runs.at(-1)
    const start = ref.ranges[0][0]
    if (!last || (start > last.end && joiner(message.text,last.end,start) === null)) {
      runs.push({parts:[part],end:ref.ranges.at(-1)[1]})
    } else {
      last.parts.push(part)
      last.end = Math.max(last.end,ref.ranges.at(-1)[1])
    }
  }
  return runs.flatMap(({parts}) => {
    if (parts.length === 1) return parts
    const ranges = []
    const spans = parts.flatMap(p=>p.sourceRef.ranges).sort((a,b)=>a[0]-b[0])
    for (const [a,b] of spans) {
      const prev = ranges.at(-1)
      if (prev && a <= prev[1]) prev[1] = Math.max(prev[1],b)
      else ranges.push([a,b])
    }
    if (ranges.length > 128) return parts
    let quote = ''
    for (const [i,[a,b]] of ranges.entries()) {
      const gap = i ? joiner(message.text,ranges[i-1][1],a) : ''
      if (gap === null) return parts
      quote += gap + message.text.slice(a,b)
    }
    return [{...parts[0], quote:quote.trim(), sourceRef:{version:message.sourceVersion,ranges},
      affix:null, locator:{kind:'text'}}]
  })
}

export function readingParts(anchor, messages) {
  if (!anchor.more?.length) return [anchor]
  const byMessage = new Map()
  for (const part of [anchor,...anchor.more]) {
    if (!byMessage.has(part.messageId)) byMessage.set(part.messageId, [])
    byMessage.get(part.messageId).push(part)
  }
  const result = []
  const append = (parts, message) => {
    const exact = parts.every(p=>verified(p,message))
    if (exact) parts.sort((a,b)=>a.sourceRef.ranges[0][0]-b.sourceRef.ranges[0][0])
    else if (parts.every(p=>p.spans?.length))
      parts.sort((a,b)=>a.spans[0].start-b.spans[0].start)
    else if (parts.every(p=>p.readingPoint))
      parts.sort((a,b)=>a.readingPoint.y-b.readingPoint.y || a.readingPoint.x-b.readingPoint.x)
    let pending = []
    const flush = () => {
      if (pending.length) result.push(...combine(message,pending))
      pending = []
    }
    for (const p of parts) {
      if (exact && literal(p)) pending.push(p)
      else { flush(); result.push(p) }
    }
    flush()
  }
  for (const m of messages) {
    if (!byMessage.has(m.id)) continue
    append(byMessage.get(m.id),m)
    byMessage.delete(m.id)
    if (!byMessage.size) break
  }
  for (const parts of byMessage.values()) append(parts)
  return result
}

export function readingPreview(parts, describe) {
  return parts.map((p,i)=>{
    const prev = parts[i-1]
    let gap = ''
    if (prev) gap = prev.messageId===p.messageId && literal(prev) && literal(p) ? ' … ' : ' ／ '
    return gap + describe(p)
  }).join('')
}
