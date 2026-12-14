import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {fileURLToPath} from 'node:url'
import {once} from 'node:events'

test('preferences persist, cover both host states, and never start an integration',async()=>{
  const engines=await import(process.env.PLAYWRIGHT_MODULE || 'playwright')
  const engine=process.env.TEST_BROWSER || 'chromium'
  const host=spawn('python3',['-B',fileURLToPath(new URL('./switch_fixture.py',import.meta.url))],{stdio:['pipe','pipe','inherit']})
  const lines=createInterface({input:host.stdout})[Symbol.asyncIterator]()
  let browser
  try {
    const {port,code}=JSON.parse((await lines.next()).value)
    browser=await engines[engine].launch({executablePath:engine==='chromium'?process.env.CHROME_BIN:undefined})
    const pad=await browser.newPage({viewport:{width:1024,height:768},hasTouch:true,isMobile:true})
    pad.setDefaultTimeout(4800)
    const errors=[],calls=[]
    pad.on('pageerror',err=>errors.push(String(err)))
    pad.on('request',r=>calls.push(r.url()))
    const $=s=>pad.locator(s)
    const tap=async s=>$(s).tap()
    const ready=()=>pad.waitForFunction(()=>document.querySelector('#thread-title').textContent==='对话 A')
    await pad.goto('http://127.0.0.1:'+port+'/#pair='+code)
    await ready()
    assert.ok(!calls.some(u=>u.includes('compatibility')))
    await tap('#mode')
    assert.ok(await $('#auto-expand').isChecked())
    await tap('#auto-expand')
    await tap('#mode')
    await tap('#preferences-open')
    assert.equal(await $('#preferences').getByText('创建后展开批注').count(),0)
    assert.equal(await $('#preferences [data-pane=notes] input').count(),1)
    assert.ok(await $('#preferences nav').getByText('实验性功能').isVisible())
    assert.ok(await pad.getByRole('switch',{name:'显示操作提示'}).isChecked())
    await tap('#pref-close')
    // Honor a pre-upgrade preference until the user changes it.
    await pad.evaluate(()=>localStorage.setItem('pencil.lineHint','off'))
    await tap('#preferences-open')
    assert.equal(await $('#pref-hint').isChecked(),false)
    await tap('#pref-hint')
    assert.equal(await pad.evaluate(()=>localStorage.getItem('pencil.operationHints')),'on')
    await tap('#pref-hint')
    await tap('[data-pref=desktop]')
    assert.equal(await $('#pref-desktop').isChecked(),false)
    await tap('#pref-desktop')
    await tap('[data-pref=vscode]')
    assert.equal(await $('#pref-vscode').isChecked(),false)
    await tap('[data-pref=dual]')
    assert.equal(await $('#pref-dual').isChecked(),false)
    await tap('#inspect-hook')
    await pad.getByText(/请在 Mac 上审核/).waitFor()
    await pad.waitForTimeout(200)
    if (process.env.E2E_SHOT_DIR) await pad.screenshot({path:process.env.E2E_SHOT_DIR+'/settings.png'})
    await tap('[data-pane=dual] .pref-revert')
    assert.ok(await $('#pref-content').evaluate(n=>n.scrollHeight-n.clientHeight-n.scrollTop<2))
    await tap('#pref-close')
    await pad.reload()
    await ready()
    await tap('#mode')
    assert.equal(await $('#auto-expand').isChecked(),false)
    await tap('[data-tool=line]')
    assert.equal(await $('#line-hint').isVisible(),false)
    await tap('#auto-expand')
    await pad.route('**/api/compatibility**',r=>r.fulfill({json:{desktop:{version:'new',allowed:false},vscode:{version:'new',allowed:false}}}))
    await tap('#preferences-open')
    assert.equal(await $('#pref-hint').isChecked(),false)
    assert.ok(await $('#auto-expand').isChecked())
    await tap('[data-pref=desktop]')
    await pad.getByText(/new · 加速暂停/).first().waitFor()
    assert.ok(await $('#pref-desktop').isChecked())
    await tap('#pref-desktop')
    assert.ok(await $('#pref-desktop').isDisabled())
    for (const width of [820,390,320]){
      await pad.setViewportSize({width,height:700})
      for (const name of ['notes','desktop','vscode','dual']){
        await tap('[data-pref='+name+']')
        assert.ok(await $('#pref-content').evaluate(n=>n.scrollWidth<=n.clientWidth+1))
        assert.ok(await $('#preferences').evaluate(n=>n.scrollWidth<=n.clientWidth+1 && n.scrollHeight<=n.clientHeight+1))
      }
    }
    await tap('#pref-close')
    await pad.goto('http://127.0.0.1:'+port+'/pair')
    await tap('#acceleration > summary')
    await pad.getByText(/版本匹配/).waitFor()
    assert.ok(await $('#launch').isEnabled())
    assert.ok(!calls.some(u=>u.includes('/desktop/start')))
    assert.deepEqual(errors,[])
  } finally {
    await browser?.close()
    host.stdin.end()
    if(host.exitCode===null)await once(host,'exit')
  }
})
