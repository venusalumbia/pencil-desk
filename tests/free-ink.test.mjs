import test from 'node:test'
import assert from 'node:assert/strict'
import { groupInk, touchesInk, horizontalLeader, underlinePoint } from '../public/free-ink.js'
const stroke = (...points) => ({points:points.map(([x,y])=>({x,y}))})
const check = stroke([1,10],[4,16],[10,20],[34,0])
const cross = [stroke([0,0],[21,21]),stroke([20,0],[0,20])]
const moved = (s,x,y)=>stroke(...s.points.map(p=>[p.x+x,p.y+y]))
const kinds = strokes => groupInk(strokes).map(g=>g.intent)
test('standalone checks and two-stroke crosses work in either direction',()=>{
  assert.deepEqual(kinds([check,...cross.map(s=>moved(s,0,36))]),['accept','reject'])
  assert.deepEqual(kinds([check,...cross].map((s,i)=>({...moved(s,i?100:0,0),points:moved(s,i?100:0,0).points.reverse()}))),['accept','reject'])
  assert.deepEqual(kinds([stroke([20,0],[18,8],[11,17],[7,21],[0,12])]),['accept'])
})
test('math and handwriting take precedence over symbols, dots survive',()=>{
  assert.deepEqual(kinds([stroke([-18,1],[-14,20]),...cross,stroke([35,0],[31,21])]),['image'])
  assert.deepEqual(kinds([check,stroke([47,1],[47,23]),stroke([56,3])]),['image'])
  assert.deepEqual(kinds([stroke([0,1],[11,15],[22,1])]),['image'])
  assert.deepEqual(kinds([stroke([0,0],[0,21]),stroke([-10,10],[10,10])]),['image'])
  assert.deepEqual(kinds([stroke([0,0],[4,4]),stroke([4,0],[0,4])]),['image'])
})
test('arrow and its tip bridge two clusters even when written last',()=>{
  const groups=groupInk([check,stroke([230,78],[240,90]),stroke([185,75],[212,76],[204,58]),stroke([39,13],[212,76])])
  assert.equal(groups.length,1)
  assert.equal(groups[0].intent,'image')
  assert.equal(groups[0].strokes.length,4)
  assert.deepEqual(kinds([check,moved(check,0,32)]),['accept','accept'])
})
test('eraser respects actual ink, including a segment crossing between sparse points',()=>{
  assert.ok(touchesInk(stroke([0,0],[100,100]).points,stroke([0,100],[100,0]).points,5))
  assert.ok(!touchesInk(stroke([0,0],[100,100]).points,stroke([0,100]).points,5))
})

test('synthetic size and direction sweep: isolated signs versus surrounding ink',()=>{
  let cases=0
  for (const size of [.8,1,1.2,1.5]) for (const direction of [1,-1]) for (const tilt of [-.1,0,.1]) {
    const transform=s=>{
      const points=s.points.map(({x,y})=>({x:x*size,y:(y+x*tilt)*size}))
      return {points:direction<0 ? points.reverse() : points}
    }
    const x=cross.map(transform)
    assert.deepEqual(kinds([transform(check)]),['accept'])
    assert.deepEqual(kinds(x),['reject'])
    const formula=[transform(stroke([-18,0],[-10,20])),...x,transform(stroke([34,0],[41,11],[32,20]))]
    assert.deepEqual(kinds(formula),['image'])
    cases+=3
  }
  assert.equal(cases,72)
})

test('a widely spaced equation must not silently become a rejection',()=>{
  const spaced=[stroke([-39,0],[-32,19]), ...cross, stroke([55,0],[62,20])]
  assert.ok(!kinds(spaced).includes('reject'))
})

test('partially erased marks are reviewed as pictures instead of untouched shortcut symbols',()=>{
  const cut={cuts:[{size:12,points:[{x:0,y:0}]}]}
  assert.deepEqual(kinds([{...check,stroke:cut}]),['image'])
  assert.deepEqual(kinds([{...cross[0],stroke:cut},cross[1]]),['image'])
})

test('sideways leaders need a matching intact head and support either pen direction',()=>{
  for (const direction of [-1,1]) {
    const line={...stroke([0,0],[direction*80,-12],[direction*160,5]),stroke:{messageId:'m'}}
    const head={...stroke([direction*145,-10],[direction*164,4],[direction*143,14]),stroke:{messageId:'m'}}
    const wave={...stroke([0,22],[direction*25,33],[direction*80,23]),stroke:{messageId:'m'}}
    assert.equal(underlinePoint(wave).y,22.5)
    assert.equal(horizontalLeader([line,head]).tail.x,0)
    line.points.reverse()
    assert.equal(horizontalLeader([head,line]).tail.x,0)
    assert.equal(horizontalLeader([line,wave]),undefined)
    head.stroke.messageId='other'
    assert.equal(horizontalLeader([line,head]),undefined)
    head.stroke=wave.stroke={messageId:'m',cuts:[{size:3}]}
    assert.equal(horizontalLeader([head,line]),undefined)
    assert.equal(underlinePoint(wave),undefined)
  }
})
