import { combinePictures } from './mark-group.js'

function excerpt(text) {
  if (!text) return ''
  return text.length>68 ? text.slice(0,43)+'…'+text.slice(-22) : text
}

// A visual fallback is generated only for uncertain marks or by explicit
// choice. Send exactly what the user has reviewed, never a new classification.
export function reviewFree(parent,groups,refresh) {
  for (const group of groups) {
    const el=document.createElement('div')
    el.className='review-item free-review'
    const title=document.createElement('strong')
    const menu=document.createElement('select')
    menu.className='free-choice'
    menu.setAttribute('aria-label','标画含义')
    if (group.target?.quote && group.targets.length===1) {
      menu.add(new Option('✓ 采纳','accept'))
      menu.add(new Option('× 不采纳','reject'))
    }
    menu.add(new Option('保留原图','image'))
    menu.value=group.intent
    const wrap=document.createElement('div')
    wrap.className='crop-wrap'
    el.append(title,menu,wrap)
    parent.append(el)
    async function update() {
      group.intent=menu.value
      title.textContent=group.intent==='image' && !group.focused ? '手写 / 涂画' : excerpt(group.target.quote)
      if ((group.intent!=='image' || group.focused) && group.target.location) {
        const label=document.createElement('small')
        label.textContent=group.target.location
        title.append(label)
      }
      wrap.hidden=group.intent!=='image'
      group.ready=wrap.hidden
      refresh()
      if (wrap.hidden) return
      wrap.textContent='正在准备局部原图…'
      try {
        const url=await group.capture()
        if (!url) throw new Error()
        const img=new Image()
        img.alt='将随标画发送的局部原图'
        img.className='free-crop'
        img.src=url
        wrap.replaceChildren(img)
        group.image=url
        group.ready=true
      } catch {
        wrap.textContent='未能生成局部原图，请返回重试。'
      }
      refresh()
    }
    menu.onchange=update
    update()
  }
}

export async function freePayload(n) {
  const captions=[], targets=[], images=[]
  const size=Math.max(1,Math.ceil(n.groups.filter(g=>g.intent==='image').length/12))
  for (const group of n.groups) {
    if (!group.ready) throw new Error('请等待自由标画预览完成')
    const {intent,target}=group
    const quote=excerpt(target.quote)
    const seen=new Set()
    for (const t of group.targets) {
      const key=t.messageId+JSON.stringify(t.sourceRef)
      if (!seen.has(key)) targets.push({...t,intent})
      seen.add(key)
    }
    if (intent==='image') {
      images.push(group.image)
      if (group.focused && target.location) {
        const position=size===1 ? '' : '内第'+((images.length-1)%size+1)+'处'
        captions.push('图'+Math.ceil(images.length/size)+position+' · '+target.location)
      }
    } else {
      captions.push((intent==='accept'?'✓ 采纳':'× 不采纳')+(target.location||'')+'「'+quote+'」')
    }
  }
  // Preserve order and readability within the existing 12-attachment limit.
  let attachments=images
  if (images.length>12) {
    attachments=[]
    for (let i=0;i<images.length;i+=size) {
      const result=await combinePictures(images.slice(i,i+size))
      if (!result.image || result.imageUnavailable) throw new Error('标画拼图失败，请返回重试')
      attachments.push(result.image)
    }
  }
  const hint=images.length?'（请结合局部图中的笔迹、原文和指向理解意见，不确定请询问）':''
  return {id:n.id,index:n.index,freeInk:true,targets,images:attachments,
    text:'自由标画'+hint+'\n'+captions.join('\n')}
}
