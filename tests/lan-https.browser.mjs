import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'

test('Mac pairing requests consent once, polls only during setup and offers rollback',async()=>{
  const engines=await import(process.env.PLAYWRIGHT_MODULE||'playwright')
  const engine=process.env.TEST_BROWSER||'chromium'
  const browser=await engines[engine].launch({executablePath:engine==='chromium'?process.env.CHROME_BIN:undefined})
  try{
    const template=await readFile(new URL('../pairing.html',import.meta.url),'utf8')
    const page=await browser.newPage({viewport:{width:560,height:900}})
    page.setDefaultTimeout(3500)
    let state={ip:'10.0.0.2',state:'setup',busy:false}, calls=[]
    await page.route('**/*',async r=>{
      const req=r.request()
      if(req.url().endsWith('/pair'))return r.fulfill({contentType:'text/html',body:template.replace('HTTPS_STATE',JSON.stringify(state))})
      calls.push(req.method())
      if(req.method()==='POST'){
        assert.equal(req.headers()['x-desktop-token'],'DESKTOP_TOKEN')
        const body=req.postDataJSON()
        if(body.action==='enable'){
          assert.equal(body.ip,state.ip)
          assert.ok(body.terms)
          state.busy=true
        }else state={ip:state.ip,state:'off'}
      }else state={...state,busy:false,state:'ready',address:'desk.lancert.dev:8427',expires:'2027-01-01',proxy:true}
      return r.fulfill({json:state})
    })
    const $=s=>page.locator(s)
    await page.goto('http://127.0.0.1:8426/pair')
    assert.equal(await $('#tls-setup').innerText(),'启用安全连接')
    assert.ok(!await $('#tls-disable').isVisible())
    await $('#tls-setup').click()
    assert.ok(await $('#tls-allow').isDisabled())
    assert.deepEqual(calls,[])
    await $('#tls-consent').check()
    await $('#tls-allow').click()
    await $('#tls-status').filter({hasText:'已加密'}).waitFor()
    assert.ok(!await $('#tls-disable').isVisible())
    assert.doesNotMatch(await page.locator('body').innerText(),/恢复 HTTP|代理|证书有效|启用安全连接/)
    await $('#troubleshoot summary').click()
    assert.ok(await $('#tls-disable').isVisible())
    assert.match(await $('#troubleshoot').innerText(),/2027-01-01/)
    assert.match(await $('#troubleshoot').innerText(),/代理/)
    page.once('dialog',dialog=>dialog.dismiss())
    await $('#tls-disable').click()
    assert.ok(await $('#tls-disable').isVisible())
    assert.deepEqual(calls,['POST','GET'])
    page.once('dialog',dialog=>dialog.accept())
    await $('#tls-disable').click()
    await $('#tls-setup').waitFor()
    assert.match(await $('#tls-status').innerText(),/未加密/)
    assert.deepEqual(calls,['POST','GET','POST'])
    state={ip:'10.0.0.3',state:'network',message:'新网络需要确认'}
    await page.reload()
    assert.match(await $('#tls-status').innerText(),/新网络需要确认/)
    assert.ok(await $('#tls-setup').isVisible())
    assert.ok(!await $('#tls-disable').isVisible())
    await $('#troubleshoot summary').click()
    assert.ok(await $('#tls-disable').isVisible())
    assert.deepEqual(calls,['POST','GET','POST'])
  }finally{await browser.close()}
})
