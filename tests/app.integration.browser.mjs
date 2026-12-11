// Exercises the shipping HTML and JS in an isolated origin. The API below
// stores test fixtures in memory and never invokes a real model or Codex.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile, mkdir } from 'node:fs/promises'
import { resolve, extname, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
const png =
  'iVBORw0KGgoAAAANSUhEUgAAAJAAAABaCAIAAADYV0g9AAABOElEQVR4nO3OQQkAMQDEwDwqrDpP7WnIaykERsBwvpuHMB9EYT6IwnwQhfkgCvNBFOaDKMwHUZgPojAfRGE+iMJ8EIX5IArzQRTmgyjMB1GYD6IwH0RhPojCfBCF+SAK80EU5oMozAdRmA+iMB9EYT6IwnwQhfkgCvNBFOaDKMwHUZgPojAfRGE+iMJ8EIX5IArzQRTmgyjMB1GYD6IwH0RhPojCfBCF+SAK80EU5oMozAdRmA+iMB9EYT6IwnwQhfkgCvNBFOaDKMwHUZgPojAfRGE+iMJ8EIX5IArzQRTmgyjMB1GYD6IwH0RhPojCfBCF+SAK80EU5oMozAdRmA+iMB9EYT6IwnwQhfkgCvNBFOaDKMwHUZgPojAfRGE+iMJ8EIX5IArzQRTmgyjMB1GYD6IwH0T5AbNo6UYyT/QIAAAAAElFTkSuQmCC'
const history = {
  title: '浏览器联调',
  messages: [
    { id: 'q', role: 'user', text: '查看这段材料。' },
    {
      id: 'r',
      role: 'assistant',
      text: '## 对话正文\n\n先圈出 **重复定位**，再给附图写一条普通批注。',
      images: ['data:image/png;base64,' + png]
    }
  ]
}
const answer = '图中选中的主色是绿色。'
function fixture() {
  const docs = new Map(),
    jobs = new Map(),
    submissions = []
  let version = 0
  const root = resolve(fileURLToPath(new URL('../public/', import.meta.url)))
  const server = createServer(async (req, res) => {
    const u = new URL(req.url, 'http://localhost')
    const json = (data) => {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify(data))
    }
    if (u.pathname.startsWith('/api/')) {
      let raw = ''
      for await (const chunk of req) raw += chunk
      const data = raw ? JSON.parse(raw) : {}
      switch (u.pathname) {
        case '/api/session':
          return json({ threadId: 'test-fixture' })
        case '/api/history':
          res.setHeader('ETag', '"fixture1"')
          return json(history)
        case '/api/docs':
          if (req.method === 'POST') {
            const doc = { id: data.id, value: data.value, version: ++version }
            docs.set(doc.id, doc)
            return json({ version })
          }
          return json([...docs.values()].filter((d) => d.version > Number(u.searchParams.get('since') || 0)))
        case '/api/jobs':
          if (req.method === 'POST') {
            submissions.push(data)
            const job = {
              id: data.id,
              kind: data.kind,
              created: Date.now() / 1000,
              status: 'queued',
              refs: data.notes.map((n) => n.id),
              round: data.round,
              summary: data.summary
            }
            jobs.set(job.id, job)
            return json(job)
          }
          for (const job of jobs.values()) {
            job.status = 'done'
            job.result = job.kind === 'question' ? { answer } : { status: 'accepted' }
          }
          return json([...jobs.values()])
      }
      res.writeHead(404)
      return res.end()
    }
    const path = resolve(root, '.' + (u.pathname === '/' ? '/index.html' : u.pathname))
    if (!path.startsWith(root + sep)) {
      res.writeHead(403)
      return res.end()
    }
    try {
      const content = await readFile(path)
      res.setHeader(
        'Content-Type',
        {
          '.js': 'text/javascript',
          '.css': 'text/css',
          '.html': 'text/html',
          '.png': 'image/png',
          '.svg': 'image/svg+xml'
        }[extname(path)] || 'application/octet-stream'
      )
      res.end(content)
    } catch {
      res.writeHead(404)
      res.end()
    }
  })
  return { server, submissions, docs }
}

async function circle(page, box, placement) {
  const cx = box.x + box.width / 2,
    cy = box.y + box.height / 2,
    rx = box.width / 2 + 1,
    ry = box.height / 2 + 2
  await page.mouse.move(cx + rx, cy)
  await page.mouse.down()
  for (let i = 1; i <= 32; i++) {
    const a = (i * 2 * Math.PI) / 32
    await page.mouse.move(cx + rx * Math.cos(a), cy + ry * Math.sin(a))
  }
  await page.mouse.up()
  const x = cx + rx + 36, y = cy + 15
  if (placement === 'finger-tap') {
    await page.touchscreen.tap(x, y)
    await page.locator('#editor').waitFor({ timeout: 3500 })
    assert.equal(await page.locator('#comment').evaluate(el => document.activeElement === el), true)
  } else if (placement) {
    const result = await page.evaluate(({ x, y, pencilEndOrder }) => {
      const target = document.elementFromPoint(x, y)
      const pointer = type => target.dispatchEvent(new PointerEvent(type, {
        bubbles: true, cancelable: true, pointerType: 'pen', pointerId: 42, button: 0, clientX: x, clientY: y
      }))
      const touch = type => {
        const event = new Event(type, { bubbles: true, cancelable: true })
        Object.defineProperty(event, 'changedTouches', { value: [{ identifier: 8, touchType: 'stylus', clientX: x, clientY: y }] })
        target.dispatchEvent(event)
      }
      const comment = document.getElementById('comment')
      pointer('pointerdown')
      touch('touchstart')
      if (pencilEndOrder === 'pointer-first') pointer('pointerup')
      const focusedBeforeTouchEnd = document.activeElement === comment
      touch('touchend')
      const focusedDuringTouchEnd = document.activeElement === comment
      if (pencilEndOrder === 'touch-first') pointer('pointerup')
      return { focusedBeforeTouchEnd, focusedDuringTouchEnd }
    }, { x, y, pencilEndOrder: placement })
    assert.deepEqual(result, { focusedBeforeTouchEnd: false, focusedDuringTouchEnd: false })
    await page.locator('#editor').waitFor()
    const input = page.locator('#comment')
    assert.equal(await input.evaluate(el => document.activeElement === el), false)
    // A direct Pencil tap on a textarea may start handwriting assistance
    // without showing the keyboard. Require the same click path as Summary.
    const entry = page.locator('#editor .editor-compose button')
    assert.equal(await entry.isVisible(), true, 'first tap must land on a non-editable control')
    assert.equal(await input.isVisible(), false)
    const box = await entry.boundingBox()
    await page.evaluate(() => {
      window.typingEvents = []
      const compose = document.querySelector('.editor-compose')
      const record = e => window.typingEvents.push([e.type, e.target.tagName, e.isTrusted])
      compose.addEventListener('click', record, { capture: true, once: true })
      document.querySelector('#comment').addEventListener('focus', record, { once: true })
    })
    await page.touchscreen.tap(box.x + box.width * 0.8, box.y + box.height * 0.75)
    assert.deepEqual(await page.evaluate(() => window.typingEvents), [
      ['click', 'BUTTON', true], ['focus', 'TEXTAREA', true]
    ])
    assert.equal(await entry.isVisible(), false)
    assert.equal(await input.evaluate(el => document.activeElement === el), true)
    assert.deepEqual(await input.boundingBox(), box, 'entering text should not shift the editor')
  } else {
    await page.mouse.click(x, y)
  }
  await page.locator('#editor').waitFor()
}
async function stroke(page, locator) {
  await locator.scrollIntoViewIfNeeded()
  const r = await locator.boundingBox()
  await page.mouse.move(r.x + r.width * 0.2, r.y + r.height * 0.4)
  await page.mouse.down()
  await page.mouse.move(r.x + r.width * 0.35, r.y + r.height * 0.6, { steps: 8 })
  await page.mouse.move(r.x + r.width * 0.55, r.y + r.height * 0.3, { steps: 8 })
  await page.mouse.up()
}
async function screenshot(page, name) {
  if (!process.env.E2E_SHOT_DIR) return
  await mkdir(process.env.E2E_SHOT_DIR, { recursive: true })
  await page.screenshot({ path: resolve(process.env.E2E_SHOT_DIR, name + '.png') })
}
async function fits(page, sel) {
  const b = await page.locator(sel).boundingBox(),
    v = page.viewportSize()
  assert.ok(
    b && b.x >= -1 && b.y >= -1 && b.x + b.width <= v.width + 1 && b.y + b.height <= v.height + 1,
    sel + ' ' + JSON.stringify(b) + ' vs ' + JSON.stringify(v)
  )
}

async function dismissKeyboardWithStaleViewport(page, { blur = false, action }) {
  const measure = () => page.evaluate(() => ({
    editorTop: Math.round(document.querySelector('#editor').getBoundingClientRect().top),
    inputTop: Math.round(document.querySelector('#comment').getBoundingClientRect().top),
    layoutHeight: Math.round(document.querySelector('.shell').getBoundingClientRect().height),
    readerOffset: document.querySelector('#reader').scrollTop,
  }))
  await page.locator('#reader').evaluate(reader => {
    const spacer = document.createElement('div')
    spacer.id = 'keyboard-test-spacer'
    spacer.style.height = reader.clientHeight + 'px'
    reader.append(spacer)
    reader.scrollTop += 24
  })
  const original = await measure()
  assert.ok(original.readerOffset > 0)
  assert.ok(original.inputTop < 160, 'the input should already be in the top of the screen before focus')
  assert.equal(await page.locator('#editor').evaluate(el => getComputedStyle(el).position), 'absolute')
  await page.locator('#comment').focus()
  await page.evaluate(() => {
    const viewport = window.visualViewport
    const layoutHeight = document.documentElement.clientHeight
    window.keyboardFixture = { height: layoutHeight - 330, top: 180, resets: 0, layoutHeight }
    const data = keyboardFixture
    Object.defineProperties(viewport, {
      height: { configurable: true, get: () => data.height },
      offsetTop: { configurable: true, get: () => data.top },
    })
    const scrollTo = window.scrollTo
    data.restoreScrollTo = () => { window.scrollTo = scrollTo }
    window.scrollTo = (...args) => { data.resets++; scrollTo.apply(window, args) }
    viewport.dispatchEvent(new Event('resize'))
  })
  await page.evaluate(() => new Promise(requestAnimationFrame))
  assert.deepEqual(await measure(), original, 'keyboard appearance should not move the editor or resize the reader')
  await page.evaluate(blur => {
    if (blur) document.querySelector('#comment').blur()
    else {
      keyboardFixture.height = keyboardFixture.layoutHeight - 24
      visualViewport.dispatchEvent(new Event('resize'))
    }
  }, blur)
  await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 350)))
  assert.deepEqual(await measure(), original, 'a stale visual viewport should not move or resize the layout')
  assert.equal(await page.evaluate(() => keyboardFixture.resets), 0, 'no scroll correction should run after dismissal')
  await action()
  await page.evaluate(() => {
    delete visualViewport.height
    delete visualViewport.offsetTop
    keyboardFixture.restoreScrollTo()
    visualViewport.dispatchEvent(new Event('resize'))
    document.querySelector('#keyboard-test-spacer').remove()
  })
}

test('shipping UI keeps questions separate from a drawing, image, and sketch batch across reloads', async () => {
  const engines = await import(process.env.PLAYWRIGHT_MODULE || 'playwright')
  const engine = process.env.TEST_BROWSER || 'chromium'
  const { server, submissions, docs } = fixture()
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  let browser
  try {
    browser = await engines[engine].launch({
      headless: true,
      executablePath: engine === 'chromium' ? process.env.CHROME_BIN : undefined
    })
    const page = await browser.newPage({
      viewport: { width: 820, height: 1180 },
      hasTouch: true,
      isMobile: true
    })
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    await page.goto('http://127.0.0.1:' + server.address().port)
    await page.getByText('重复定位', { exact: true }).waitFor()
    await page.locator('#mode').click()
    await circle(page, await page.locator('.pd-message-body strong').boundingBox(), 'pointer-first')
    assert.equal(await page.locator('#quote').innerText(), '重复定位')
    assert.equal(await page.locator('#comment').evaluate((el) => document.activeElement === el), true)
    await fits(page, '#editor')
    await page.locator('#question-kind').click()
    await page.getByRole('button', { name: '打开批注 问 1', exact: true }).waitFor()
    await page.locator('#comment').fill('这个词来自哪里？')
    const editor = page.locator('#editor')
    const outside = page.locator('.pd-message-body strong')
    // Tapping inside and scrolling outside must not count as dismissals.
    await page.locator('#quote').tap()
    assert.ok(await editor.isVisible())
    await outside.evaluate(el => {
      for (const [type,y] of [['pointerdown',310],['pointermove',270],['pointermove',310],['pointerup',310]]) {
        el.dispatchEvent(new PointerEvent(type, {
          pointerType:'touch', pointerId:94, isPrimary:true, bubbles:true, clientX:80, clientY:y
        }))
      }
    })
    assert.ok(await editor.isVisible(), 'a drag returning to its starting point must not dismiss')
    await page.locator('#comment').tap()
    assert.ok(await page.locator('#comment').evaluate(el => document.activeElement === el))
    await outside.tap()
    assert.ok(await editor.isHidden(), 'one outside tap must fold the focused note')
    assert.ok(await page.locator('#comment').evaluate(el => document.activeElement !== el))
    assert.equal(submissions.length, 0, 'folding a question only saves a draft')
    await page.getByRole('button', { name: '打开批注 问 1', exact: true }).tap()
    assert.equal(await page.locator('#comment').inputValue(), '这个词来自哪里？')
    await page.locator('#editor-done').click()
    await page.waitForFunction((a) => document.querySelector('#answer-text').textContent.trim() === a, answer)
    await screenshot(page, 'tablet-answer')
    assert.equal(submissions.length, 1)
    assert.equal(submissions[0].kind, 'question')
    assert.equal(submissions[0].notes[0].text, '这个词来自哪里？')
    await page.reload()
    await page.getByRole('button', { name: '打开批注 问 1', exact: true }).click()
    await page.waitForFunction((a) => document.querySelector('#answer-text').textContent.trim() === a, answer)
    assert.equal(await page.locator('#comment').inputValue(), '这个词来自哪里？')
    await page.locator('#editor-done').click()
    await page.locator('#mode').click()
    const img = await page.locator('.pd-message-body img').boundingBox()
    await circle(page, { x: img.x + 20, y: img.y + 20, width: 32, height: 20 }, 'touch-first')
    await page.locator('#comment').fill('图片草稿')
    await page.locator('#comment').blur()
    await page.locator('#reader').click({ position: {x:12, y:12} })
    assert.ok(await editor.isHidden(), 'clicking blank space also closes a note without a keyboard')
    await page.getByRole('button', { name: '打开批注 1', exact: true }).click()
    assert.equal(await page.locator('#comment').inputValue(), '图片草稿')
    assert.equal(await page.locator('#comment').evaluate(el => document.activeElement === el), true)
    await page.getByRole('button', { name: '打开批注 问 1', exact: true }).tap()
    assert.equal(await page.locator('#comment').inputValue(), '这个词来自哪里？')
    await page.getByRole('button', { name: '打开批注 1', exact: true }).tap()
    assert.equal(await page.locator('#comment').inputValue(), '图片草稿')
    await page.getByRole('button', { name: '打开批注 1', exact: true }).tap()
    assert.ok(await editor.isHidden(), 'tapping the same pin folds it')
    await page.getByRole('button', { name: '打开批注 1', exact: true }).tap()
    await page.locator('#comment').fill('请保留这片颜色。')
    await page
      .locator('#photos')
      .setInputFiles({ name: '参考.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') })
    await page.locator('#photo-strip img').waitFor()
    await page.locator('#expand').click()
    await page.locator('#toggle-ink').click()
    await stroke(page, page.locator('#note-ink canvas.dw-ink'))
    await dismissKeyboardWithStaleViewport(page, {
      action: async () => {
        await page.locator('#editor-done').click()
        await page.locator('#editor').waitFor({ state: 'hidden' })
      },
    })
    assert.equal(await page.locator('#send-main').isDisabled(), true)
    assert.equal(submissions.length, 1)
    await page.locator('#mode').click()
    await page.locator('#sketch-tab').click()
    await page.locator('#expand-sketch').click()
    assert.equal(await page.locator('#expand-sketch').getAttribute('aria-expanded'), 'true')
    await fits(page, '#sketch')
    const paper = page.locator('#sketch-drawing .dw-paper')
    const surface = await paper.boundingBox()
    const view = page.viewportSize()
    assert.deepEqual(surface, { x: 0, y: 0, width: view.width, height: view.height })
    const atEdges = await page.evaluate(() => [[2,2], [innerWidth-2,2], [2,innerHeight-2], [innerWidth-2,innerHeight-2]]
      .every(([x,y]) => document.elementFromPoint(x,y)?.matches('canvas.dw-ink')))
    assert.equal(atEdges, true)
    assert.equal(await paper.evaluate(el => el.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true
    }))), false)
    assert.equal(await paper.locator('canvas.dw-ink').evaluate(el =>
      el.dispatchEvent(new Event('touchstart', { bubbles: true, cancelable: true }))
    ), false)
    const sendPen = (event, x, y) => page.evaluate(({event,x,y}) => {
      document.elementFromPoint(x,y).dispatchEvent(new PointerEvent(event, {
        bubbles: true, cancelable: true, pointerType:'pen', pointerId: 7, button:0, clientX:x, clientY:y
      }))
    }, {event,x,y})
    if (engine === 'chromium') {
      const cdp = await page.context().newCDPSession(page)
      await cdp.send('Input.dispatchTouchEvent', {type:'touchStart',touchPoints:[
        {x:2,y:view.height-2,radiusX:20,radiusY:24}
      ]})
      for (const [type,x,y] of [['mousePressed',12,view.height-14],['mouseMoved',36,view.height-20],['mouseReleased',36,view.height-20]]) {
        await cdp.send('Input.dispatchMouseEvent',{type,x,y,button:'left',buttons:type==='mouseReleased'?0:1,clickCount:1,pointerType:'pen'})
      }
      await cdp.send('Input.dispatchTouchEvent', {type:'touchEnd',touchPoints:[]})
    } else {
      // WebKit automation has no mixed-input driver. Exercise the app's handlers together.
      await paper.locator('canvas.dw-ink').evaluate(el => {
        el.setPointerCapture = () => {}
        el.dispatchEvent(new PointerEvent('pointerdown', {
          bubbles:true, cancelable:true, pointerType:'touch', pointerId:6, clientX:2, clientY:innerHeight-2
        }))
      })
      await sendPen('pointerdown', 12, view.height-14)
      await sendPen('pointermove', 36, view.height-20)
      await sendPen('pointerup', 36, view.height-20)
    }
    await page.waitForFunction(() => document.querySelector('#sketch-drawing button[data-tool=undo]').disabled === false)
    await screenshot(page, 'full-bleed-sketch')
    await page.locator('#expand-sketch').click()
    await stroke(page, page.locator('#sketch-drawing canvas.dw-ink'))
    await page.locator('#attach-sketch').click()
    await page.locator('#comment').fill('这张是独立草图。')
    await page.locator('#editor-done').click()
    await page.locator('#round-summary').click()
    assert.equal(await page.locator('#summary-text').evaluate(el => document.activeElement === el), true)
    await page.locator('#summary-text').fill('先整体讨论，再逐项修改。')
    const summary = page.locator('#summary-editor')
    const summaryButton = page.locator('#round-summary')
    const summaryText = page.locator('#summary-text')
    await page.locator('#summary-title').tap()
    assert.ok(await summary.isVisible())
    await page.mouse.move(32, 280)
    await page.mouse.down()
    await page.mouse.move(32, 230, { steps: 4 })
    await page.mouse.move(32, 280, { steps: 4 })
    await page.mouse.up()
    assert.ok(await summary.isVisible(), 'dragging outside should not fold the summary')
    await summaryText.tap()
    assert.ok(await summaryText.evaluate(el => document.activeElement === el))
    await outside.tap()
    assert.ok(await summary.isHidden(), 'tap outside folds the summary')
    assert.ok(await summaryText.evaluate(el => document.activeElement !== el))
    assert.equal(await summaryButton.getAttribute('aria-expanded'), 'false')
    await summaryButton.tap()
    assert.equal(await summaryText.inputValue(), '先整体讨论，再逐项修改。')
    await summaryButton.tap()
    assert.ok(await summary.isHidden(), 'toggle must not reopen the summary on the same tap')
    await page.locator('#send-main').click()
    assert.equal(await page.locator('.review-item').count(), 2)
    assert.doesNotMatch(await page.locator('#review-list').innerText(), /这个词来自哪里/)
    await page.locator('#confirm-review').click()
    await page.waitForFunction(() => !document.querySelector('#review').open)
    assert.equal(submissions.length, 2)
    const batch = submissions[1]
    assert.equal(batch.kind, 'batch')
    assert.equal(batch.round, 1)
    assert.equal(batch.summary, '先整体讨论，再逐项修改。')
    assert.deepEqual(batch.notes.map((n) => n.index), [1,2])
    assert.equal(batch.notes.length, 2)
    const imageNote = batch.notes.find((n) => n.text === '请保留这片颜色。'),
      sketchNote = batch.notes.find((n) => n.text === '这张是独立草图。')
    assert.equal(imageNote.images.length, 3)
    assert.equal(sketchNote.images.length, 1)
    assert.ok(await page.evaluate(async (src) => {
      const image = new Image()
      image.src = src
      await image.decode()
      const canvas = document.createElement('canvas')
      canvas.width = image.width
      canvas.height = image.height
      const ctx = canvas.getContext('2d')
      ctx.drawImage(image, 0, 0)
      const bottom = ctx.getImageData(0, image.height - 20, image.width, 20).data
      return bottom.some((channel, i) => i % 4 === 0 && channel < 100)
    }, sketchNote.images[0]))
    assert.match(imageNote.images[0], /^data:image\/png;base64,/)
    assert.ok(docs.get('sketch').value.drawing)
    assert.ok(docs.get('sketch').value.drawing.area.bottom > 800)
    await page.setViewportSize({ width: 390, height: 844 })
    await page.reload()
    await page.locator('#menu').click()
    await fits(page, '#rail')
    await page.locator('#note-list button').filter({ hasText: '消息附图' }).click()
    await fits(page, '#editor')
    assert.equal(await page.locator('#comment').inputValue(), '请保留这片颜色。')
    await screenshot(page, 'phone-note')
    await page.locator('#editor-done').click()
    await page.locator('#round-summary').click()
    assert.equal(await page.locator('#summary-text').inputValue(), '')
    await page.locator('#close-summary').click()
    await page.locator('#mode').click()
    await circle(page, await page.locator('.pd-message-body strong').boundingBox(), 'finger-tap')
    await dismissKeyboardWithStaleViewport(page, {
      blur: true,
      action: async () => {
        page.once('dialog', dialog => dialog.accept())
        await page.locator('#delete-note').click()
        await page.locator('#editor').waitFor({ state: 'hidden' })
      },
    })
    await circle(page, await page.locator('.pd-message-body strong').boundingBox(), 'finger-tap')
    assert.equal(await page.locator('#editor-number').innerText(), '第 2 轮 · 1')
    await page.locator('#comment').fill('第二轮的第一个意见。')
    await page.locator('#editor-done').click()
    await page.locator('#mode').click()
    await page.locator('#send-main').click()
    assert.equal(await page.locator('#review-title').innerText(), '发送第 2 轮批注')
    await page.locator('#confirm-review').click()
    await page.waitForFunction(() => !document.querySelector('#review').open)
    assert.equal(submissions[2].round, 2)
    assert.equal(submissions[2].notes[0].index, 1)
    assert.equal(submissions[2].summary, '')
    await page.locator('#sketch-tab').click()
    await page.reload()
    await page.locator('#sketch-drawing canvas.dw-ink').waitFor()
    await fits(page, '#attach-sketch')
    await screenshot(page, 'phone-sketch')
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    assert.deepEqual(errors, [])
  } finally {
    await browser?.close()
    await new Promise((done) => server.close(done))
  }
})

test('rapid Pencil strokes retain the circle and create exactly one connector across event interruptions', async () => {
  const engines = await import(process.env.PLAYWRIGHT_MODULE || 'playwright')
  const engine = process.env.TEST_BROWSER || 'chromium'
  const { server } = fixture()
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  let browser
  try {
    browser = await engines[engine].launch({
      executablePath: engine === 'chromium' ? process.env.CHROME_BIN : undefined
    })
    const page = await browser.newPage({ hasTouch: true, isMobile: true, viewport: { width: 820, height: 1180 } })
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    const url = 'http://127.0.0.1:' + server.address().port + '/'
    await page.route(url, route => route.fulfill({
      contentType: 'text/html',
      body: '<meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/conversation.css"><div id="chat"></div>'
    }))
    await page.goto(url)
    const failures = await page.evaluate(async () => {
      const { createConversation } = await import('/conversation.js')
      const created = [], failures = []
      const view = createConversation(document.querySelector('#chat'), {
        onCreate(anchor, rect) {
          created.push({ quote: anchor.quote, x: rect.x + 8, y: rect.y + 8 })
          return () => failures.push('Pencil requested keyboard focus')
        }
      })
      view.setMessages([{ id: 'a', role: 'assistant', text: '开头 **示例文本** 后段' }])
      const target = document.querySelector('strong'), r = target.getBoundingClientRect()
      const circle = Array.from({ length: 41 }, (_, i) => [
        r.left + r.width / 2 + (r.width / 2 + 1) * Math.cos(i * Math.PI / 20),
        r.top + r.height / 2 + (r.height / 2 + 1) * Math.sin(i * Math.PI / 20)
      ])
      const p = circle[0], q = [p[0] + 55, p[1] + 34]
      const pen = (type, [clientX, clientY]) => target.dispatchEvent(new PointerEvent(type, {
        bubbles: true, cancelable: true, pointerType: 'pen', pointerId: 7, button: 0, clientX, clientY
      }))
      function touch(type, identifier, [clientX, clientY], touchType = 'stylus') {
        const e = new Event(type, { bubbles: true, cancelable: true })
        Object.defineProperty(e, 'changedTouches', { value: [{ identifier, touchType, clientX, clientY }] })
        target.dispatchEvent(e)
        return e.defaultPrevented
      }
      if (touch('touchstart', 1, p)) failures.push('reading mode captured Pencil')
      for (const scenario of ['normal', 'missing first end', 'late capture loss', 'late touch end',
        'native circle missing end', 'pointer circle missing end', 'finger reuses id',
        'native only', 'native first', 'pointer cancelled', 'cancel and retry', 'pointer only']) {
        view.setMode(false)
        view.setMode(true)
        created.length = 0
        const nativeCircle = scenario === 'native circle missing end'
        if (!nativeCircle) pen('pointerdown', p)
        if (!['pointer only', 'pointer circle missing end'].includes(scenario)) touch('touchstart', 1, p)
        for (const pt of circle.slice(1)) {
          if (nativeCircle) touch('touchmove', 1, pt)
          else pen('pointermove', pt)
        }
        if (!scenario.includes('missing')) {
          pen('pointerup', p)
          if (!['pointer only', 'late touch end', 'finger reuses id'].includes(scenario)) touch('touchend', 1, p)
        }
        if (scenario === 'finger reuses id' && touch('touchend', 1, p, 'direct'))
          failures.push('stale contact blocked finger')
        if (scenario === 'cancel and retry') {
          pen('pointerdown', p)
          touch('touchstart', 3, p)
          pen('pointercancel', p)
          touch('touchcancel', 3, p)
          if (created.length) failures.push('cancel created a pin')
        }
        if (!['native only', 'native first', 'pointer circle missing end'].includes(scenario)) pen('pointerdown', p)
        const guarded = []
        if (scenario !== 'pointer only') guarded.push(touch('touchstart', 2, p))
        if (scenario === 'native first') pen('pointerdown', p)
        if (scenario === 'late capture loss') pen('lostpointercapture', p)
        if (scenario === 'late touch end') touch('touchend', 1, p)
        if (scenario === 'pointer cancelled') pen('pointercancel', p)
        if (touch('touchstart', 5, p, 'direct') || touch('touchend', 5, p, 'direct'))
          failures.push(scenario + ': finger blocked')
        if (!['native only', 'pointer cancelled'].includes(scenario)) pen('pointermove', q)
        if (scenario !== 'pointer only') guarded.push(touch('touchmove', 2, q))
        if (!['native only', 'pointer cancelled'].includes(scenario)) pen('pointerup', q)
        if (scenario !== 'pointer only') guarded.push(touch('touchend', 2, q))
        if (created.length !== 1 || created[0].quote !== '示例文本' ||
            Math.hypot(created[0].x - q[0], created[0].y - q[1]) > 1) failures.push(scenario)
        if (guarded.includes(false)) failures.push(scenario + ': native gesture not blocked')
      }
      view.destroy()
      return failures
    })
    assert.deepEqual(errors, [])
    assert.deepEqual(failures, [])
  } finally {
    await browser?.close()
    server.close()
  }
})

test('undo and redo unfinished marks and whole local drafts without touching sent notes', async () => {
  const engine = process.env.TEST_BROWSER || 'chromium'
  const engines = await import(process.env.PLAYWRIGHT_MODULE || 'playwright')
  const { server, docs, submissions } = fixture()
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  let browser
  try {
    browser = await engines[engine].launch({
      executablePath: engine === 'chromium' ? process.env.CHROME_BIN : undefined
    })
    const page = await browser.newPage({ isMobile: true, hasTouch: true, viewport: { width: 1024, height: 768 } })
    const errors = []
    page.on('pageerror', err => errors.push(err.message))
    page.on('dialog', dialog => { errors.push(dialog.message()); dialog.dismiss() })
    await page.goto('http://127.0.0.1:' + server.address().port)
    const target = page.locator('.pd-message-body strong')
    await target.waitFor()
    const undo = page.locator('#undo-annotation'), redo = page.locator('#redo-annotation')
    const preview = page.locator('.pd-preview')
    await page.locator('#mode').click()
    assert.ok(await undo.isVisible() && await redo.isVisible(), 'annotation toolbar should expose both actions')
    assert.ok(await undo.isDisabled() && await redo.isDisabled())
    // Cancel with the other hand while a pen is still down. Late pointerup
    // must neither re-create the mark nor put a new square on the page.
    const held = await target.boundingBox()
    const penEvent = (type,dx) => target.evaluate((el,{type,x,y}) => {
      el.dispatchEvent(new PointerEvent(type, {
        pointerType:'pen', pointerId:17, button:0, bubbles:true, cancelable:true, clientX:x, clientY:y
      }))
    }, {type, x:held.x+dx, y:held.y+held.height+1})
    await penEvent('pointerdown',0)
    await penEvent('pointermove',held.width)
    await undo.tap()
    await penEvent('pointerup',held.width)
    await preview.first().waitFor({state:'detached'})
    assert.equal(await page.locator('.pd-note-pin').count(),0)
    assert.ok(await redo.isEnabled())
    await redo.tap()
    await preview.first().waitFor({state:'attached'})
    await undo.tap()
    async function mark() {
      const r = await target.boundingBox()
      await page.mouse.move(r.x, r.y + r.height + 1)
      await page.mouse.down()
      await page.mouse.move(r.x + r.width, r.y + r.height + 1, { steps: 6 })
      await page.mouse.up()
      await preview.first().waitFor({state:'attached'})
      return r
    }
    const r = await mark()
    await undo.tap()
    await preview.first().waitFor({state:'detached'})
    assert.equal(await page.locator('#note-count').textContent(), '0')
    await redo.tap()
    await preview.first().waitFor({state:'attached'})
    await page.touchscreen.tap(r.x + r.width + 45, r.y + r.height + 22)
    await page.locator('#comment').fill('这一条要保留')
    await screenshot(page, 'annotation-editor')
    await page.setViewportSize({width:768,height:1024})
    for (const id of ['undo-annotation','redo-annotation','undo-open']) {
      assert.ok(await page.locator('#' + id).evaluate(el => {
        const r = el.getBoundingClientRect()
        return el.contains(document.elementFromPoint(r.x + r.width/2, r.y + r.height/2))
      }), id + ' must be reachable in portrait')
    }
    await screenshot(page, 'annotation-portrait')
    await page.setViewportSize({width:1024,height:768})
    await page.locator('#fold').click()
    const pin = page.locator('.pd-note-pin')
    await pin.waitFor()
    const original = await pin.boundingBox()
    await mark()
    await undo.tap()
    assert.equal(await pin.count(), 1, 'unfinished selection must take priority')
    await undo.tap()
    await pin.waitFor({state:'detached'})
    await redo.tap()
    await pin.waitFor()
    assert.deepEqual(await pin.boundingBox(), original)
    await redo.tap()
    await preview.first().waitFor({state:'attached'})
    await undo.tap()
    await circle(page, await target.boundingBox(), 'finger-tap')
    assert.equal(await redo.isDisabled(), true, 'new annotation invalidates the previous redo branch')
    await page.locator('#question-kind').click()
    await page.locator('#comment').fill('保留文字、图片和笔迹')
    await page.locator('#photos').setInputFiles({ name: '附图.png', mimeType: 'image/png', buffer: Buffer.from(png,'base64') })
    await page.locator('#photo-strip img').waitFor()
    await page.locator('#expand').click()
    await page.locator('#toggle-ink').click()
    await stroke(page, page.locator('#note-ink canvas.dw-ink'))
    await page.locator('#undo-open').tap()
    await page.locator('#editor').waitFor({state:'hidden'})
    await page.waitForFunction(() => document.querySelectorAll('.pd-note-pin').length === 1)
    await screenshot(page, 'annotation-history')
    await redo.tap()
    const question = page.getByRole('button', {name:'打开批注 问 1',exact:true})
    await question.click()
    assert.equal(await page.locator('#comment').inputValue(),'保留文字、图片和笔迹')
    assert.equal(await page.locator('#photo-strip img').count(),1)
    assert.equal(await page.locator('#note-ink button[data-tool=undo]').isEnabled(),true)
    await page.locator('#editor-done').click()
    await page.waitForFunction(() => document.querySelector('#answer-text').textContent.length > 0)
    assert.equal(await page.locator('#undo-open').isVisible(),false)
    await page.locator('#fold').click()
    await undo.tap()
    await page.waitForFunction(() => document.querySelectorAll('.pd-note-pin').length === 1)
    assert.equal(await question.count(),1)
    assert.ok(await undo.isDisabled())
    await redo.tap()
    await page.locator('#mode').click()
    assert.ok(await undo.isHidden())
    await page.locator('#send-main').click()
    await page.locator('#confirm-review').click()
    await page.waitForFunction(() => !document.querySelector('#review').open)
    assert.equal(submissions.length,2)
    assert.equal(submissions[1].notes[0].text,'这一条要保留')
    assert.equal(submissions[1].notes[0].index,1)
    assert.equal([...docs.values()].filter(d => d.value?.type === 'note').length,2)
    await page.locator('#mode').click()
    assert.ok(await undo.isDisabled() && await redo.isDisabled())
    assert.deepEqual(errors,[])
  } finally {
    await browser?.close()
    server.close()
  }
})
