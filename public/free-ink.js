// All distances are in CSS pixels, independent of the iPad's screen scale.
export function boxOf(points) {
  let left=Infinity, right=-Infinity, top=Infinity, bottom=-Infinity
  for (const {x,y} of points) {
    left=Math.min(left,x); right=Math.max(right,x)
    top=Math.min(top,y); bottom=Math.max(bottom,y)
  }
  return {left,right,top,bottom,width:right-left,height:bottom-top}
}
const dist = (a,b) => Math.hypot(a.x-b.x,a.y-b.y)
function toSegment(p,a,b) {
  const x=b.x-a.x, y=b.y-a.y
  const t=Math.max(0,Math.min(1,((p.x-a.x)*x+(p.y-a.y)*y)/(x*x+y*y||1)))
  return Math.hypot(p.x-a.x-t*x,p.y-a.y-t*y)
}
function crossing(a,b,c,d) {
  const x=b.x-a.x, y=b.y-a.y, u=d.x-c.x, v=d.y-c.y
  const det=x*v-y*u
  if (!det) return
  const t=((c.x-a.x)*v-(c.y-a.y)*u)/det
  const s=((c.x-a.x)*y-(c.y-a.y)*x)/det
  if (t>=0 && t<=1 && s>=0 && s<=1) return {t,s,x:a.x+t*x,y:a.y+t*y}
}

export function touchesInk(first,second,radius) {
  for (let i=0;i<first.length;i++) {
    const a=first[Math.max(0,i-1)], b=first[i]
    for (let j=0;j<second.length;j++) {
      const c=second[Math.max(0,j-1)], d=second[j]
      if (crossing(a,b,c,d) || toSegment(b,c,d)<=radius || toSegment(d,a,b)<=radius) return true
    }
  }
  return false
}

function straight(points) {
  const a=points[0], b=points.at(-1), size=dist(a,b)
  let travel=0
  for (let i=1;i<points.length;i++) {
    if (toSegment(points[i],a,b)>Math.max(2.4,size*.17)) return false
    travel+=dist(points[i],points[i-1])
  }
  return travel<=size*1.32
}
function check(points) {
  let a=points[0], b=points.at(-1)
  if (a.x>b.x) return check([...points].reverse())
  const tip=points.reduce((p,q)=>p.y>=q.y?p:q)
  const left=dist(a,tip), right=dist(b,tip)
  if (tip.x-a.x<3 || b.x-tip.x<5 || tip.y-a.y<4 || a.y-b.y<3 ||
      left<6 || right<1.22*left || right>5.5*left || b.x-a.x>4*(tip.y-b.y)) return
  const i=points.indexOf(tip)
  if (straight(points.slice(0,i+1)) && straight(points.slice(i))) return tip
}
function cross(first,second) {
  if (!straight(first) || !straight(second)) return
  const a=first[0], b=first.at(-1), c=second[0], d=second.at(-1)
  const slope=(p,q)=>(p.y-q.y)/(p.x-q.x)
  const m=slope(a,b), n=slope(c,d)
  if (m*n>=0 || Math.min(Math.abs(m),Math.abs(n))<.38 || Math.max(Math.abs(m),Math.abs(n))>2.6) return
  const p=crossing(a,b,c,d), ratio=dist(a,b)/dist(c,d)
  if (p && ratio>.45 && ratio<2.2 && Math.max(Math.abs(p.t-.5),Math.abs(p.s-.5))<.31) return p
}

function gaps(a,b) {
  return [Math.max(0,a.left-b.right,b.left-a.right),Math.max(0,a.top-b.bottom,b.top-a.bottom)]
}

// Form connected components from the entire draft, not from pen-up timers.
// A connector added later can link two previously separate groups.
export function groupInk(strokes) {
  const groups=[]
  for (const stroke of strokes) {
    const box=boxOf(stroke.points)
    const group={strokes:[stroke],boxes:[box]}
    for (let i=groups.length-1;i>=0;i--) {
      const other=groups[i]
      const near=other.boxes.some((b,j)=>{
        const [dx,dy]=gaps(box,b)
        if (dx>23 || dy>9) return false
        if (Math.max(b.width,b.height,box.width,box.height)>72) {
          return touchesInk(stroke.points,other.strokes[j].points,18)
        }
        // Keep independent marks on adjacent lines apart, but include
        // neighbours on the same baseline (such as both sides of 2 × 3).
        return dy<=5 || (dy<=9 && (Math.min(box.height,b.height)<9 || dx>0))
      })
      if (!near) continue
      group.strokes.push(...other.strokes)
      group.boxes.push(...other.boxes)
      groups.splice(i,1)
    }
    groups.push(group)
  }
  const result=groups.map(({strokes})=>{
    const box=boxOf(strokes.flatMap(s=>s.points))
    const [a,b]=strokes
    const size=Math.max(box.width,box.height)
    let point, intent='image'
    // A partly erased check or cross no longer has its original meaning.
    if (!strokes.some(s=>s.stroke?.cuts?.length) && Math.min(box.width,box.height)>=10 && size<=112) {
      if (strokes.length===1 && (point=check(a.points))) intent='accept'
      if (strokes.length===2 && (point=cross(a.points,b.points))) intent='reject'
    }
    return {strokes,box,point,intent}
  }).sort((a,b)=>a.box.top-b.box.top || a.box.left-b.box.left)
  // A spaced equation can form three distinct clusters. A symbol on
  // the same baseline as handwriting must keep the surrounding context.
  for (const group of result) {
    if (group.intent==='image') continue
    const a=group.box
    for (const other of result) {
      if (other===group || other.intent!=='image') continue
      const b=other.box
      if (Math.abs((a.top+a.bottom-b.top-b.bottom)/2)<15 &&
          Math.max(a.left-b.right,b.left-a.right)<56 && b.height<70) {
        group.intent='image'
        break
      }
    }
  }
  return result
}

// A wavy underline may dip into the next line. Its endpoints are more
// stable than the bounding-box centre. Ignore loops and short handwriting.
export function underlinePoint(line) {
  if (line.stroke.cuts?.length) return
  const pts=line.points, a=pts[0], b=pts.at(-1)
  const width=Math.abs(b.x-a.x)
  if (width<36 || Math.abs(a.y-b.y)>Math.min(14,width*.25)) return
  const box=boxOf(pts)
  if (box.height>Math.min(25,width*.3) || width<box.width*.88) return
  let travel=0
  for (let i=1;i<pts.length;i++) travel+=dist(pts[i-1],pts[i])
  if (travel>width*1.55) return
  return {x:(a.x+b.x)/2,y:(a.y+b.y)/2,left:box.left,right:box.right}
}

// Recognise a sideways leader by the shape and orientation of its head.
// The V may be a separate stroke and needn't touch the shaft exactly.
export function horizontalLeader(lines) {
  if (lines.length<2) return
  for (const line of lines) {
    const pts=line.points, a=pts[0], b=pts.at(-1)
    const width=Math.abs(a.x-b.x)
    if (line.stroke.cuts?.length || width<72 || Math.abs(a.y-b.y)>width*.35) continue
    const box=boxOf(pts)
    if (width<box.width*.9 || box.height>width*.4) continue
    for (const end of [a,b]) {
      const tail=end===a?b:a
      const dir=Math.sign(end.x-tail.x)
      for (const head of lines) {
        if (head===line || head.stroke.messageId!==line.stroke.messageId ||
            head.stroke.cuts?.length || head.points.length<3) continue
        const start=head.points[0], finish=head.points.at(-1)
        if (dist(start,end)>52 || dist(finish,end)>52) continue
        const tip=head.points.reduce((best,p)=>dir*(p.x-best.x)>0?p:best)
        if (dist(tip,end)>18 || (start.y-tip.y)*(finish.y-tip.y)>=0) continue
        if (Math.min(dir*(tip.x-start.x),dir*(tip.x-finish.x))<6 ||
            Math.abs(start.y-finish.y)<10) continue
        return {tail,tip,line}
      }
    }
  }
}
