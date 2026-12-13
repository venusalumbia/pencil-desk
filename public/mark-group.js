// One pin for a group, one small badge for each stroke. Coordinates are
// relative to the current layout and deliberately not persisted in the draft.
export function pinLayout(thread, messages) {
  const occupied = []
  const lineBoxes = new Map()
  function lines(id) {
    if (lineBoxes.has(id)) return lineBoxes.get(id)
    const body = messages.get(id)?.body
    const rects = []
    if (body) {
      const walker = document.createTreeWalker(body,NodeFilter.SHOW_TEXT)
      const range = document.createRange()
      while (walker.nextNode()) {
        if (!walker.currentNode.data.trim()) continue
        range.selectNodeContents(walker.currentNode)
        rects.push(...range.getClientRects())
      }
      for (const node of body.querySelectorAll('img,.pd-marker')) rects.push(node.getBoundingClientRect())
    }
    lineBoxes.set(id,rects)
    return rects
  }
  const overlaps = (a,b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
  return (g,id,w,h,mini=false) => {
    const box=g.box, cy=(box.top+box.bottom)/2
    const candidates=[]
    const obstacles=lines(id)
    const near=mini ? 5 : 34
    const vertical = box.height>box.width*2
    if (mini && vertical) {
      for (const y of [box.top-h-5,box.bottom+h+5]) {
        const x=Math.max(thread.left+w+3,Math.min(thread.right-w-3,(box.left+box.right)/2))
        const area={left:x-w-3,right:x+w+3,top:y-h-3,bottom:y+h+3}
        if (area.top>thread.top && area.bottom<thread.bottom &&
            ![...occupied,...obstacles].some(b=>overlaps(b,area))) candidates.push({x,y,area,cost:1})
      }
    }
    for (const dy of [0,-26,26,-52,52]) {
      for (const dx of [near,near+34,near+72,near+125]) {
        for (const side of mini ? [-1,1] : [1,-1]) {
          const edge=side===1 ? box.right : box.left
          const x=Math.max(thread.left+w+3,Math.min(thread.right-w-3,edge+side*(dx+w)))
          const y=Math.max(thread.top+h+3,Math.min(thread.bottom-h-3,cy+dy))
          const area={left:x-w-3,right:x+w+3,top:y-h-3,bottom:y+h+3}
          const cost=dx+Math.abs(dy)*1.4+(occupied.some(b=>overlaps(b,area)) ? 2000 : 0)
            +(obstacles.some(b=>overlaps(b,area)) ? 500 : 0)+(overlaps(box,area) ? 300 : 0)
          candidates.push({x,y,area,cost})
        }
      }
    }
    const best=candidates.reduce((a,b)=>a.cost<=b.cost?a:b)
    occupied.push(best.area)
    const point={x:best.x,y:best.y}
    const distance=p=>Math.hypot(p.x-point.x,p.y-point.y)
    const base=g.shapes.flat().reduce((a,b)=>distance(a)<distance(b)?a:b)
    if (!mini) occupied.push({
      left:Math.min(point.x,base.x),right:Math.max(point.x,base.x),
      top:Math.min(point.y,base.y)-2,bottom:Math.max(point.y,base.y)+2
    })
    return {endpoint:point,leader:[base,point]}
  }
}

// Keep the attachment count independent of the number of strokes. Exact
// text selections never enter the contact sheet.
export async function combinePictures(pictures) {
  const urls=(await Promise.all(pictures)).filter(Boolean)
  if (!urls.length) return {imageUnavailable:true}
  if (urls.length===1) return {image:urls[0],imageUnavailable:urls.length!==pictures.length}
  const images=await Promise.all(urls.map(async url=>{
    const img=new Image()
    img.src=url
    await img.decode()
    return img
  }))
  const width=Math.max(...images.map(i=>i.width))
  const height=images.reduce((n,i)=>n+i.height+8,0)
  const scale=Math.min(1,3800/height)
  const canvas=document.createElement('canvas')
  canvas.width=Math.ceil(width*scale)
  canvas.height=Math.ceil(height*scale)
  const ctx=canvas.getContext('2d')
  ctx.scale(scale,scale)
  ctx.fillStyle='#f3f5ef'
  ctx.fillRect(0,0,width,height)
  let y=0
  for (const img of images) {
    ctx.drawImage(img,0,y)
    y+=img.height+8
  }
  return {image:canvas.toDataURL('image/png'),imageUnavailable:urls.length!==pictures.length}
}
