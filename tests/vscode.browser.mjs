import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {fileURLToPath} from 'node:url'
import {mkdir} from 'node:fs/promises'

test('paired iPad selects VS Code by project, persists drafts and sends only to the chosen thread',async()=>{
  const engine=process.env.TEST_BROWSER||'chromium'
  const engines=await import(process.env.PLAYWRIGHT_MODULE||'playwright')
  const host=spawn('python3',['-B',fileURLToPath(new URL('./switch_fixture.py',import.meta.url))],{stdio:['pipe','pipe','inherit']})
  const lines=createInterface({input:host.stdout})[Symbol.asyncIterator]()
  let browser
  try {
    const {port,code,c}=JSON.parse((await lines.next()).value)
    browser=await engines[engine].launch({executablePath:engine==='chromium'?process.env.CHROME_BIN:undefined})
    const pad=await browser.newPage({viewport:{width:1120,height:794},hasTouch:true,isMobile:true})
    pad.setDefaultTimeout(4200)
    const errors=[],requests=[]
    pad.on('pageerror',e=>errors.push(e.message))
    pad.on('request',r=>{if (r.url().includes('/api/vscode/')) requests.push(r.url())})
    const $=s=>pad.locator(s)
    const shot=async s=>{
      const dir=process.env.E2E_SHOT_DIR
      if(!dir)return
      await mkdir(dir,{recursive:true})
      await pad.screenshot({path:dir+'/'+engine+'-vs-'+s+'.png'})
    }
    const on=async name=>{
      await pad.waitForFunction(name=>document.querySelector('#thread-title').textContent===name,name)
      await pad.waitForFunction(()=>!document.querySelector('[aria-busy="true"]'))
    }
    const open=async()=>{
      await $('#choose-thread').tap()
      await $('#choose-vscode').tap()
    }
    await pad.goto('http://127.0.0.1:'+port+'/#pair='+code)
    await on('对话 A')
    await $('#preferences-open').tap()
    await $('[data-pref=vscode]').tap()
    await $('#pref-vscode').tap()
    await $('#pref-close').tap()
    assert.equal(requests.length,0)
    await $('#round-summary').tap()
    await $('#summary-text').fill('A 独有的想法')
    await $('#close-summary').tap()
    await $('#choose-thread').tap()
    await shot('menu')
    await pad.touchscreen.tap(965,575)
    assert.equal(await $('#thread-picker').isVisible(),false)
    assert.equal(requests.length,0)
    await open()
    await $('.vs-thread').first().waitFor()
    assert.equal(await $('.vs-thread').count(),3)
    assert.equal(await $('.vs-project').count(),2)
    assert.notEqual(await pad.evaluate(()=>document.activeElement.id),'vs-search')
    await shot('list')
    await $('#vs-search').fill('模型')
    assert.equal(await $('.vs-thread').count(),1)
    await $('#vs-search').fill('标题')
    await $('.vs-thread').first().tap()
    await on('首页导航与标题排版')
    assert.match(await $('#thread-project').innerText(),/VS Code.*网站改版/)
    await $('#round-summary').tap()
    assert.equal(await $('#summary-text').inputValue(),'')
    await $('#summary-text').fill('C 独有的想法')
    await $('#close-summary').tap()
    await open()
    await $('.vs-thread[aria-current=true]').waitFor()
    await shot('current')
    await $('.vs-thread').filter({hasText:'移动端留白'}).tap()
    await on('移动端留白')
    await $('#round-summary').tap()
    assert.equal(await $('#summary-text').inputValue(),'')
    await $('#close-summary').tap()
    await open()
    await $('.vs-thread').filter({hasText:'首页导航'}).tap()
    await on('首页导航与标题排版')
    await pad.reload()
    await on('首页导航与标题排版')
    await $('#round-summary').tap()
    assert.equal(await $('#summary-text').inputValue(),'C 独有的想法')
    await $('#close-summary').tap()
    await $('#mode').tap()
    await $('#mark-tools [data-tool=auto]').tap()
    const r=await $('.pd-message-body strong').boundingBox()
    for(let i=0;i<=24;i++){
      const angle=i*Math.PI/12
      await pad.mouse.move(r.x+r.width/2+(r.width/2+2)*Math.cos(angle),r.y+r.height/2+(r.height/2+2)*Math.sin(angle))
      if(!i)await pad.mouse.down()
    }
    await pad.mouse.up()
    await open()
    await $('.vs-thread').filter({hasText:'移动端'}).tap()
    await pad.getByText(/请先创建批注或撤回/).first().waitFor()
    await on('首页导航与标题排版')
    await $('#create-note').tap()
    if(await $('#start-typing').isVisible())await $('#start-typing').tap()
    await $('#comment').fill('这里改成左对齐')
    await $('#fold').tap()
    await $('#mode').tap()
    await $('#send-main').tap()
    assert.match(await $('#review-destination').innerText(),/网站改版.*首页导航与标题排版/)
    const sent=pad.waitForResponse(r=>r.url().includes('/api/jobs')&&r.request().method()==='POST')
    await $('#confirm-review').tap()
    const response=await sent
    assert.equal(response.status(),202)
    assert.deepEqual(response.request().postDataJSON().accelerators,['vscode'])
    assert.equal(response.request().postDataJSON().threadId,c)
    assert.equal(response.url().split('thread=')[1],c)
    await pad.waitForFunction(()=>!document.querySelector('#review').open)
    await pad.getByTitle('直连 · 已入队').first().waitFor({state:'attached'})
    await pad.setViewportSize({width:820,height:1120})
    await open()
    await $('.vs-thread').first().waitFor()
    await shot('narrow')
    await pad.route('**/api/vscode/select**',route=>route.fulfill({status:409,json:{error:'列表已过期，保留原页'}}))
    await $('.vs-thread').filter({hasText:'比较'}).tap()
    await pad.getByText('列表已过期，保留原页').waitFor()
    await on('首页导航与标题排版')
    await pad.unroute('**/api/vscode/select**')
    await $('#refresh-thread').tap()
    await on('对话 A')
    assert.equal(await $('#thread-project').isVisible(),false)
    await $('#round-summary').tap()
    assert.equal(await $('#summary-text').inputValue(),'A 独有的想法')
    await $('#close-summary').tap()
    await pad.route('**/api/vscode/list**',r=>r.fulfill({json:{rows:[],more:null}}))
    await open()
    await $('#vs-status').filter({hasText:'本地对话'}).waitFor()
    await pad.unroute('**/api/vscode/list**')
    await $('#vs-reload').tap()
    await $('.vs-thread').first().waitFor()
    await pad.setViewportSize({width:390,height:760})
    await shot('phone')
    assert.ok(await $('#thread-picker').evaluate(p=>p.getBoundingClientRect().right<=innerWidth))
    assert.ok(await $('.top').evaluate(p=>p.scrollWidth<=p.clientWidth))
    await $('#picker-close').tap()
    await $('#choose-thread').tap()
    await $('#choose-desktop').tap()
    await on('对话 A')
    // Loading another page must not read a chat or allow an older result to
    // replace the menu on a later visit. Render all metadata as plain text.
    let slow
    await pad.route('**/api/vscode/list**',async route=>{
      const body=route.request().postDataJSON()
      if (body.more==='slow') {
        slow=route
        return
      }
      await route.fulfill({json:{more:'slow',rows:[
        {key:'1',choice:'abc',projectKey:'p1',project:'demo',parent:'one',title:'<img src=x>',updatedAt:2},
        {key:'2',choice:'def',projectKey:'p2',project:'demo',parent:'two',title:'名称重复',updatedAt:2}
      ]}})
    })
    await open()
    await $('#vs-more').waitFor()
    assert.deepEqual(await $('.vs-project').allTextContents(),['one / demo','two / demo'])
    assert.equal(await $('#vs-list img').count(),0)
    const pending=pad.waitForRequest(r=>r.url().includes('vscode/list')&&r.postDataJSON()?.more==='slow')
    await $('#vs-more').tap()
    await pending
    await $('#picker-back').tap()
    await $('#choose-vscode').tap()
    await $('#vs-more').waitFor()
    const received=pad.waitForResponse(r=>r.url().includes('vscode/list')&&r.request().postDataJSON()?.more==='slow')
    await slow.fulfill({json:{rows:[{key:'3',choice:'late',projectKey:'p1',project:'demo',title:'旧回复'}]}})
    await received
    await pad.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))))
    assert.equal(await $('.vs-thread').count(),2)
    await $('#picker-close').tap()
    await on('对话 A')
    assert.deepEqual(errors,[])
  } finally {
    if(browser)await browser.close()
    host.stdin.end()
  }
})
