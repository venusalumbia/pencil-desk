// Run with PLAYWRIGHT_MODULE set to an installed playwright-core module and
// CHROME_BIN set to a Chromium executable, or use Playwright's bundled browser.
import { strict as assert } from 'node:assert'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { extname, resolve, sep } from 'node:path'
import { test } from 'node:test'

test('circles anchor exact text and image pixels, survive reflow and support reopening', async () => {
  const engine = process.env.TEST_BROWSER || 'chromium'
  const engines = await import(process.env.PLAYWRIGHT_MODULE || 'playwright')
  const root = fileURLToPath(new URL('../public/', import.meta.url))
  const server = createServer(async (req, res) => {
    if (req.url === '/') {
      res.setHeader('content-type', 'text/html')
      return res.end(
        '<meta charset="utf-8"><link rel="stylesheet" href="/conversation.css"><div id="chat" style="width:600px;height:600px;overflow:auto"></div>'
      )
    }
    const path = resolve(root, '.' + new URL(req.url, 'http://localhost').pathname)
    if (!path.startsWith(resolve(root) + sep)) {
      res.writeHead(403)
      return res.end()
    }
    try {
      const bytes = await readFile(path)
      res.setHeader('content-type', extname(path) === '.css' ? 'text/css' : 'text/javascript')
      res.end(bytes)
    } catch {
      res.writeHead(404)
      res.end()
    }
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  let browser
  try {
    browser = await engines[engine].launch({ executablePath: engine === 'chromium' ? process.env.CHROME_BIN : undefined, headless: true })
    const page = await browser.newPage()
    page.setDefaultTimeout(5000)
    await page.goto('http://127.0.0.1:' + server.address().port)
    const loaded = await page.evaluate(async () => {
      try {
        const { createConversation } = await import('/conversation.js')
        window.created = []
        window.opened = []
        window.captures = []
        window.conversation = createConversation(document.querySelector('#chat'), {
          onCreate(anchor, rect, capture) {
            // IndexedDB uses structured cloning. A Promise in the persisted
            // anchor would throw here and fail the gesture test.
            const record = { anchor: structuredClone(anchor), rect }
            created.push(record)
            captures.push(capture ? capture.then((patch) => Object.assign(record.anchor, patch)) : null)
          },
          onOpen(id) {
            opened.push(id)
          }
        })
        const pic = document.createElement('canvas')
        pic.width = 150
        pic.height = 80
        const ctx = pic.getContext('2d')
        ctx.fillStyle = '#049a40'
        ctx.fillRect(0, 0, 150, 80)
        conversation.setMessages([
          {
            id: 'a', sourceVersion: 'f'.repeat(64),
            role: 'assistant',
            text: 'left target. Many words fit in the space before the second **target**.\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n`code`\n\n<script>window.bad=true</script> [unsafe](javascript:alert%281%29)',
            images: [pic.toDataURL()]
          }
        ])
        return true
      } catch (e) {
        return String(e)
      }
    })
    assert.equal(loaded, true)
    assert.equal(await page.locator('table td').count(), 2)
    assert.equal(await page.locator('code').innerText(), 'code')
    assert.equal(await page.locator('#chat script, #chat a[href^="javascript:"]').count(), 0)
    async function circle(box, finish = true) {
      const { x, y, width, height } = box
      const rx = width / 2 + 0.25,
        ry = height / 2 + 2,
        cx = x + width / 2,
        cy = y + height / 2
      await page.mouse.move(cx + rx, cy)
      await page.mouse.down()
      for (let i = 1; i <= 40; i++) {
        const a = (i * 2 * Math.PI) / 40
        await page.mouse.move(cx + rx * Math.cos(a), cy + ry * Math.sin(a))
      }
      await page.mouse.up()
      if (finish) {
        await page.mouse.move(cx + rx, cy)
        await page.mouse.down()
        await page.mouse.move(cx + rx + 40, cy + 20, { steps: 6 })
        await page.mouse.up()
      }
    }
    const target = page.locator('strong')
    await circle(await target.boundingBox())
    assert.equal(await page.evaluate(() => created.length), 0)
    await page.evaluate(() => conversation.setMode(true))
    await circle(await target.boundingBox())
    await page.waitForFunction(() => created.length === 1)
    const first = await page.evaluate(() => created[0].anchor)
    assert.equal(first.quote, 'target')
    assert.equal(first.messageId, 'a')
    assert.deepEqual(first.sourceRef.ranges, [[61,67]])
    assert.equal(first.confidence,'high')
    await page.evaluate(() => conversation.setNotes([{ id: 'n', index: 1, anchor: created[0].anchor }]))
    await page.locator('#chat').evaluate((e) => (e.style.width = '290px'))
    await page.waitForTimeout(100)
    await page.getByRole('button', { name: '打开批注 1' }).click()
    assert.deepEqual(await page.evaluate(() => opened), ['n'])
    const ink = await page.locator('[data-note-ink="n"]').boundingBox()
    const after = await target.boundingBox()
    assert.ok(
      ink.x <= after.x + 4 &&
        ink.y <= after.y + 4 &&
        ink.x + ink.width >= after.x + after.width - 4 &&
        ink.y + ink.height >= after.y + after.height - 4
    )
    // The exact repeated word remains attached after the source revises
    // preceding text and changes both offsets by the same large amount.
    await page.evaluate(() => {
      const body = document.querySelector('.pd-message-body')
      body.querySelector('p').prepend('An edited introduction. '.repeat(3))
      conversation.setNotes([{ id: 'n', index: 1, anchor: created[0].anchor }])
    })
    await page.waitForTimeout(50)
    const revised = await target.boundingBox(),
      revisedInk = await page.locator('[data-note-ink="n"]').boundingBox()
    assert.ok(revisedInk.width < revised.width + 10 && Math.abs(revisedInk.x - revised.x) < 6)
    const picture = page.locator('#chat img').first()
    await picture.scrollIntoViewIfNeeded()
    const box = await picture.boundingBox()
    await circle({ x: box.x + 20, y: box.y + 20, width: 30, height: 20 })
    await page.waitForFunction(() => created.length === 2)
    const pixel = await page.evaluate(async () => {
      const img = new Image()
      await captures[1]
      img.src = created[1].anchor.image
      await img.decode()
      const c = document.createElement('canvas')
      c.width = img.width
      c.height = img.height
      const g = c.getContext('2d')
      g.drawImage(img, 0, 0)
      return [...g.getImageData(c.width >> 1, c.height >> 1, 1, 1).data]
    })
    assert.ok(pixel[1] > pixel[0] + 45 && pixel[1] > pixel[2] + 40, JSON.stringify(pixel))

    await page.evaluate(() => {
      conversation.setNotes([])
      conversation.setMessages([
        {
          id: 'long',
          role: 'assistant',
          text:
            '**first second third fourth fifth sixth seventh eighth ninth tenth**' +
            Array.from({ length: 25 }, (_, i) => '\n\n后续正文 ' + i).join('')
        }
      ])
      document.querySelector('#chat').scrollTop = 0
    })
    const lines = await page
      .locator('strong')
      .evaluate((e) => [...e.getClientRects()].map((r) => ({ x: r.x, y: r.y, w: r.width, h: r.height })))
    assert.ok(lines.length >= 2)
    // A rectangular closed stroke surrounds both lines, with a bent tail
    // continuing from the same closure in one pen contact.
    const left = Math.min(...lines.map((r) => r.x)) - 1,
      right = Math.max(...lines.map((r) => r.x + r.w)) + 1
    const top = lines[0].y - 1,
      bottom = lines.at(-1).y + lines.at(-1).h + 1
    const cdp = engine === 'chromium' ? await page.context().newCDPSession(page) : null
    const dispatch = (type, x, y) =>
      !cdp ? page.evaluate(({type,x,y}) => {
        const name = {mousePressed:'pointerdown',mouseMoved:'pointermove',mouseReleased:'pointerup'}[type]
        document.querySelector('.pd-message-body').dispatchEvent(new PointerEvent(name, {
          pointerType:'pen', pointerId:42, isPrimary:true, bubbles:true, cancelable:true,
          clientX:x, clientY:y, button:0, buttons:name==='pointerup'?0:1
        }))
      },{type,x,y}) : cdp.send('Input.dispatchMouseEvent', {
        type,
        x,
        y,
        pointerType: 'pen',
        button: type === 'mouseMoved' ? 'none' : 'left',
        buttons: type === 'mouseReleased' ? 0 : 1
      })
    await dispatch('mousePressed', right, top)
    for (const [x, y] of [
      [left, top],
      [left, bottom],
      [right, bottom],
      [right, top],
      [right - 14, top + 35],
      [right - 20, top + 54]
    ])
      await dispatch('mouseMoved', x, y)
    await dispatch('mouseReleased', right - 20, top + 54)
    await page.waitForFunction(() => created.length === 3)
    const long = await page.evaluate(() => created[2].anchor)
    assert.equal(
      long.quote.replace(/\s/g, ''),
      'firstsecondthird fourth fifth sixth seventh eighth ninth tenth'.replace(/\s/g, '')
    )
    assert.ok(long.leader.length >= 3)
    await page.evaluate(() => conversation.setNotes([{ id: 'multi', index: 7, anchor: created[2].anchor }]))
    await page.locator('#chat').evaluate((e) => (e.style.width = '700px'))
    await page.waitForFunction(() => document.querySelectorAll('[data-note-ink="multi"]').length === 1)
    await page.getByRole('button', { name: '打开批注 7' }).waitFor()
    const threadBox = await page.locator('#chat').boundingBox()
    const x = threadBox.x + 80,
      y = threadBox.y + 240
    if (cdp) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
      for (let i = 1; i <= 6; i++)
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - i * 18 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    } else {
      await page.mouse.move(x,y)
      await page.mouse.wheel(0,115)
    }
    await page.waitForFunction(() => document.querySelector('#chat').scrollTop > 60)
    assert.equal(await page.evaluate(() => created.length), 3)
    await page.evaluate(() => {
      conversation.setMode(false)
      conversation.setMode(true)
      conversation.setNotes([])
      conversation.setMessages([{ id: 'under', role: 'assistant', text: '左边文字 **划线引用** 右边文字。' }])
      document.querySelector('#chat').scrollTop = 0
    })
    const word = await page.locator('strong').boundingBox()
    const by = word.y + word.height + 2
    await page.mouse.move(word.x + 1, by)
    await page.mouse.down()
    await page.mouse.move(word.x + word.width - 1, by, { steps: 8 })
    await page.mouse.up()
    await page.mouse.click(word.x + word.width + 35, by + 20)
    await page.waitForFunction(() => created.length === 4, null, { timeout: 1700 })
    assert.equal(await page.evaluate(() => created[3].anchor.quote), '划线引用')
    await page.evaluate(() =>
      conversation.setNotes([{ id: 'underline', index: 8, anchor: created[3].anchor }])
    )
    const underline = await page.locator('[data-note-ink="underline"]').boundingBox()
    assert.ok(underline.height < 4 && underline.width >= word.width - 4)
    const bx = word.x + word.width + 130,
      by2 = word.y + word.height / 2
    await page.mouse.move(bx, by2)
    await page.mouse.down()
    await page.mouse.move(bx + 5, by2 + 5, { steps: 3 })
    await page.mouse.move(bx + 15, by2 - 5, { steps: 4 })
    await page.mouse.up()
    await page.mouse.click(bx + 36, by2 + 12)
    await page.waitForFunction(() => created.length === 5, null, { timeout: 4500 })
    await page.evaluate(() => captures[4])
    const mark = await page.evaluate(() => ({
      kind: created[4].anchor.strokeKind,
      quote: created[4].anchor.quote,
      image: created[4].anchor.image?.slice(0, 22)
    }))
    assert.deepEqual(mark, { kind: 'mark', quote: '手绘选区', image: 'data:image/png;base64,' })
    const mx = word.x + word.width / 2,
      my = word.y + word.height / 2
    for (const direction of [1, -1]) {
      await page.mouse.move(mx - 7, my - direction * 7)
      await page.mouse.down()
      await page.mouse.move(mx + 7, my + direction * 7, { steps: 5 })
      await page.mouse.up()
    }
    assert.equal(await page.evaluate(() => created.length), 5)
    // The placement can overlap an existing note pin.
    const oldPin = await page.getByRole('button', { name: '打开批注 8', includeHidden: true }).boundingBox()
    await page.mouse.click(oldPin.x + oldPin.width / 2, oldPin.y + oldPin.height / 2)
    await page.waitForFunction(() => created.length === 6, null, { timeout: 4500 })
    assert.equal(await page.evaluate(() => created[5].anchor.extraInk?.length), 1)
    await page.evaluate(() => captures[5])
    assert.ok(await page.evaluate(() => created[5].anchor.image?.startsWith('data:image/png;base64,')))
    const countInEvent = await page.evaluate(
      ({ bx, by2 }) => {
        const article = document.querySelector('.pd-message-body')
        const dispatch = (type, x, y) =>
          article.dispatchEvent(
            new PointerEvent(type, {
              pointerId: 70,
              pointerType: 'pen',
              button: 0,
              clientX: x,
              clientY: y,
              bubbles: true,
              cancelable: true
            })
          )
        const sizes = []
        for (const x of [bx, bx + 40]) {
          dispatch('pointerdown', x, by2)
          dispatch('pointermove', x + 8, by2 + 7)
          dispatch('pointerup', x + 16, by2 - 6)
          dispatch('pointerdown', x + 45, by2 + 20)
          dispatch('pointerup', x + 45, by2 + 20)
          sizes.push(created.length)
        }
        conversation.setMode(false)
        return sizes
      },
      { bx, by2 }
    )
    assert.deepEqual(countInEvent, [7, 8])
    const captured = await page.evaluate(async () => {
      await Promise.all(captures.slice(6))
      return created.slice(6).map((e) => e.anchor.image?.startsWith('data:image/png;base64,'))
    })
    assert.deepEqual(captured, [true, true])
    await page.evaluate(() =>
      conversation.setNotes([
        { id: 'normal', index: 17, anchor: created[3].anchor },
        { id: 'previous', index: 1, round: 2, pinLabel: '2.1', anchor: created[4].anchor },
        { id: 'question', index: 2, kind: 'question', anchor: created[6].anchor },
        { id: 'custom', index: 5, kind: 'question', pinLabel: '问 9', anchor: created[7].anchor }
      ])
    )
    await page.getByRole('button', { name: '打开批注 问 2', exact: true }).waitFor({ timeout: 2000 })
    assert.deepEqual(await page.locator('.pd-note-pin').allTextContents(), ['17', '2.1', '问 2', '问 9'])
    const colors = await page.evaluate(() => {
      const path = document.querySelector('[data-note-ink="question"]')
      const pin = document.querySelector('[aria-label="打开批注 问 2"]')
      const questionPaths = [...path.parentElement.querySelectorAll('path')]
      return {
        path: getComputedStyle(path).stroke,
        strokes: questionPaths.map((el) => getComputedStyle(el).stroke),
        normal: getComputedStyle(document.querySelector('[data-note-ink="normal"]')).stroke,
        pin: getComputedStyle(pin).color
      }
    })
    assert.ok(colors.strokes.length >= 3 && colors.strokes.every((c) => c === colors.path))
    assert.notEqual(colors.path, colors.normal)
    for (const color of [colors.path, colors.pin]) {
      const [r, , b] = color.match(/\d+/g).map(Number)
      assert.ok(b > r + 45, color)
    }
    await page.evaluate(() => {
      conversation.setNotes([])
      conversation.setMode(true)
      conversation.setMessages([{id:'s',role:'assistant',sourceVersion:'e'.repeat(64),
        text:'😀开头\r\n\r\n## 1. 测试\r\n### 子标题\r\n正文\r\n## 下一节'}])
      document.querySelector('#chat').scrollTop = 0
    })
    const title = await page.locator('h2').first().evaluate(el=>{
      const r=document.createRange()
      r.selectNodeContents(el)
      return r.getBoundingClientRect().toJSON()
    })
    await circle(title)
    const section = await page.evaluate(()=>created.at(-1).anchor)
    assert.equal(section.locator.kind,'section')
    assert.deepEqual(section.sourceRef.ranges,[[8,29]])
    await page.evaluate(() => {
      conversation.setMessages([{id:'w',role:'assistant',sourceVersion:'e'.repeat(64),
        text:'左 **轻微弯曲的下划线** 右'}])
    })
    const w = await page.locator('strong').boundingBox()
    const waveY = w.y+w.height+1
    await page.mouse.move(w.x+1,waveY)
    await page.mouse.down()
    await page.mouse.move(w.x+w.width/2,waveY+4,{steps:5})
    await page.mouse.move(w.x+w.width-1,waveY,{steps:5})
    await page.mouse.up()
    await page.mouse.click(w.x+w.width+39,waveY+10)
    const wave = await page.evaluate(()=>created.at(-1).anchor)
    assert.equal(wave.quote,'轻微弯曲的下划线')
    assert.equal(wave.confidence,'high')
    assert.equal(await page.evaluate(()=>captures.at(-1) === null),true)
    await page.evaluate(() => {
      conversation.setMessages([{id:'h',role:'assistant',sourceVersion:'e'.repeat(64),
        text:'## 1. 例子 **1**\n正文'}])
    })
    await circle(await page.locator('h2 strong').boundingBox())
    const digit = await page.evaluate(()=>created.at(-1).anchor)
    assert.equal(digit.locator.kind,'text')
    assert.equal(digit.quote,'1')
    assert.deepEqual(digit.sourceRef.ranges,[[11,12]])

    // The middle can dip beyond the per-glyph hit band, even into the next
    // row. Only the endpoints of a single underline set the text boundaries.
    async function dippedLine(text, reverse) {
      return page.evaluate(({text, reverse}) => {
        conversation.setMessages([{id:'dip',role:'assistant',sourceVersion:'d'.repeat(64),text}])
        const body = document.querySelector('.pd-message-body')
        const first = body.querySelector('p')
        const range = document.createRange()
        range.selectNodeContents(first.querySelector('em') || first)
        const row = range.getBoundingClientRect()
        const x = row.left + 1, end = row.right - 1, y = row.bottom + 1
        const path = [[x,y],[x+0.3*(end-x),y],[x+0.45*(end-x),y+11],
          [x+0.65*(end-x),y+12],[end,y]]
        if (reverse) path.reverse()
        const send = (type,[clientX,clientY]) => body.dispatchEvent(new PointerEvent(type,{
          clientX,clientY,button:0,buttons:type==='pointerup'?0:1,
          pointerId:92,pointerType:'pen',isPrimary:true,cancelable:true,bubbles:true
        }))
        const before = created.length
        send('pointerdown',path[0])
        for (const p of path.slice(1)) send('pointermove',p)
        send('pointerup',path.at(-1))
        send('pointerdown',[end+36,y+20])
        send('pointerup',[end+36,y+20])
        if (created.length !== before+1) throw Error('expected one new annotation')
        return {anchor:created.at(-1).anchor, capture:!!captures.at(-1)}
      }, {text,reverse})
    }
    const forward = await dippedLine('没有成功建立文字索引。',false)
    assert.equal(forward.anchor.quote,'没有成功建立文字索引。')
    assert.deepEqual(forward.anchor.sourceRef.ranges,[[0,11]])
    assert.equal(forward.capture,false)
    const backward = await dippedLine('没有成功**建立文字**索引。',true)
    assert.equal(backward.anchor.quote,'没有成功建立文字索引。')
    assert.deepEqual(backward.anchor.sourceRef.ranges,[[0,4],[6,10],[12,15]])
    assert.equal(backward.capture,false)
    const adjacent = await dippedLine('左*这段文字😀需要完整保留*右\n下一行不能被选中。',false)
    assert.equal(adjacent.anchor.quote,'这段文字😀需要完整保留')
    assert.deepEqual(adjacent.anchor.sourceRef.ranges,[[2,14]])
    assert.equal(adjacent.capture,false)
  } finally {
    await browser?.close()
    await new Promise((done) => server.close(done))
  }
})
