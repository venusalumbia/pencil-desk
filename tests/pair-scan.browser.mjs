// Use the Mac encoder and a private loopback workspace. No camera or real session.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawn,execFileSync} from 'node:child_process'
import {createInterface} from 'node:readline'
import {fileURLToPath} from 'node:url'
import {once} from 'node:events'

const desk=fileURLToPath(new URL('../',import.meta.url))
function svg(url) {
  return execFileSync('python3',['-B','-c','import server,sys;print(server.qr_svg(sys.stdin.read()))'],
    {cwd:desk,input:url,encoding:'utf8'})
}
test('pair from real QR pixels; reject foreign and expired codes, retry and close camera',async()=>{
  const engines=await import(process.env.PLAYWRIGHT_MODULE||'playwright')
  const engine=process.env.TEST_BROWSER||'chromium'
  const host=spawn('python3',['-B','tests/switch_fixture.py'],{cwd:desk,stdio:['pipe','pipe','inherit']})
  let browser
  try {
    const lines=createInterface({input:host.stdout})[Symbol.asyncIterator]()
    const {port,code}=JSON.parse((await lines.next()).value)
    const base='http://127.0.0.1:'+port
    browser=await engines[engine].launch({executablePath:engine==='chromium'?process.env.CHROME_BIN:undefined})
    const page=await browser.newPage({viewport:{width:1024,height:768},hasTouch:true,isMobile:true})
    page.setDefaultTimeout(5400)
    const errors=[],pairs=[],urls=[]
    page.on('pageerror',e=>errors.push(e.message))
    page.on('request',req=>{
      urls.push(req.url())
      if(req.url().includes('/api/pair'))pairs.push(req.postDataJSON())
    })
    await page.addInitScript(()=>{
      window.cameras=[]
      Object.defineProperty(window,'BarcodeDetector',{value:undefined})
      Object.defineProperty(navigator,'mediaDevices',{value:{getUserMedia:async opts=>{
        window.cameras.push(opts)
        if(window.delayPermission)return new Promise(resolve=>{
          window.permit=()=>resolve({getTracks:()=>[{stop(){window.stopped=true}}]})
        })
        if(!window.frame)throw new DOMException('test denial','NotAllowedError')
        const canvas=window.frame
        const stream=canvas.captureStream(10)
        window.track=stream.getVideoTracks()[0]
        const id=setInterval(()=>{
          canvas.getContext('2d').drawImage(canvas,0,0)
          if(track.readyState==='ended')clearInterval(id)
        },80)
        return stream
      }}})
    })
    const $=s=>page.locator(s)
    await page.goto(base+'/')
    await $('#gate').waitFor()
    assert.equal(await page.evaluate(()=>cameras.length),0)
    assert.ok(!urls.some(u=>u.includes('jsqr')))
    assert.ok(await $('#gate-scan').isVisible(),'unpaired page needs scan entry')
    await $('#gate-scan').tap()
    await $('#scan-status').filter({hasText:'权限'}).waitFor()
    assert.equal(await page.evaluate(()=>cameras[0].audio),false)
    assert.equal(await page.evaluate(()=>cameras[0].video.facingMode.ideal),'environment')
    // The iPad photo picker can temporarily hide Safari.
    const hidden=async value=>page.evaluate(v=>{
      Object.defineProperty(document,'hidden',{configurable:true,value:v})
      document.dispatchEvent(new Event('visibilitychange'))
    },value)
    const picker=page.waitForEvent('filechooser')
    await $('#scan-pick').tap()
    await picker
    await hidden(true)
    await hidden(false)
    assert.ok(await $('#scan').isVisible(),'the photo picker must not dismiss the scanner')
    const pixels=async url=>page.evaluate(async svg=>{
      const img=new Image()
      img.src='data:image/svg+xml,'+encodeURIComponent(svg.replace('<svg ', '<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" '))
      await img.decode()
      const canvas=document.createElement('canvas')
      canvas.width=canvas.height=512
      canvas.getContext('2d').drawImage(img,0,0,512,512)
      window.frame=canvas
      return canvas.toDataURL().split(',')[1]
    },svg(url))
    const photo=async url=>$('#scan-photo').setInputFiles({name:'mac.png',mimeType:'image/png',
      buffer:Buffer.from(await pixels(url),'base64')})
    await photo('https://example.org/#pair='+code)
    await $('#scan-status').filter({hasText:'当前'}).waitFor()
    assert.equal(page.url(),base+'/')
    assert.deepEqual(pairs,[])
    await photo(base+'/#pair='+'a'.repeat(32))
    await $('#scan-status').filter({hasText:'过期'}).waitFor()
    assert.equal(pairs.length,1)
    if(engine==='chromium'){
      await pixels(base+'/#pair='+code)
      await $('#scan-retry').tap()
    }else await photo(base+'/#pair='+code)
    await page.waitForFunction(()=>document.querySelector('#thread-title').textContent==='对话 A')
    assert.deepEqual(pairs,[{code:'a'.repeat(32)},{code}])
    assert.equal(page.url(),base+'/')
    // WebKit/Chromium can report local blob: image reads as requests.
    const outbound=urls.filter(u=>!u.startsWith('blob:')&&!u.startsWith('data:'))
    assert.deepEqual(outbound.filter(u=>!u.startsWith(base+'/')||u.includes(code)),[])
    if(engine==='chromium')assert.equal(await page.evaluate(()=>track.readyState),'ended')
    await $('#preferences-open').tap()
    await page.evaluate(()=>{window.frame=null;window.delayPermission=true})
    await $('#pref-scan').tap()
    await $('#scan-close').tap()
    assert.ok(await $('#preferences').isVisible())
    await page.evaluate(()=>window.permit())
    await page.waitForFunction(()=>window.stopped)
    if(engine==='chromium'){
      await page.evaluate(()=>{
        window.delayPermission=false
        window.frame=document.createElement('canvas')
        window.frame.width=window.frame.height=384
        window.track=null
      })
      await $('#pref-scan').tap()
      await page.waitForFunction(()=>window.track?.readyState==='live')
      await hidden(true)
      assert.equal(await page.evaluate(()=>track.readyState),'ended')
      await hidden(false)
    }
    assert.equal(pairs.length,2)
    assert.deepEqual(errors,[])
  }finally{
    await browser?.close()
    host.stdin.end()
    if(host.exitCode===null)await once(host,'exit')
  }
})
