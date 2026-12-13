import { cutStroke, thickness } from './free-paint.js'
import { boxOf, groupInk, touchesInk, underlinePoint, horizontalLeader } from './free-ink.js'
import { locateSource } from './source-map.js'

const blockSelector='li,p,h1,h2,h3,h4,h5,h6,td,th,pre,img'
const gap=(x,min,max)=>Math.max(0,min-x,x-max)
const middle=b=>({x:(b.left+b.right)/2,y:(b.top+b.bottom)/2})
const round=x=>Math.round(x*10)/10

function nearestMessage(items,p) {
  let nearest, distance=Infinity
  for (const [id,item] of items) {
    const r=item.body.getBoundingClientRect()
    const d=gap(p.y,r.top,r.bottom)*3+gap(p.x,r.left,r.right)
    if (d<distance) {
      nearest={id,item}
      distance=d
      if (!d) break
    }
  }
  return nearest
}

// Keep a message and block anchor plus unscaled local pen coordinates.
// In particular, don't normalise a handwritten character to the height
// of the whole answer while a streaming answer is growing.
export function recordStroke(items,points,style) {
  const origin=points[0]
  const target=nearestMessage(items,origin)
  if (!target) return
  const {id,item}=target
  const blocks=item.body.querySelectorAll(blockSelector)
  let index=-1, score=Infinity
  for (let i=0;i<blocks.length;i++) {
    const r=blocks[i].getBoundingClientRect()
    const d=gap(origin.y,r.top,r.bottom)*4+gap(origin.x,r.left,r.right)
    if (d<score) {
      index=i
      score=d
      if (!score) break
    }
  }
  const r=(blocks[index]||item.body).getBoundingClientRect()
  return {messageId:id,version:item.sourceVersion,index,...style,
    x:origin.x-r.left,y:origin.y-r.top,width:r.width,height:r.height,
    points:points.map(p=>[round(p.x-origin.x),round(p.y-origin.y)])}
}

export function projectStrokes(items,strokes) {
  const cache=new Map()
  return strokes.map(stroke=>{
    const item=items.get(stroke.messageId)
    if (!item) return null
    if (!cache.has(item)) cache.set(item,{blocks:item.body.querySelectorAll(blockSelector),rects:new Map()})
    const {blocks,rects}=cache.get(item)
    const el=blocks[stroke.index]||item.body
    if (!rects.has(el)) rects.set(el,el.getBoundingClientRect())
    const r=rects.get(el)
    const x=r.left+stroke.x*(stroke.width?r.width/stroke.width:1)
    const y=r.top+stroke.y*(stroke.height?r.height/stroke.height:1)
    return {stroke,points:stroke.points.map(([dx,dy])=>({x:x+dx,y:y+dy}))}
  })
}

export function erased(items,strokes,eraser) {
  const box=boxOf(eraser.points)
  const next=[]
  let changed=false
  for (const [i,line] of projectStrokes(items,strokes).entries()) {
    const original=strokes[i]
    let stroke=original
    if (line) {
      const r=boxOf(line.points)
      const radius=(eraser.size+thickness(original))/2
      if (r.right>=box.left-radius && r.left<=box.right+radius &&
          r.bottom>=box.top-radius && r.top<=box.bottom+radius &&
          touchesInk(line.points,eraser.points,radius)) {
        stroke=cutStroke(line,r,eraser)
      }
    }
    if (stroke!==original) changed=true
    if (stroke) next.push(stroke)
  }
  return changed ? next : strokes
}

function runs(body) {
  const result=[], walker=document.createTreeWalker(body,NodeFilter.SHOW_TEXT)
  const range=document.createRange()
  while (walker.nextNode()) {
    const node=walker.currentNode
    if (!node.data.trim()) continue
    const block=node.parentElement.closest(blockSelector)
    if (!block) continue
    range.selectNodeContents(node)
    for (const rect of range.getClientRects()) if (rect.width) result.push({node,block,rect})
  }
  return result
}

// Locate an entire sentence (including across inline Markdown), not just
// the few letters underneath the check. Use a marker to mean a list item.
function sentence(body,run,point,version) {
  const {node,block}=run
  if (block.matches('td,th,pre') || node.parentElement.closest('code')) return
  const marker=block.querySelector(':scope > .pd-marker')
  if (marker && point.x<=marker.getBoundingClientRect().right+3) {
    const quote=block.innerText.trim().split('\n')[0].slice(0,60)
    const locator={kind:'item',label:marker.dataset.label,sample:quote}
    const target={rect:true,marker:[...body.querySelectorAll('.pd-marker')].indexOf(marker),locator}
    const sourceRef=locateSource(body,{},target,version)
    return {locator,quote,sourceRef}
  }
  const walker=document.createTreeWalker(block,NodeFilter.SHOW_TEXT|NodeFilter.SHOW_ELEMENT)
  const nodes=[]
  let text='', offset=0
  while (walker.nextNode()) {
    const n=walker.currentNode
    if (n.nodeName==='BR') text+='\n'
    if (n.nodeType!==Node.TEXT_NODE || n.parentElement.closest(blockSelector)!==block) continue
    if (n===node) offset=text.length
    nodes.push({node:n,base:text.length})
    text+=n.data
  }
  // Binary search the glyph nearest the mark on a wrapped line.
  const range=document.createRange()
  let lo=0,hi=node.length-1
  while (lo<hi) {
    const mid=(lo+hi)>>1
    range.setStart(node,mid)
    range.setEnd(node,mid+1)
    const r=range.getBoundingClientRect()
    if (r.bottom<=run.rect.top+1 || (r.top<run.rect.bottom-1 && r.right<point.x)) lo=mid+1
    else hi=mid
  }
  offset+=lo
  const stop=/[。！？；!?;\n]|\.(?=\s|$)/g
  let start=0,end=text.length
  for (const match of text.matchAll(stop)) {
    if (match.index<offset) start=match.index+1
    else { end=match.index+1; break }
  }
  const parts=[]
  for (const {node,base} of nodes) {
    const a=Math.max(start,base), b=Math.min(end,base+node.length)
    if (a<b) parts.push({node,base,span:{start:a,end:b,text:text.slice(a,b)}})
  }
  const quote=text.slice(start,end).trim()
  if (!quote) return
  return {quote,sourceRef:locateSource(body,{parts},null,version)}
}

export function inspectInk(items,strokes) {
  const projected=projectStrokes(items,strokes)
  if (projected.includes(null)) throw new Error('部分原消息暂未加载，请等对话同步后再发送')
  const cache=new Map()
  function nearby(p,group,underlined) {
    const {item,id}=underlined ? {item:items.get(underlined),id:underlined} : nearestMessage(items,p)
    const body=item.body
    if (!cache.has(body)) cache.set(body,runs(body))
    const candidates=[]
    for (const run of cache.get(body)) {
      const r=run.rect, dx=gap(p.x,r.left,r.right)
      if (underlined) {
        // Require text above the endpoints and overlapping the actual
        // horizontal interval. A closer line below must never win.
        const drop=p.y-r.bottom
        if (drop < -r.height*.32 || drop > r.height*.86 ||
            r.right<=p.left || r.left>=p.right) continue
        candidates.push({run,cost:Math.abs(drop-2)+dx*.22})
        continue
      }
      const dy=Math.abs(p.y-(r.top+r.bottom)/2)
      if (dy>Math.max(16,r.height*.83) || dx>64) continue
      candidates.push({run,cost:dy+dx*.22})
    }
    candidates.sort((a,b)=>a.cost-b.cost)
    const first=candidates[0]
    const ambiguous=first && candidates.some(c=>c.run.block!==first.run.block && c.cost-first.cost<5)
    const {box}=group
    const onImage=[...body.querySelectorAll('img')].some(img=>{
      const r=img.getBoundingClientRect()
      return r.left<box.right && r.right>box.left && r.top<box.bottom && r.bottom>box.top
    })
    const changed=group.strokes.some(({stroke})=>stroke.messageId===id &&
      stroke.version && stroke.version!==item.sourceVersion)
    const target=!onImage && !changed && first && !ambiguous && sentence(body,first.run,p,item.sourceVersion)
    // The same short decision can appear in several answers or list items.
    // Carry a compact source location instead of uploading surrounding prose.
    let location=''
    if (target?.sourceRef) {
      const line=item.text.slice(0,target.sourceRef.ranges[0][0]).split('\n').length
      const index=[...items.keys()].indexOf(id)+1
      location='第'+index+'条第'+line+'行'
      if (/^\d/.test(target.locator?.label||'')) location+=' · 第'+target.locator.label.replace(/[.)]$/,'')+'项'
    }
    const row=underlined && target?.sourceRef ? first.run.rect : undefined
    return {target:{messageId:id,location,...target},row}
  }
  function lineAnchor(stroke,group) {
    const underline=underlinePoint(stroke)
    if (!underline) return
    const {target,row}=nearby(underline,group,stroke.stroke.messageId)
    return {target,row,underline}
  }
  const groups=groupInk(projected)
  for (const group of groups) {
    const {box,point}=group
    const p=middle(box)
    if (point) p.x=point.x
    // A long connector can cross unrelated paragraphs. Index its ends;
    // a point at the centre of its shaft is not a meaningful citation.
    const connector=group.strokes.map(s=>s.points).find(pts=>{
      const a=pts[0], b=pts.at(-1)
      if (Math.hypot(b.x-a.x,b.y-a.y)<85 || Math.abs(b.y-a.y)<48) return false
      // A long brace or a vertical margin mark must retain the entire
      // passage. Require a distinct, short arrowhead at a shaft endpoint.
      return group.strokes.some(({points})=>{
        if (points===pts || points.length<3) return false
        const r=boxOf(points)
        if (Math.max(r.width,r.height)>48 || Math.min(r.width,r.height)<5) return false
        return [a,b].some(end=>{
          const d=p=>Math.hypot(p.x-end.x,p.y-end.y)
          return d(points[0])>=7 && d(points.at(-1))>=7 && points.some(p=>d(p)<5)
        })
      })
    })
    const anchors=connector ? [connector[0],connector.at(-1)] : [p]
    if (group.strokes.length===1 && group.intent==='image') {
      group.anchor=lineAnchor(group.strokes[0],group)
    }
    group.targets=group.anchor ? [group.anchor.target] : anchors.map(anchor=>nearby(anchor,group).target)
    if (!group.targets[0].sourceRef) group.intent='image'
    group.connector=connector
  }
  // Join nearby handwriting on one baseline without combining independent
  // decisions. Keep all original source ranges for on-demand reading.
  const result=[]
  for (const group of groups) {
    const a=group.box
    const matches=result.filter(other=>{
      const b=other.box
      return group.intent==='image' && other.intent==='image' &&
        group.targets[0].messageId===other.targets[0].messageId &&
        Math.max(a.height,b.height)<70 && Math.abs(middle(a).y-middle(b).y)<15 &&
        Math.max(a.left-b.right,b.left-a.right)<56
    })
    for (const other of matches) {
      group.strokes.push(...other.strokes)
      group.targets.push(...other.targets)
      result.splice(result.indexOf(other),1)
    }
    if (matches.length) group.box=boxOf(group.strokes.flatMap(s=>s.points))
    if (group.strokes.length===1) group.row=group.anchor?.row
    result.push(group)
  }
  // Check arrow tails after grouping the adjacent handwritten words, so
  // the larger combined bounding box can't shift the handwriting baseline.
  const lines=result.filter(g=>g.strokes.length===1 && g.anchor?.row)
    .map(group=>({...group.anchor,group}))
  const used=new Set()
  for (const group of result) {
    if (group.intent!=='image' || group.connector || group.box.width<72) continue
    const leader=horizontalLeader(group.strokes)
    if (!leader) continue
    const {tail,line}=leader
    const id=line.stroke.messageId
    if (group.strokes.some(({stroke})=>stroke.messageId!==id ||
        (stroke.version && stroke.version!==items.get(id).sourceVersion))) continue
    // A lower arrow tail may already touch the underline. Use the same
    // source checks whether or not they were initially grouped together.
    const candidates=lines.filter(other=>!used.has(other.group) && other.target.messageId===id)
    for (const stroke of group.strokes) {
      if (stroke===line) continue
      const anchor=lineAnchor(stroke,group)
      if (anchor?.row) candidates.push({...anchor,group})
    }
    const matches=candidates.filter(({row,underline})=>
      gap(tail.x,underline.left,underline.right)<=14 &&
      tail.y>=row.top-row.height*.6 && tail.y<=row.bottom+3 &&
      underline.y-tail.y>=0 && underline.y-tail.y<=row.height*2)
    if (matches.length!==1) continue
    const {target,row,group:other}=matches[0]
    if (other!==group) {
      group.strokes.push(...other.strokes)
      group.box=boxOf(group.strokes.flatMap(s=>s.points))
      used.add(other)
    }
    group.targets=[target]
    group.row=row
  }
  return result.filter(group=>!used.has(group))
}
