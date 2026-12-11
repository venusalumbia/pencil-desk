// PLAYWRIGHT_MODULE may point to an existing Playwright installation.
// CHROME_BIN optionally selects a local Chromium executable.
import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createServer} from 'node:http'
import {readFile} from 'node:fs/promises'

test('draw, erase, undo, restore and export layered handwriting', async () => {
  const {chromium} = await import(process.env.PLAYWRIGHT_MODULE || 'playwright')
  const server = createServer(async (request, response) => {
    if (request.url === '/drawing.js' || request.url === '/drawing.css') {
      response.setHeader('Content-Type', request.url.endsWith('js') ? 'text/javascript' : 'text/css')
      response.end(await readFile(new URL('../public' + request.url, import.meta.url)))
    } else {
      response.setHeader('Content-Type', 'text/html;charset=utf-8')
      response.end('<meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/drawing.css"><main style="max-width:680px"></main>')
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  let browser
  try {
    browser = await chromium.launch({executablePath: process.env.CHROME_BIN, headless: true})
    const page = await browser.newPage({viewport:{width:800,height:700}, hasTouch:true})
    await page.goto('http://127.0.0.1:' + server.address().port)
    await page.evaluate(async () => {
      const {createDrawing, hasDrawing, drawingPNG} = await import('/drawing.js')
      window.changes = []
      window.mount = value => {
        window.editor?.destroy()
        window.editor = createDrawing(document.querySelector('main'), {value, onChange(v) { changes.push(v) }})
      }
      mount()
      window.hasInk = () => hasDrawing(editor.value())
      window.pixel = async (x, y, detached = false) => {
        const img = new Image()
        img.src = detached ? await drawingPNG(editor.value()) : await editor.exportPNG()
        await img.decode()
        const c = document.createElement('canvas')
        c.width = img.width
        c.height = img.height
        const ctx = c.getContext('2d')
        ctx.drawImage(img,0,0)
        return [...ctx.getImageData(x,y,1,1).data]
      }
    })
    const button = name => page.getByRole('button', {name, exact:true})
    const blocked = await page.locator('canvas.dw-ink').evaluate(canvas =>
      ['touchstart','touchmove','touchend'].map(type =>
        !canvas.dispatchEvent(new TouchEvent(type,{bubbles:true,cancelable:true}))))
    assert.deepEqual(blocked,[true,true,true],'the canvas must cancel the native touch stream')
    const zoomLabel = page.locator('.dw-zoom')
    assert.equal(await page.getByText('100%', {exact:true}).count(), 0)
    const box = await page.locator('canvas.dw-ink').boundingBox()
    const pos = (x,y) => [box.x + x * box.width / 1280, box.y + y * box.height / 800]
    const drag = async (x1,y1,x2,y2) => {
      await page.mouse.move(...pos(x1,y1))
      await page.mouse.down()
      await page.mouse.move(...pos(x2,y2), {steps:8})
      await page.mouse.up()
    }
    assert.equal(await page.evaluate(() => hasInk()), false)
    await button('画笔').click()
    await button('朱红').click()
    await page.getByRole('slider',{name:'笔尖粗细'}).fill('12')
    await drag(100,200,700,200)
    const red = await page.evaluate(() => pixel(300,200))
    assert.ok(red[0] > 125 && red[1] < 100)
    assert.equal(await page.evaluate(() => changes.at(-1).strokes[0].width),12)

    await button('直线').click()
    await drag(90,450,800,450)
    await button('圆形').click()
    await drag(900,300,975,300)
    assert.deepEqual(await page.evaluate(() => editor.value().strokes.map(s => s.type)), ['pen','line','circle'])
    assert.equal((await page.evaluate(() => pixel(900,225)))[0],red[0])

    const blue = await page.evaluate(() => {
      const c = document.createElement('canvas')
      c.width=80; c.height=50
      const g=c.getContext('2d'); g.fillStyle='#2255dd'; g.fillRect(0,0,80,50)
      return c.toDataURL('image/png').split(',')[1]
    })
    const file = page.locator('input[type=file]')
    await file.setInputFiles({name:'blue.png',mimeType:'image/png',buffer:Buffer.from(blue,'base64')})
    await page.waitForFunction(() => editor.value().background?.startsWith('data:image/jpeg'))
    const bg = await page.evaluate(() => pixel(30,30))
    assert.ok(bg[2]>180 && bg[0]<70)

    await button('橡皮').click()
    await button('橡皮').click()
    await page.getByRole('slider',{name:'橡皮大小'}).fill('60')
    await button('橡皮').click()
    await drag(300,120,300,280)
    assert.deepEqual(await page.evaluate(() => pixel(300,200)), bg)
    assert.deepEqual(await page.evaluate(() => pixel(500,200)), red)
    const changed = await page.evaluate(() => changes.length)
    await drag(350,50,450,60)
    assert.equal(await page.evaluate(() => changes.length),changed)
    await button('撤销').click()
    assert.deepEqual(await page.evaluate(() => pixel(300,200)),red)

    await button('橡皮').click()
    await button('整条擦除').click()
    await drag(400,400,400,500)
    assert.deepEqual(await page.evaluate(() => editor.value().strokes.map(s => s.type)), ['pen','circle'])
    assert.deepEqual(await page.evaluate(() => pixel(600,450)),bg)
    await page.locator('canvas.dw-ink').press('Control+z')
    assert.deepEqual(await page.evaluate(() => pixel(600,450)),red)

    await page.evaluate(() => mount(JSON.parse(JSON.stringify(editor.value()))))
    assert.deepEqual(await page.evaluate(() => pixel(600,450,true)),red)
    assert.equal(await page.locator('.dw').count(),1)
    await page.locator('canvas.dw-ink').focus()
    await page.keyboard.press('Space')
    await page.keyboard.press('Shift+ArrowRight')
    await page.keyboard.press('Enter')
    assert.equal(await page.evaluate(() => editor.value().strokes.length),4)

    const client = await page.context().newCDPSession(page)
    const [tx,ty] = pos(450,100)
    await client.send('Input.dispatchTouchEvent', {type:'touchStart',touchPoints:[{x:tx,y:ty}]})
    await client.send('Input.dispatchTouchEvent', {type:'touchMove',touchPoints:[{x:tx+30,y:ty+6}]})
    await client.send('Input.dispatchTouchEvent', {type:'touchEnd',touchPoints:[]})
    assert.equal(await page.evaluate(() => editor.value().strokes.length),4)
    assert.equal(await zoomLabel.isVisible(), false)

    const touch = (type, points) => client.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: points.map(([x,y],id) => ({x,y,id})),
    })
    const cx = box.x + box.width / 2, cy = box.y + box.height / 2
    await touch('touchStart', [[cx-35,cy], [cx+35,cy]])
    await touch('touchMove', [[cx-70,cy], [cx+70,cy]])
    await touch('touchEnd', [])
    const zoom = await page.locator('canvas.dw-ink').boundingBox()
    assert.ok(Math.abs(zoom.width / box.width - 2) < .05)
    assert.ok(Math.abs(zoom.x + zoom.width / 2 - cx) < 2)
    assert.equal(await page.evaluate(() => editor.value().strokes.length), 4)
    await zoomLabel.waitFor({state:'visible'})
    assert.equal(await zoomLabel.textContent(), '200%')
    const labelBox = await zoomLabel.boundingBox()
    assert.ok(labelBox.y >= box.y && labelBox.y - box.y < 20)
    assert.ok(labelBox.x + labelBox.width <= box.x + box.width && box.x + box.width - labelBox.x - labelBox.width < 20)
    await zoomLabel.waitFor({state:'hidden', timeout:2500})

    await touch('touchStart', [[cx-35,cy], [cx+35,cy]])
    await touch('touchMove', [[cx-25,cy], [cx+45,cy]])
    await touch('touchEnd', [])
    assert.equal(await zoomLabel.isVisible(), false)
    const twoFingerPan = await page.locator('canvas.dw-ink').boundingBox()
    assert.ok(Math.abs(twoFingerPan.x - zoom.x - 10) < 2)
    assert.ok(Math.abs(twoFingerPan.width - zoom.width) < 2)

    await touch('touchStart', [[cx,cy]])
    await touch('touchMove', [[cx+25,cy+20]])
    await touch('touchEnd', [])
    const panned = await page.locator('canvas.dw-ink').boundingBox()
    assert.ok(Math.abs(panned.x - twoFingerPan.x - 25) < 2)
    assert.ok(Math.abs(panned.y - twoFingerPan.y - 20) < 2)
    assert.equal(await zoomLabel.isVisible(), false)
    const [penX,penY] = [panned.x + panned.width * .45, panned.y + panned.height * .5]
    await client.send('Input.dispatchMouseEvent',{type:'mousePressed',x:penX,y:penY,button:'left',buttons:1,clickCount:1,pointerType:'pen',force:.5})
    await client.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:penX+30,y:penY,button:'left',buttons:1,pointerType:'pen',force:.5})
    await client.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:penX+30,y:penY,button:'left',pointerType:'pen'})
    const strokes = await page.evaluate(() => editor.value().strokes)
    assert.equal(strokes.length,5)
    const [penAtX,penAtY] = strokes.at(-1).points[0]
    assert.ok(Math.abs(penAtX-576)<3 && Math.abs(penAtY-400)<3)

    await button('恢复画板原始大小').click()
    const restored = await page.locator('canvas.dw-ink').boundingBox()
    assert.ok(Math.abs(restored.width - box.width) < 2 && Math.abs(restored.x - box.x) < 2)
    assert.equal(await zoomLabel.isVisible(), false)

    await file.setInputFiles({name:'vector.svg',mimeType:'image/svg+xml',buffer:Buffer.from('<svg/>')})
    await page.getByRole('status').filter({hasText:'16 MB'}).waitFor()
    assert.deepEqual(await page.evaluate(() => pixel(30,30)),bg)
    await page.evaluate(() => mount())
    await page.mouse.click(...pos(100,100))
    await button('橡皮').click()
    await page.mouse.click(...pos(100,100))
    assert.equal(await page.evaluate(() => hasInk()),false)
    await button('撤销').click()
    assert.equal(await page.evaluate(() => hasInk()),true)

    const burst = await page.evaluate(() => {
      const ink = '#b84b40'
      const points = Array.from({length:240}, (_, i) => [70+i*3, 210+(i%10)*2])
      const old = Array.from({length:160}, (_, i) => ({type:'pen', color:ink, width:3, points:points.map(([x,y])=>[x,y+i])}))
      mount({strokes:old})
      const original = CanvasRenderingContext2D.prototype.stroke
      let historyReplays = 0
      CanvasRenderingContext2D.prototype.stroke = function(...args){
        if (this.strokeStyle === ink) historyReplays++
        return original.apply(this,args)
      }
      try {
        const canvas = document.querySelector('canvas.dw-ink')
        const rect = canvas.getBoundingClientRect()
        canvas.setPointerCapture = () => {}
        const dispatch = (type,id,x,y) => canvas.dispatchEvent(new PointerEvent(type, {
          bubbles:true,cancelable:true,pointerType:'pen',pointerId:id,button:0,clientX:rect.x+x,clientY:rect.y+y
        }))
        for (let i=0;i<24;i++) {
          const x=32+i*8
          dispatch('pointerdown',2,x,60)
          dispatch('pointermove',2,x+3,70)
          dispatch('pointerup',2,x+4,65)
        }
        // A missing pen-up cannot make the next distinct contact disappear.
        dispatch('pointerdown',2,60,90)
        dispatch('pointermove',2,64,95)
        dispatch('pointerdown',2,70,90)
        dispatch('pointerup',2,74,95)
        return {historyReplays, total:editor.value().strokes.length}
      } finally {
        CanvasRenderingContext2D.prototype.stroke = original
      }
    })
    assert.equal(burst.historyReplays,0,'adding ink must not replay the old page')
    assert.equal(burst.total,186,'rapid strokes and the next stroke after a missing pen-up are all retained')
  } finally {
    await browser?.close()
    await new Promise(resolve => server.close(resolve))
  }
})
