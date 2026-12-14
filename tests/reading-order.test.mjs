import test from 'node:test'
import assert from 'node:assert/strict'
import {readingParts,readingPreview} from '../public/reading-order.js'

const message = (text,id='m') => ({text,id,sourceVersion:'a'.repeat(64)})
function mark(m,quote,start=m.text.indexOf(quote)) {
  return {messageId:m.id, quote, sourceRef:{version:m.sourceVersion,ranges:[[start,start+quote.length]]}}
}
function order(messages,first,...more) {
  const anchor = {...first,more}
  const copy = structuredClone(anchor)
  const result = readingParts(anchor,messages)
  assert.deepEqual(anchor,copy)
  return result
}
const preview = parts => readingPreview(parts,p=>p.quote)

test('reversed, overlapping and repeated strokes produce one UTF-16 reference without changing undo order',()=>{
  const m = message('😀建议保留原有编号')
  const parts = order([m],mark(m,'原有编号'),mark(m,'留原有'),mark(m,'建议保留'),mark(m,'原有编号'))
  assert.equal(preview(parts),'建议保留原有编号')
  assert.deepEqual(parts[0].sourceRef.ranges,[[2,m.text.length]])
})
test('wraps, Markdown and meaningful gaps',()=>{
  for (const [gap,join] of [['\r\n',''],['**',''],[' ',' '],['，',' … '],[' ** ',' … '],['\n\n',' … '],['\n2. ',' … '],['跳过',' … ']]) {
    const m=message('**同意'+gap+'保留')
    assert.equal(preview(order([m],mark(m,'保留'),mark(m,'同意'))),'同意'+join+'保留',gap)
  }
})
test('message order takes precedence, structural targets stay separate, equal text is not an identity',()=>{
  const a=message('第一段和第一段','a'), b=message('第二段')
  const section = {...mark(b,'第二段'),locator:{kind:'section'}}
  assert.equal(preview(order([a,b],section,mark(a,'第一段',4),mark(a,'第一段'))),'第一段 … 第一段 ／ 第二段')
  assert.equal(preview(order([b],section,mark(b,'段'))),'第二段 ／ 段')
})
test('stale refs never merge, fall back to rendered spans then position',()=>{
  const m=message('甲乙')
  const early=mark(m,'甲'), late=mark(m,'乙')
  m.sourceVersion='b'.repeat(64)
  early.spans=[{start:0}]
  late.spans=[{start:1}]
  assert.equal(preview(order([m],late,early)),'甲 … 乙')
  const p=(y,x)=>({messageId:m.id,quote:String(x),readingPoint:{x,y}})
  assert.equal(preview(order([m],p(1,0),p(0,2),p(0,1))),'1 … 2 … 0')
})
