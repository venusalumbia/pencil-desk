// Keep stroke thickness separate from stroke.width, which records the text
// block's width for reflow. Older saved strokes used a 1.8 px SVG path.
export const thickness = stroke => stroke.penSize ?? 1.8

function paint(ctx,points,size,dx=0,dy=0) {
  ctx.lineWidth=size
  ctx.lineCap='round'
  ctx.lineJoin='round'
  ctx.beginPath()
  ctx.moveTo(points[0].x+dx,points[0].y+dy)
  for (const p of points) ctx.lineTo(p.x+dx,p.y+dy)
  if (points.length===1) ctx.lineTo(points[0].x+dx+.05,points[0].y+dy)
  ctx.stroke()
}

// Each cut is stored relative to the stroke it touched. It follows that
// stroke across reflow and never erases other layers, text, or later ink.
export function paintFreeStroke(ctx,{stroke,points}) {
  ctx.strokeStyle=stroke.color
  paint(ctx,points,thickness(stroke))
  if (!stroke.cuts?.length) return
  ctx.save()
  ctx.globalCompositeOperation='destination-out'
  for (const cut of stroke.cuts) paint(ctx,cut.points,cut.size,points[0].x,points[0].y)
  ctx.restore()
}

// Test only a stroke that passed the geometric hit check. Removing the
// last visible pixel must also remove its draft and any semantic intent.
export function cutStroke(line,bounds,eraser) {
  const {stroke,points}=line
  const whole=eraser.mode==='whole'
  if (whole && !stroke.cuts?.length) return null
  const pad=Math.ceil(thickness(stroke)/2)+2
  const scale=Math.min(2,1536/Math.max(bounds.width,bounds.height))
  const canvas=document.createElement('canvas')
  canvas.width=Math.ceil((bounds.width+2*pad)*scale)
  canvas.height=Math.ceil((bounds.height+2*pad)*scale)
  const ctx=canvas.getContext('2d',{willReadFrequently:true})
  ctx.scale(scale,scale)
  ctx.translate(pad-bounds.left,pad-bounds.top)
  paintFreeStroke(ctx,line)
  const read=()=>ctx.getImageData(0,0,canvas.width,canvas.height).data
  const before=read()
  ctx.globalCompositeOperation='destination-out'
  paint(ctx,eraser.points,eraser.size)
  const after=read()
  let changed=false, visible=false
  for (let i=3;i<before.length;i+=4) {
    if (before[i]-after[i]>4) changed=true
    if (after[i]>8) visible=true
    if (changed && visible) break
  }
  if (!changed) return stroke
  if (!visible || whole) return null
  const cut={size:eraser.size,points:eraser.points.map(p=>({x:p.x-points[0].x,y:p.y-points[0].y}))}
  return {...stroke,cuts:[...(stroke.cuts||[]),cut]}
}
