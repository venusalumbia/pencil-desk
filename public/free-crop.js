import { paintFreeStroke } from './free-paint.js'
// Draw only the text and images intersecting an ink region. Measuring
// rendered ranges avoids cloning an entire long conversation per crop.
function intersects(a,b) {
  return a.left<b.right && a.right>b.left && a.top<b.bottom && a.bottom>b.top
}

function drawText(ctx,body,area,connector,row) {
  // Suppress neighbouring rows of print, never clip the actual handwriting.
  const offRow=y=>row && (y<row.top || y>row.bottom)
  const walker=document.createTreeWalker(body,NodeFilter.SHOW_TEXT)
  const range=document.createRange()
  while (walker.nextNode()) {
    const node=walker.currentNode
    if (!node.data.trim()) continue
    range.selectNodeContents(node)
    if (!intersects(range.getBoundingClientRect(),area)) continue
    const css=getComputedStyle(node.parentElement)
    ctx.font=[css.fontStyle,css.fontWeight,css.fontSize,css.fontFamily].join(' ')
    ctx.fillStyle=css.color
    // Split a wrapped range only when necessary, keeping inline markup.
    function render(start,end) {
      range.setStart(node,start)
      range.setEnd(node,end)
      const rect=range.getBoundingClientRect()
      if (!intersects(rect,area)) return
      if (end-start>1 && range.getClientRects().length>1) {
        let mid=(start+end)>>1
        if (/[\uDC00-\uDFFF]/.test(node.data[mid])) mid++
        if (mid<end) {
          render(start,mid)
          render(mid,end)
          return
        }
      }
      const y=(rect.top+rect.bottom)/2
      if (offRow(y) || y<area.top+5 || y>area.bottom-5) return
      if (connector && Math.abs(connector.at(-1).y-connector[0].y)>95 &&
          Math.min(Math.abs(y-connector[0].y),Math.abs(y-connector.at(-1).y))>36) return
      const str=node.data.slice(start,end)
      if (rect.width) ctx.fillText(str,rect.left,y,rect.width)
    }
    render(0,node.length)
  }
  for (const marker of body.querySelectorAll('.pd-marker')) {
    const r=marker.getBoundingClientRect()
    if (!intersects(r,area) || offRow((r.top+r.bottom)/2)) continue
    const css=getComputedStyle(marker)
    ctx.font=css.fontSize+' '+css.fontFamily
    ctx.fillStyle=css.color
    ctx.fillText(marker.dataset.label,r.left,(r.top+r.bottom)/2)
  }
}

export function renderRegion(items,group) {
  const {box,strokes,connector,row}=group
  const margin=box.width>250 ? 56 : 80
  const left=Math.floor(box.left-margin), top=Math.floor(Math.min(box.top-16,row ? row.top-4 : Infinity))
  const right=Math.ceil(box.right+margin), bottom=Math.ceil(box.bottom+16)
  const area={left,top,right,bottom}
  const width=right-left,height=bottom-top
  const scale=Math.min(2,1500/Math.max(width,height))
  const canvas=document.createElement('canvas')
  canvas.width=Math.ceil(width*scale)
  canvas.height=Math.ceil(height*scale)
  const ctx=canvas.getContext('2d')
  ctx.fillStyle='white'
  ctx.fillRect(0,0,canvas.width,canvas.height)
  ctx.scale(scale,scale)
  ctx.translate(-left,-top)
  ctx.textBaseline='middle'
  for (const {body} of items.values()) {
    if (!intersects(body.getBoundingClientRect(),area)) continue
    for (const img of body.querySelectorAll('img')) {
      const r=img.getBoundingClientRect()
      if (!intersects(r,area)) continue
      if (!img.complete || !img.naturalWidth) throw new Error('图片未加载')
      ctx.drawImage(img,r.left,r.top,r.width,r.height)
    }
    ctx.globalAlpha=.68
    drawText(ctx,body,area,connector,row)
    ctx.globalAlpha=1
  }
  let isolated
  for (const line of strokes) {
    if (!line.stroke.cuts?.length) {
      paintFreeStroke(ctx,line)
      continue
    }
    if (!isolated) {
      const tmp=document.createElement('canvas')
      tmp.width=canvas.width
      tmp.height=canvas.height
      isolated=tmp.getContext('2d')
    }
    isolated.resetTransform()
    isolated.clearRect(0,0,canvas.width,canvas.height)
    isolated.setTransform(ctx.getTransform())
    paintFreeStroke(isolated,line)
    ctx.save()
    ctx.resetTransform()
    ctx.drawImage(isolated.canvas,0,0)
    ctx.restore()
  }
  return canvas.toDataURL('image/png')
}
