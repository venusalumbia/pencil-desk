import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {once} from 'node:events'
import {fileURLToPath} from 'node:url'
import {mkdir} from 'node:fs/promises'

test('paired iPad marks and attaches without sending, scopes to one thread and archives after Mac submit',async()=>{
  const engines=await import(process.env.PLAYWRIGHT_MODULE || 'playwright')
  const engine=process.env.TEST_BROWSER || 'chromium'
  const host=spawn('python3',['-B',fileURLToPath(new URL('./switch_fixture.py',import.meta.url))],{stdio:['pipe','pipe','inherit']})
  const lines=createInterface({input:host.stdout})[Symbol.asyncIterator]()
  const command=async name=>{
    host.stdin.write(name+'\n')
    const answer=name==='send' ? JSON.parse((await lines.next()).value) : null
    assert.equal((await lines.next()).value,'ready')
    return answer
  }
  let browser
  try {
    const {port,a,code}=JSON.parse((await lines.next()).value)
    browser=await engines[engine].launch({executablePath:engine==='chromium'?process.env.CHROME_BIN:undefined})
    const pad=await browser.newPage({viewport:{width:1100,height:810},hasTouch:true,isMobile:true})
    pad.setDefaultTimeout(5400)
    const errors=[], submits=[]
    pad.on('pageerror',e=>errors.push(e.message))
    pad.on('request',r=>{if(r.method()==='POST' && r.url().includes('api/jobs'))submits.push(r.postData())})
    const $=s=>pad.locator(s)
    const shot=async name=>{
      const dir=process.env.E2E_SHOT_DIR
      if(!dir)return
      await mkdir(dir,{recursive:true})
      await pad.screenshot({path:dir+'/'+engine+'-collab-'+name+'.png'})
    }
    const control=$('#dual')
    const on=async name=>{
      await pad.waitForFunction(v=>document.querySelector('#thread-title').textContent==='对话 '+v,name)
      await pad.waitForFunction(()=>!document.querySelector('[aria-busy="true"]'))
    }
    const send=$('#send-main')
    const refresh=$('#refresh-thread')
    const ready=()=>pad.getByText(/已就绪，等待 Mac/).first().waitFor()
    await pad.goto('http://127.0.0.1:'+port+'/#pair='+code)
    await on('A')
    assert.equal(await control.isVisible(),false)
    await $('#preferences-open').tap()
    await $('#create-voice').tap()
    await $('#pin-keyboard').tap()
    await $('[data-pref=dual]').tap()
    await $('#pref-dual').tap()
    await $('#pref-close').tap()
    assert.equal(await control.count(),1)
    assert.equal(await control.getAttribute('aria-checked'),'false')
    await control.tap()
    await $('#collab-setup[open]').waitFor()
    await shot('setup')
    await command('review')
    await $('#check-hook').tap()
    await $('#gesture-help').waitFor()
    assert.equal(await $('#round-summary').isVisible(),false)
    await $('#mark-tools [data-tool=auto]').tap()
    const r=await $('.pd-message-body strong').boundingBox()
    for(let i=0;i<=24;i++){
      const angle=i*Math.PI/12
      await pad.mouse.move(r.x+r.width/2+(r.width/2+2)*Math.cos(angle),r.y+r.height/2+(r.height/2+2)*Math.sin(angle))
      if (!i) await pad.mouse.down()
    }
    await pad.mouse.up()
    await $('#create-note').tap()
    assert.equal(await $('#editor').isVisible(),false)
    assert.match(await send.textContent(),/交给 Mac.*1/)
    await $('.draft-group .railitem').first().tap()
    assert.equal(await $('#comment').isVisible(),false)
    await $('#question-kind').tap()
    assert.equal(await $('#comment').isVisible(),true)
    await $('#normal-kind').tap()
    await $('#fold').tap()
    await shot('mark')
    await $('#sketch-tab').tap()
    const canvas=$('#sketch-drawing canvas.dw-ink')
    const rect=await canvas.boundingBox()
    await pad.mouse.move(rect.x+60,rect.y+50)
    await pad.mouse.down()
    await pad.mouse.move(rect.x+150,rect.y+90,{steps:8})
    await pad.mouse.up()
    assert.match(await $('#attach-sketch').textContent(),/加入本轮.*2/)
    await $('#attach-sketch').tap()
    assert.equal(await $('#editor').isVisible(),false)
    await command('busy')
    await send.tap()
    await pad.getByText(/还有消息在排队/).first().waitFor()
    await command('idle')
    await send.tap()
    await ready()
    assert.deepEqual(submits,[])
    await shot('ready')
    await $('#mode').tap()
    assert.equal(await $('#review-list .review-item').count(),2)
    await $('#cancel-review').tap()
    await send.tap()
    await $('#gesture-help').waitFor()
    assert.equal(await $('.draft-group .railitem').count(),2)
    assert.equal(await command('send'),null)
    await send.tap()
    await ready()
    await pad.reload()
    await on('A')
    await ready()
    await command('B')
    await refresh.tap()
    await on('B')
    assert.equal(await $('#note-count').innerText(),'0')
    assert.equal(await command('send'),null)
    await command('A')
    await refresh.tap()
    await on('A')
    await ready()
    const extra=(await command('send')).hookSpecificOutput.additionalContext
    assert.match(extra,/标注对象/)
    assert.match(extra,/\.png/)
    assert.ok(extra.includes(a))
    await pad.getByText(/本轮已发送/).first().waitFor()
    await send.tap()
    await $('#gesture-help').waitFor()
    assert.equal(await $('.draft-group .railitem').count(),0)
    assert.match(await $('.draft-group h4').textContent(),/第 2 轮/)
    await $('#mark-tools button[data-tool=free]').tap()
    const word=await $('.pd-message-body strong').boundingBox()
    await pad.mouse.move(word.x,word.y+word.height)
    await pad.mouse.down()
    await pad.mouse.move(word.x+word.width,word.y+word.height+5,{steps:7})
    await pad.mouse.up()
    await $('.pd-free-stroke').first().waitFor({state:'attached'})
    await send.tap()
    await $('#review[open]').waitFor()
    await $('#confirm-review').tap()
    await ready()
    const free=(await command('send')).hookSpecificOutput.additionalContext
    assert.match(free,/自由标画/)
    assert.doesNotMatch(free,/批注 1/)
    await pad.getByText(/本轮已发送/).first().waitFor()
    await control.tap()
    assert.equal(await $('#round-summary').isVisible(),true)
    for(const width of [820,650,390,320]){
      await pad.setViewportSize({width,height:930})
      await pad.waitForTimeout(100)
      await shot('width-'+width)
      for(const bar of ['.top','.workbar']){
        const ok=await $(bar).evaluate(el=>el.scrollWidth<=el.clientWidth+1)
        assert.equal(ok,true,width+' '+bar)
      }
    }
    assert.deepEqual(submits,[])
    assert.deepEqual(errors,[])
  }finally{
    host.stdin.end()
    if(host.exitCode===null)await once(host,'exit')
    await browser?.close()
  }
})
