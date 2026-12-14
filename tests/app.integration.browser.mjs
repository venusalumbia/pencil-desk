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
      sourceVersion: 'a'.repeat(64),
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
  await page.locator('#mark-tools [data-tool=auto]').tap()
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
    await page.locator('#create-note').tap()
    await page.locator('#start-typing').tap()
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
    assert.ok(await page.locator('#editor').isHidden())
    await page.locator('#create-note').tap()
    await page.locator('#editor').waitFor()
    const input = page.locator('#comment')
    assert.equal(await input.evaluate(el => document.activeElement === el), false)
    // A direct Pencil tap on a textarea may start handwriting assistance
    // without showing the keyboard. Require the same click path as Summary.
    const entry = page.locator('#editor #start-typing')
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
    await page.locator('#create-note').click()
    if (await page.locator('#start-typing').isVisible()) await page.locator('#start-typing').tap()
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
    await page.locator('#reader').getByText('重复定位', { exact: true }).waitFor()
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
    const exact = submissions[0].notes[0].sourceRef
    assert.equal(exact.version,'a'.repeat(64))
    assert.deepEqual(exact.ranges.map(r=>history.messages[1].text.slice(...r)),['重复定位'])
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
    assert.equal(await page.locator('#comment').evaluate(el => document.activeElement === el), false)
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
    assert.ok(await page.locator('#send-main').isEnabled())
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
    await page.locator('#notes-toggle').click()
    await fits(page, '#rail')
    await page.locator('#archive > summary').click()
    await page.evaluate(()=>localStorage.setItem('pencil.keyboardOnOpen','on'))
    await page.locator('#past-notes button').filter({ hasText: '消息附图' }).click()
    assert.ok(await page.locator('#comment').evaluate(el=>el.readOnly && document.activeElement!==el))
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
      for (const tool of [null,'auto']) for (const scenario of ['normal', 'missing first end', 'late capture loss', 'late touch end',
        'native circle missing end', 'pointer circle missing end', 'finger reuses id',
        'native only', 'native first', 'pointer cancelled', 'cancel and retry', 'pointer only']) {
        view.setMode(false)
        view.setTool(tool)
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
        if (tool) {
          if (created.length || view.count() !== 2) failures.push(scenario + ': expected two pending marks')
          view.createNote()
          if (created.length !== 1 || created[0].quote !== '示例文本') failures.push(scenario + ': expected one group')
        } else if (created.length !== 1 || created[0].quote !== '示例文本' ||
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
    await page.locator('#create-note').tap()
    await page.locator('#start-typing').tap()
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
    // Rotation and closing the editor can both queue a pin layout.
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
    const original = await pin.boundingBox()
    assert.ok(original && original.width>0)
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

test('bilingual dictation edits drafts, isolates sessions and falls back to keyboard dictation', async () => {
  const engines = await import(process.env.PLAYWRIGHT_MODULE || 'playwright')
  const engine = process.env.TEST_BROWSER || 'chromium'
  const { server, submissions, docs } = fixture()
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  const browser = await engines[engine].launch({
    executablePath: engine === 'chromium' ? process.env.CHROME_BIN : undefined
  })
  try {
    const page = await browser.newPage({ viewport: { width: 1024, height: 768 }, hasTouch: true, isMobile: true })
    page.setDefaultTimeout(3500)
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    await page.addInitScript(() => {
      window.sessions = []
      // WebKit's prefixed interface, including events arriving after abort.
      Object.defineProperty(window, 'SpeechRecognition', { value: undefined })
      Object.defineProperty(window, 'webkitSpeechRecognition', { value: location.search ? undefined : class {
        start() { sessions.push(this); this.onstart() }
        stop() { this.stopped = true }
        abort() { this.aborted = true }
        say(...results) {
          this.onresult?.({ resultIndex: 0, results: results.map(([transcript, isFinal]) =>
            Object.assign([{ transcript }], { isFinal })) })
        }
      } })
    })
    const url = 'http://127.0.0.1:' + server.address().port + '/'
    await page.goto(url)
    await page.locator('#reader').getByText('重复定位', { exact: true }).waitFor()
    const editor = page.locator('#editor')
    const mic = editor.locator('.voice-mic')
    const text = page.locator('#comment')
    await page.locator('#mode').click()
    await circle(page, await page.locator('.pd-message-body strong').boundingBox(), 'touch-first')
    assert.ok(await mic.isVisible())
    await text.fill('请改这里。')
    await text.evaluate(el => el.setSelectionRange(1, 4))
    await mic.tap()
    assert.equal(await page.evaluate(() => sessions[0].lang), 'zh-CN')
    await page.evaluate(() => sessions[0].say(['调整', false]))
    assert.equal(await text.inputValue(), '请改这里。')
    assert.match(await editor.locator('.voice-status').innerText(), /调整/)
    await screenshot(page, 'mic-active')
    await page.evaluate(() => sessions[0].say(['调整布局', true], ['和', false]))
    await mic.tap()
    assert.equal(await page.evaluate(() => sessions[0].stopped), true)
    await page.evaluate(() => {
      sessions[0].say(['调整布局', true], ['和颜色', true])
      sessions[0].onend()
    })
    assert.equal(await text.inputValue(), '请调整布局和颜色。')
    await editor.locator('.voice-lang').selectOption('en-US')
    await page.locator('#question-kind').click()
    await mic.tap()
    assert.ok(await page.locator('#editor-done').isDisabled())
    await page.evaluate(() => sessions[1].say(['why', false]))
    await page.locator('#fold').tap()
    assert.equal(await page.evaluate(() => sessions[1].aborted), true)
    await page.locator('#round-summary').tap()
    const summary = page.locator('#summary-text')
    const speak = page.locator('#summary-editor .voice-mic')
    await speak.tap()
    assert.equal(await page.evaluate(() => sessions[2].lang), 'en-US')
    await page.evaluate(() => {
      sessions[1].say(['unrelated', true])
      sessions[2].say(['Review', true])
      sessions[2].say(['Review', true], ['layout', true])
      sessions[2].onend()
    })
    assert.equal(await summary.inputValue(), 'Review layout')
    await speak.tap()
    await page.evaluate(() => sessions[3].onerror({error:'not-allowed'}))
    assert.match(await page.locator('#summary-editor .voice-status').innerText(), /权限|允许/)
    assert.equal(await summary.inputValue(), 'Review layout')
    await speak.tap()
    await page.evaluate(() => sessions.at(-1).say(['x'.repeat(6001), true]))
    assert.match(await page.locator('#summary-editor .voice-status').innerText(), /字数/)
    assert.equal(await summary.inputValue(), 'Review layout')
    await page.locator('#close-summary').tap()
    await page.getByRole('button', { name: '打开批注 问 1', exact: true }).tap()
    assert.equal(await text.inputValue(), '请调整布局和颜色 why。')
    await page.locator('#editor-done').tap()
    await page.locator('#answer-area').waitFor()
    assert.ok(await mic.isHidden())
    assert.equal(submissions.length, 1)
    assert.equal(submissions[0].notes[0].text, '请调整布局和颜色 why。')
    assert.equal(docs.get('summary-round-1').value.text, 'Review layout')
    await page.goto(url+'?fallback')
    await page.locator('#reader').getByText('重复定位', { exact: true }).waitFor()
    await page.locator('#round-summary').tap()
    await speak.tap()
    assert.equal(await summary.evaluate(el => document.activeElement === el), true)
    assert.match(await page.locator('#summary-editor .voice-status').innerText(), /键盘/)
    assert.equal(await page.evaluate(() => sessions.length), 0)
    await page.locator('#close-summary').tap()
    // A LAN HTTP origin must not attempt direct recording, even if the
    // browser exposes the constructor. Route only this test host to the fixture.
    await page.route('http://desk.test/**', async route => {
      const target = new URL(route.request().url())
      const response = await route.fetch({ url: url.slice(0,-1) + target.pathname + target.search })
      await route.fulfill({ response })
    })
    await page.goto('http://desk.test/')
    assert.equal(await page.evaluate(() => isSecureContext), false)
    await page.locator('#reader').getByText('重复定位', { exact: true }).waitFor()
    await page.locator('#mode').tap()
    await circle(page, await page.locator('.pd-message-body strong').boundingBox())
    await mic.tap()
    assert.equal(await text.evaluate(el => document.activeElement === el), true)
    assert.ok(await editor.locator('.voice-lang').isHidden())
    assert.equal(await page.evaluate(() => sessions.length), 0)
    await screenshot(page, 'mic-keyboard')
    await page.keyboard.insertText('改用英文标题 English title')
    await page.locator('#fold').tap()
    await page.locator('.draft-group button').tap()
    assert.equal(await text.inputValue(), '改用英文标题 English title')
    assert.deepEqual(errors, [])
  } finally {
    await browser.close()
    server.close()
  }
})

test('list markers, literal numbering and headings target structures; SSE appends during editing', async () => {
  const engines = await import(process.env.PLAYWRIGHT_MODULE || 'playwright')
  const engine = process.env.TEST_BROWSER || 'chromium'
  const {server,submissions} = fixture()
  const original = history.messages[1].text
  history.messages[1].text = '## 优化计划\n\n1. 输入\n2. **特征提取**\n   - 子步骤\n3. 训练\n\n① 读取\n② **清洗数据**\n③ 保存'
  await new Promise(done => server.listen(0,'127.0.0.1',done))
  let browser
  try {
    browser = await engines[engine].launch({executablePath: engine === 'chromium' ? process.env.CHROME_BIN : undefined})
    const page = await browser.newPage({viewport:{width:1024,height:768},hasTouch:true,isMobile:true})
    page.setDefaultTimeout(3500)
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    await page.addInitScript(() => {
      window.EventSource = class {
        constructor(url) { window.feed = this; this.url = url; setTimeout(() => this.onopen?.(), 0) }
        close() { this.closed = true }
      }
    })
    await page.goto('http://127.0.0.1:'+server.address().port)
    await page.getByText('优化计划',{exact:true}).waitFor()
    await page.locator('#mode').click()
    const marker = page.locator('ol > li > .pd-marker').nth(1)
    assert.equal(await marker.count(),1)
    await circle(page,await marker.boundingBox())
    assert.match(await page.locator('#quote').innerText(),/整项.*特征提取/)
    await page.locator('#comment').fill('换一个')
    assert.equal(await page.evaluate(() => feed.url),'/api/events?thread=test-fixture')
    await page.route('**/api/history*', route => route.fulfill({json:{title:'测试',base:'"fixture1"',keep:2,
      messages:[{id:'new',role:'assistant',text:'推送新增内容'}]},headers:{ETag:'"fixture2"'}}))
    await page.evaluate(() => feed.onmessage({data:'history'}))
    await page.getByText('推送新增内容',{exact:true}).waitFor({timeout:2000})
    assert.equal(await page.locator('#comment').inputValue(),'换一个')
    assert.equal(await page.locator('#reader ol > li').count(),3)
    await page.locator('#fold').tap()
    await circle(page,await page.locator('.pd-message-body h2').evaluate(el => {
      const range = document.createRange()
      range.selectNodeContents(el)
      return range.getBoundingClientRect().toJSON()
    }))
    assert.match(await page.locator('#quote').innerText(),/整节.*优化计划/)
    await page.locator('#fold').tap()
    const literal = await page.locator('.pd-message-body p').filter({hasText:'清洗数据'}).evaluate(el => {
      const node = [...el.childNodes].find(x => x.textContent.includes('②'))
      const r = document.createRange()
      r.setStart(node,0);r.setEnd(node,1)
      return r.getBoundingClientRect().toJSON()
    })
    await circle(page,literal)
    assert.match(await page.locator('#quote').innerText(),/整项.*清洗数据/)
    await page.locator('#fold').tap()
    await page.locator('#mode').click()
    await page.locator('#send-main').click()
    await page.locator('#confirm-review').click()
    await page.waitForFunction(() => !document.querySelector('#review').open)
    const notes = submissions[0].notes
    assert.deepEqual(notes.map(n=>n.locator.kind),['item','section','item'])
    assert.deepEqual(notes.map(n=>n.sourceRef.ranges.map(r=>history.messages[1].text.slice(...r))),[
      ['2. **特征提取**\n   - 子步骤'], [history.messages[1].text], ['② **清洗数据**']
    ])
    assert.equal(notes[0].locator.label,'2.')
    assert.equal(notes[0].locator.heading,'优化计划')
    assert.equal(notes[0].images.length,0)
    assert.ok(notes.every(n=>n.messageId==='r' && !n.context))
    await page.unroute('**/api/history*')
    await page.route('**/api/history*', route => route.fulfill({json:{title:'回到前台',
      messages:[...history.messages,{id:'new',role:'assistant',text:'推送新增内容'},{id:'long',role:'user',text:'中间消息\n'.repeat(50)},{id:'reconnected',role:'assistant',text:'重连成功'}]},headers:{ETag:'"fresh"'}}))
    await page.evaluate(() => {
      const old = window.feed
      window.dispatchEvent(new Event('online'))
      if (!old.closed || old === window.feed) throw Error('old stream still active')
      window.feed.onmessage({data:'ready'})
    })
    await page.getByText('重连成功',{exact:true}).waitFor({timeout:2000})
    assert.equal(await page.getByText('推送新增内容',{exact:true}).count(),1)
    const jump = page.locator('#jump-latest')
    assert.ok(await jump.isVisible())
    await jump.tap()
    assert.ok(await jump.isHidden())
    await fits(page, '[data-message-id="reconnected"]')
    assert.deepEqual(errors,[])
  } finally {
    history.messages[1].text = original
    await browser?.close()
    server.close()
  }
})

test('grouped marks: edge snap, braces, undo, settings, badges, one payload',async () => {
  const engines = await import(process.env.PLAYWRIGHT_MODULE || 'playwright')
  const engine = process.env.TEST_BROWSER || 'chromium'
  const {server,submissions}=fixture()
  const original=history.messages[1].text
  const source='前文。**刷新 iPad 网页即可体验。**\n\n1. 调整工具位置\n2. 优化下划线\n3. 支持连续标画\n4. 延后功能'
  history.messages[1].text=source
  await new Promise(ok=>server.listen(0,'127.0.0.1',ok))
  const browser=await engines[engine].launch({executablePath:engine==='chromium'?process.env.CHROME_BIN:undefined})
  try {
    const page=await browser.newPage({viewport:{width:1100,height:774},hasTouch:true,isMobile:true})
    page.setDefaultTimeout(3200)
    const errors=[]
    page.on('pageerror',e=>errors.push(e.message))
    const $=s=>page.locator(s)
    await page.goto('http://127.0.0.1:'+server.address().port)
    await $('.pd-message-body strong').waitFor()
    await $('#mode').tap()
    await $('#mark-tools [data-tool=auto]').tap()
    const create=$('#create-note')
    assert.ok(await create.isVisible())
    assert.ok((await create.boundingBox()).x<180)
    assert.ok(await create.isDisabled())
    async function pen(points) {
      await page.mouse.move(...points[0])
      await page.mouse.down()
      for(const pt of points.slice(1)) await page.mouse.move(...pt,{steps:4})
      await page.mouse.up()
    }
    const r=await $('.pd-message-body strong').boundingBox()
    const y=r.y+r.height+2
    await pen([[r.x+1,y],[r.x+38,y+7],[r.x+90,y],[r.x+r.width+34,y]])
    const first=await $('ol li').first().boundingBox(), last=await $('ol li').nth(2).boundingBox()
    const x=first.x-42, top=first.y-1, bottom=last.y+last.height*0.24, mid=(top+bottom)/2
    await pen([[x+7,top],[x,top+7],[x,mid-9],[x-8,mid],[x,mid+7],[x,bottom-6],[x+6,bottom]])
    assert.match(await create.innerText(),/2 笔/)
    assert.ok(await $('#editor').isHidden())
    await $('#undo-annotation').tap()
    assert.match(await create.innerText(),/1 笔/)
    await $('#redo-annotation').tap()
    assert.match(await create.innerText(),/2 笔/)
    await screenshot(page,'continuous')
    await create.tap()
    await $('#editor').waitFor()
    const box=await $('#editor').boundingBox()
    assert.ok(Math.abs(box.y-8)<2 && Math.abs(box.x+box.width-1092)<2,JSON.stringify(box))
    await $('.pd-main-pin').waitFor()
    assert.equal(await $('.pd-main-pin').count(),1)
    assert.deepEqual(await $('.pd-mini-pin').allTextContents(),['1','1'])
    await $('#fold').tap()
    await $('.pd-mini-pin').last().tap()
    await $('#editor').waitFor()
    await $('.pd-highlight').waitFor({state:'attached'})
    assert.equal(await $('.pd-highlight').count(),1)
    await $('#question-kind').tap()
    await $('.pd-mini-pin.pd-question').first().waitFor()
    assert.deepEqual(await $('.pd-mini-pin').allTextContents(),['问 1','问 1'])
    await $('#normal-kind').tap()
    await $('#fold').tap()
    await $('#undo-annotation').tap()
    await $('.pd-main-pin').waitFor({state:'detached'})
    assert.equal(await $('.pd-main-pin').count(),0)
    await $('#redo-annotation').tap()
    await $('.pd-main-pin').waitFor()
    await $('#preferences-open').tap()
    await $('#auto-expand').uncheck()
    await $('#pref-close').tap()
    const large=await $('.pd-main-pin').boundingBox()
    const small=await $('.pd-mini-pin').first().boundingBox()
    assert.ok(Math.abs((large.y+large.height/2)-(small.y+small.height/2))>10 || small.x<r.x,
      'a badge should not cover the automatic arrow')
    await screenshot(page,'group')
    await $('#mode').tap()
    await $('#send-main').tap()
    await $('#confirm-review').tap()
    await page.waitForFunction(()=>!document.querySelector('#review').open)
    const batch=submissions[0].notes
    assert.equal(batch.length,1)
    const refs=batch[0].targets
    assert.equal(refs[0].quote.trim(),'刷新 iPad 网页即可体验。')
    assert.equal(refs[1].locator.kind,'lines')
    assert.equal(batch[0].images.length,0)
    const selected=refs[1].sourceRef.ranges.map(r=>source.slice(...r)).join('')
    assert.match(selected,/调整工具位置[\s\S]*支持连续标画/)
    assert.doesNotMatch(selected,/延后功能/)
    await page.reload()
    await $('.pd-mini-pin').last().waitFor()
    await $('#mode').tap()
    assert.equal(await page.evaluate(()=>localStorage.getItem('pencil.autoExpand')),'off')
    await page.setViewportSize({width:820,height:1100})
    await $('#mark-tools [data-tool="line"]').tap()
    const a=await $('ol li').first().boundingBox(), b=await $('ol li').nth(1).boundingBox()
    await pen([[a.x+200,a.y],[a.x+200,b.y+b.height]])
    await create.tap()
    assert.ok(await $('#editor').isHidden())
    await $('.pd-main-pin').nth(1).waitFor()
    assert.equal(await $('.pd-main-pin').count(),2)
    await screenshot(page,'continuous-portrait')
    await $('[data-tool="free"]').tap()
    await pen([[a.x+420,a.y],[a.x+460,a.y+32]])
    await pen([[a.x+460,a.y],[a.x+420,a.y+32]])
    assert.ok(await create.isHidden())
    await $('.pd-free-stroke').nth(1).waitFor({state:'attached'})
    assert.equal(await $('.pd-main-pin').count(),2)
    await $('#mark-tools [data-tool="line"]').tap()
    for (const index of [2,3]) {
      const line=await $('ol li').nth(index).evaluate(el=>{
        const range=document.createRange()
        range.selectNodeContents(el)
        const {x,right,bottom}=range.getBoundingClientRect()
        return {x,right,bottom}
      })
      await pen([[line.x+1,line.bottom+1],[line.right+5,line.bottom+1]])
    }
    await create.tap()
    await $('.pd-main-pin').nth(2).waitFor()
    await $('#mode').tap()
    await $('#send-main').tap()
    await $('#confirm-review').tap()
    await page.waitForFunction(()=>!document.querySelector('#review').open)
    const [vertical,lines,free]=submissions[1].notes
    assert.equal(vertical.locator.kind,'lines')
    assert.equal(free.freeInk,true)
    assert.equal(lines.index,2)
    assert.equal(free.images.length,1)
    const dimensions=await page.evaluate(async src=>{
      const img=new Image()
      img.src=src
      await img.decode()
      return [img.width,img.height]
    },free.images[0])
    assert.ok(dimensions[0]>dimensions[1],'nearby free strokes should share one crop')
    assert.deepEqual(lines.targets.map(t=>t.quote),['支持连续标画','延后功能'])
    assert.deepEqual(errors,[])
  } finally {
    history.messages[1].text=original
    await browser.close()
    server.close()
  }
})

test('line tool previews and saves the same snapped Pencil endpoints without distorting diagonals', async () => {
  const engines = await import(process.env.PLAYWRIGHT_MODULE || 'playwright')
  const engine = process.env.TEST_BROWSER || 'chromium'
  const {server} = fixture()
  await new Promise(ok => server.listen(0,'127.0.0.1',ok))
  const browser = await engines[engine].launch({executablePath:engine==='chromium'?process.env.CHROME_BIN:undefined})
  try {
    const page = await browser.newPage({viewport:{width:1024,height:768},hasTouch:true,isMobile:true})
    page.setDefaultTimeout(4500)
    const $ = s => page.locator(s)
    await page.goto('http://127.0.0.1:'+server.address().port)
    const target = $('.pd-message-body strong')
    await target.waitFor()
    await $('#mode').tap()
    assert.deepEqual(await $('#mark-tools button').allTextContents(),['直线','自动识别','自由标画'])
    const line = $('#mark-tools [data-tool="line"]')
    const hint = $('#line-hint')
    const r = await target.boundingBox()
    assert.equal(await line.getAttribute('aria-pressed'),'true')
    assert.ok(await hint.isVisible())
    assert.match(await hint.innerText(),/横划.*文字.*竖划.*多行/)
    assert.ok((await hint.boundingBox()).y < 240)
    assert.equal(await hint.evaluate(el=>getComputedStyle(el).pointerEvents),'none')
    assert.deepEqual(await target.boundingBox(),r)
    await $('#mark-tools [data-tool="free"]').tap()
    assert.ok(await hint.isHidden())
    await line.tap()
    async function pen(type, x, y) {
      await target.evaluate((el,[type,clientX,clientY])=>{
        el.dispatchEvent(new PointerEvent(type,{pointerId:21,pointerType:'pen',button:0,
          clientX,clientY,bubbles:true,cancelable:true}))
      },[type,x,y])
    }
    async function geometry(index) {
      await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))))
      const d = await $('.pd-preview').nth(index).getAttribute('d')
      const numbers = d.match(/-?[\d.]+/g).map(Number)
      assert.equal(numbers.length,4,d)
      return numbers
    }
    const y = r.y+r.height+1
    await pen('pointerdown',r.x+r.width,y)
    // 42/200 is just inside 12 degrees, 43/200 just outside.
    await pen('pointermove',r.x+r.width+200,y+42)
    const longLine = await geometry(0)
    assert.equal(longLine[1],longLine[3])
    await pen('pointermove',r.x+r.width+200,y+43)
    const outside = await geometry(0)
    assert.ok(Math.abs(outside[3]-outside[1]-43)<0.1)
    await pen('pointermove',r.x+35,y-20)
    await pen('pointermove',r.x,y+3)
    const horizontal = await geometry(0)
    assert.equal(horizontal[1],horizontal[3])
    assert.ok(horizontal[0]>horizontal[2])
    await pen('pointerup',r.x,y+3)
    assert.deepEqual(await geometry(0),horizontal)
    await pen('pointerdown',r.x-100,y+1)
    await pen('pointermove',r.x-75,y-20)
    await pen('pointermove',r.x-89,y-49)
    const tilted = await geometry(1)
    assert.ok(Math.abs(tilted[2]-tilted[0]-11)<0.1)
    await pen('pointermove',r.x-90,y-49)
    // Even if WebKit drops the up event, the new down must preserve this endpoint.
    await pen('pointerdown',r.x+90,y)
    const vertical = await geometry(1)
    assert.equal(vertical[0],vertical[2])
    assert.ok(vertical[1]>vertical[3])
    await pen('pointermove',r.x+127,y-29)
    await pen('pointerup',r.x+155,y+30)
    const diagonal = await geometry(2)
    assert.ok(Math.abs(diagonal[2]-diagonal[0]-65)<0.1)
    assert.ok(Math.abs(diagonal[3]-diagonal[1]-30)<0.1)
    await $('#undo-annotation').tap()
    await $('#redo-annotation').tap()
    assert.deepEqual(await geometry(2),diagonal)
    await hint.waitFor({state:'hidden'})
    assert.equal(await line.getAttribute('aria-pressed'),'true')
    await $('#create-note').tap()
    await $('.pd-main-pin').waitFor()
    const ink = await $('[data-note-ink]').evaluateAll(paths=>paths.map(p=>p.getAttribute('d').match(/-?[\d.]+/g).map(Number)))
    assert.deepEqual(ink,[horizontal,vertical,diagonal])
  } finally {
    await browser.close()
    server.close()
  }
})

test('free ink: central check, separate cross, handwritten formula, review and persistence',async () => {
  const engine = process.env.TEST_BROWSER || 'chromium'
  const engines = await import(process.env.PLAYWRIGHT_MODULE || 'playwright')
  const {server,submissions}=fixture()
  const old=history.messages[1]
  const source='前一句保留。**中间这句话采纳**。末句不选。\n\n1. 拒绝此项\n2. 无关内容不上传\n\n下面是一个公式'
  history.messages[1]={...old,text:source,images:[]}
  await new Promise(ok=>server.listen(0,'127.0.0.1',ok))
  const browser=await engines[engine].launch({executablePath:engine==='chromium'?process.env.CHROME_BIN:undefined})
  try {
    const page=await browser.newPage({viewport:{width:1100,height:774},hasTouch:true,isMobile:true})
    const errors=[]
    page.on('pageerror',e=>errors.push(e.message))
    page.setDefaultTimeout(4600)
    const $=s=>page.locator(s)
    await page.goto('http://127.0.0.1:'+server.address().port)
    const text=$('.pd-message-body strong')
    await text.waitFor()
    const free=$('#mark-tools [data-tool=free]')
    await $('#mode').tap()
    await free.tap()
    assert.ok(await $('#create-note').isHidden())
    async function draw(points,kind='pen') {
      await text.evaluate((el,{points,kind})=>{
        const pen=(type,[clientX,clientY])=>el.dispatchEvent(new PointerEvent(type,{
          bubbles:true,cancelable:true,pointerId:7,isPrimary:true,button:0,pointerType:kind,clientX,clientY
        }))
        pen('pointerdown',points[0])
        points.slice(1).forEach(p=>pen('pointermove',p))
        pen('pointerup',points.at(-1))
      },{points,kind})
    }
    const r=await text.boundingBox(), x=r.x+30,y=r.y
    await draw([[x,y],[x+30,y]],'touch')
    assert.equal(await $('.pd-free-stroke').count(),0)
    await draw([[x,y+9],[x+7,y+19],[x+28,y-2]])
    const row=await $('ol li').first().boundingBox()
    const a=row.x-39,b=row.y+2
    await draw([[a,b],[a+20,b+20]])
    await draw([[a+20,b],[a,b+20]])
    await $('#undo-annotation').tap()
    await page.waitForFunction(()=>document.querySelectorAll('.pd-free-stroke').length===2)
    await $('#redo-annotation').tap()
    await $('.pd-free-stroke').nth(2).waitFor({state:'attached'})
    await $('#free-eraser').tap()
    await draw([[x+3,y+12],[x+5,y+14]])
    await page.waitForFunction(()=>document.querySelectorAll('.pd-free-stroke').length===2)
    await $('#undo-annotation').tap()
    await $('#free-pen').tap()
    assert.ok(await $('#editor').isHidden())
    assert.equal(await $('.pd-note-pin').count(),0)
    await $('#send-main').tap()
    assert.deepEqual(await $('.free-choice').evaluateAll(nodes=>nodes.map(n=>n.value)),['accept','reject'])
    assert.ok((await $('#review-list').innerText()).includes('中间这句话采纳'))
    await $('.free-choice').first().selectOption('image')
    await $('.free-crop').first().waitFor()
    await $('#cancel-review').tap()
    await page.reload()
    await $('.pd-free-stroke').nth(2).waitFor({state:'attached'})
    await $('#mode').tap()
    await free.tap()
    const f=await $('.pd-message-body p').last().boundingBox()
    const u=f.x+180,v=f.y
    await draw([[u-14,v],[u-14,v+20]])
    await draw([[u,v],[u+20,v+20]])
    await draw([[u+20,v],[u,v+20]])
    await draw([[u+31,v],[u+40,v],[u+30,v+20],[u+41,v+20]])
    await $('#mode').tap()
    const start=Date.now()
    await $('#send-main').tap()
    await $('.free-crop').first().waitFor()
    await screenshot(page,'free-review')
    await $('#confirm-review').tap()
    await page.waitForFunction(()=>!document.querySelector('#review').open)
    const n=submissions[0].notes[0]
    assert.equal(n.freeInk,true)
    assert.deepEqual(n.targets.map(t=>t.intent),['accept','reject','image'])
    assert.equal(n.images.length,1)
    assert.ok(n.text.includes('采纳') && n.text.includes('不采纳'))
    assert.doesNotMatch(JSON.stringify(n),/前一句保留|末句不选|无关内容不上传/)
    assert.equal(n.targets[0].sourceRef.ranges.map(r=>source.slice(...r)).join(''),'中间这句话采纳。')
    assert.match(n.targets[1].quote,/拒绝此项/)
    console.log('fixture review+submit ms / image chars / non-image JSON chars',Date.now()-start,n.images[0].length,JSON.stringify({...n,images:[]}).length)
    assert.deepEqual(errors,[])
  } finally {
    history.messages[1]=old
    await browser.close()
    server.close()
  }
})

test('free ink: long reply, connected arrow, isolated words and symbol-only payload',async()=>{
  const engines=await import(process.env.PLAYWRIGHT_MODULE || 'playwright')
  const engine=process.env.TEST_BROWSER || 'chromium'
  const {server,submissions}=fixture()
  const old=history.messages[1]
  const source=Array.from({length:100},(_,i)=>'第'+i+'段。保留这一项。'+'不相关的背景文字'.repeat(5)).join('\n\n')
  history.messages[1]={...old,text:source,images:[]}
  await new Promise(ok=>server.listen(0,'127.0.0.1',ok))
  const browser=await engines[engine].launch({executablePath:engine==='chromium'?process.env.CHROME_BIN:undefined})
  try {
    const page=await browser.newPage({viewport:{width:1100,height:774},hasTouch:true,isMobile:true})
    const $=s=>page.locator(s)
    page.setDefaultTimeout(6000)
    await page.goto('http://127.0.0.1:'+server.address().port)
    await $('.pd-message-body p').last().waitFor()
    await $('#mode').tap()
    await $('#mark-tools [data-tool=free]').tap()
    const para=$('.pd-message-body p').last()
    const mark=async (arrows)=>para.evaluate((el,arrows)=>{
      const draw=pts=>{
        function move(type,[clientX,clientY]) {
          el.dispatchEvent(new PointerEvent(type,{pointerType:'pen',pointerId:3,bubbles:true,cancelable:true,button:0,clientX,clientY}))
        }
        move('pointerdown',pts[0])
        for (const p of pts.slice(1)) move('pointermove',p)
        move('pointerup',pts.at(-1))
      }
      const rect=el.getBoundingClientRect()
      const x=rect.left+90, y=rect.top+12
      if (!arrows) return draw([[x,y],[x+7,y+9],[x+25,y-9]])
      draw([[x,y-10],[x-11,y],[x,y+12],[x+28,y],[x,y-10]])
      draw([[x+28,y],[x+200,y-160]])
      draw([[x+180,y-156],[x+200,y-160],[x+197,y-138]])
      for (let i=0;i<5;i++) {
        const a=x+270+i*64
        draw([[a,y-55],[a+15,y-55],[a+9,y-33],[a+25,y-33]])
      }
    },arrows)
    await mark(false)
    await $('#mode').tap()
    await $('#send-main').tap()
    await $('#confirm-review').tap()
    await page.waitForFunction(()=>!document.querySelector('#review').open)
    const n=submissions[0].notes[0]
    assert.equal(n.images.length,0)
    assert.match(n.text,/采纳.*保留这一项/)
    assert.match(n.text,/第199行/,'identical repeated sentences must carry a position')
    assert.doesNotMatch(n.text,/不相关/)
    await $('#mode').tap()
    await $('#mark-tools [data-tool=free]').tap()
    await mark(true)
    await screenshot(page,'free-dock')
    await $('#mode').tap()
    const result=await page.evaluate(async()=>{
      const start=performance.now()
      document.querySelector('#send-main').click()
      while(document.querySelector('#confirm-review').disabled) {
        if (performance.now()-start>5000) throw Error('crop timeout')
        await new Promise(r=>requestAnimationFrame(r))
      }
      const imgs=[...document.querySelectorAll('.free-crop')]
      await Promise.all(imgs.map(img=>img.decode()))
      return {ms:Math.round(performance.now()-start),sizes:imgs.map(img=>[img.naturalWidth,img.naturalHeight]),
        chars:imgs.reduce((n,img)=>n+img.src.length,0)}
    })
    console.log(engine,source.length,'chars',result)
    await screenshot(page,'free-long')
    assert.equal(result.sizes.length,2)
    assert.ok(result.sizes.some(([w,h])=>w>=400 && h>=310))
    assert.ok(result.sizes.every(([w,h])=>w<820 && h<540))
    await $('#confirm-review').tap()
    await page.waitForFunction(()=>!document.querySelector('#review').open)
    const visual=submissions[1].notes[0]
    assert.equal(visual.images.length,2)
    assert.doesNotMatch(visual.text,/不相关/)
    const ranges=visual.targets.flatMap(t=>t.sourceRef?.ranges || [])
    assert.ok(ranges.some(([a,b])=>source.slice(a,b).includes("保留这一项")))
    assert.ok(ranges.every(([a])=>a>source.indexOf("第93段")))
  } finally {
    history.messages[1]=old
    await browser.close()
    server.close()
  }
})

test('free tools: second tap opens settings, partial erasure persists and affects only visible ink', async () => {
  const engines=await import(process.env.PLAYWRIGHT_MODULE || 'playwright')
  const engine=process.env.TEST_BROWSER || 'chromium'
  const {server,submissions}=fixture()
  await new Promise(ok=>server.listen(0,'127.0.0.1',ok))
  const browser=await engines[engine].launch({executablePath:engine==='chromium'?process.env.CHROME_BIN:undefined})
  try {
    const page=await browser.newPage({viewport:{width:1100,height:774},hasTouch:true,isMobile:true})
    const errors=[]
    page.on('pageerror',e=>errors.push(e.message))
    page.setDefaultTimeout(4200)
    const $=s=>page.locator(s)
    await page.goto('http://127.0.0.1:'+server.address().port)
    const body=$('.pd-message-body strong')
    await body.waitFor()
    const ink=$('.pd-free-stroke'), panel=$('#free-settings'), pen=$('#free-pen'), eraser=$('#free-eraser')
    const free=$('#mark-tools [data-tool=free]')
    const undo=$('#undo-annotation'), redo=$('#redo-annotation')
    const changeSize=async size=>panel.locator('input').evaluate((el,v)=>{
      el.value=v
      el.dispatchEvent(new Event('input',{bubbles:true}))
    },size)
    await $('#mode').tap()
    await free.tap()
    assert.ok(await panel.isHidden())
    await pen.tap()
    assert.ok(await panel.isVisible())
    await panel.getByRole('button',{name:'紫色'}).tap()
    await changeSize(12)
    assert.equal(await panel.locator('output').innerText(),'12')
    await screenshot(page,'free-pen-settings')
    const rect=await body.boundingBox()
    const x=Math.round(rect.x+260), y=Math.round(rect.y+12)
    async function draw(a,b,c,d) {
      await page.mouse.move(a,b)
      await page.mouse.down()
      await page.mouse.move(c,d)
      await page.mouse.up()
    }
    await draw(x-80,y,x+80,y)
    assert.ok(await panel.isHidden())
    await ink.waitFor({state:'attached'})
    assert.equal(await ink.getAttribute('stroke-width'),'12')
    assert.equal(await ink.getAttribute('stroke'),'#785b92')
    await eraser.tap()
    assert.ok(await panel.isHidden())
    await eraser.tap()
    await panel.getByText('局部擦除').tap()
    await changeSize(26)
    await screenshot(page,'free-eraser-settings')
    await draw(x,y-30,x,y+30)
    const masked=$('.pd-free-stroke[mask]')
    await masked.waitFor({state:'attached'})
    await undo.tap()
    await masked.waitFor({state:'detached'})
    assert.equal(await ink.count(),1)
    await redo.tap()
    await masked.waitFor({state:'attached'})
    await screenshot(page,'free-erased')
    // Cover the remaining fragments with a single partial-erasure gesture.
    await draw(x-90,y,x+90,y)
    await ink.waitFor({state:'detached'})
    assert.equal(await $('#note-count').innerText(),'0')
    await undo.tap()
    await masked.waitFor({state:'attached'})
    await $('#mode').tap()
    await page.waitForFunction(()=>document.querySelector('#save-state').textContent.includes('已保存'))
    await page.reload()
    await masked.waitFor({state:'attached'})
    await $('#mode').tap()
    await free.tap()
    await pen.tap()
    assert.equal(await panel.locator('input').inputValue(),'12')
    await pen.tap()
    assert.ok(await panel.isHidden())
    await eraser.tap()
    await eraser.tap()
    assert.equal(await panel.locator('input').inputValue(),'26')
    assert.equal(await panel.getByText('局部擦除').getAttribute('aria-pressed'),'true')
    await panel.getByText('整条擦除').tap()
    await page.mouse.click(x,y)
    assert.equal(await ink.count(),1,'touching a previously erased hole cannot delete the rest')
    await page.mouse.click(x+50,y+14)
    await ink.waitFor({state:'detached'})
    await undo.tap()
    await masked.waitFor({state:'attached'})
    await $('#mode').tap()
    await $('#send-main').tap()
    await $('#confirm-review').tap()
    await page.waitForFunction(()=>!document.querySelector('#review').open)
    const url=submissions[0].notes[0].images[0]
    const pixels=await page.evaluate(async url=>{
      const img=new Image()
      img.src=url
      await img.decode()
      const c=document.createElement('canvas')
      c.width=img.width
      c.height=img.height
      const ctx=c.getContext('2d')
      ctx.drawImage(img,0,0)
      return [0,90,-90].map(dx=>[...ctx.getImageData(c.width/2+dx,c.height/2,1,1).data])
    },url)
    assert.deepEqual(pixels[0],[255,255,255,255])
    assert.deepEqual(pixels.slice(1),[[120,91,146,255],[120,91,146,255]])
    assert.deepEqual(errors,[])
  } finally {
    await browser.close()
    server.close()
  }
})

test('free ink: a curved margin arrow and a detached underline refer to the same line', async ()=>{
  const engines=await import(process.env.PLAYWRIGHT_MODULE || 'playwright')
  const engine=process.env.TEST_BROWSER || 'chromium'
  const {server}=fixture()
  await new Promise(ok=>server.listen(0,'127.0.0.1',ok))
  const browser=await engines[engine].launch({executablePath:engine==='chromium'?process.env.CHROME_BIN:undefined})
  try {
    const page=await browser.newPage({viewport:{width:1100,height:774}})
    await page.goto('http://127.0.0.1:'+server.address().port)
    const results=await page.evaluate(async()=>{
      const {createConversation}=await import('/conversation.js')
      const {recordStroke}=await import('/free-layer.js')
      const {reviewFree,freePayload}=await import('/free-review.js')
      const host=document.createElement('div')
      host.style.cssText='position:fixed;inset:0;background:white'
      document.body.append(host)
      const view=createConversation(host)
      const text='上文不应被选中。\n\n- **第一项**：请保留这项建议。\n- **第二项**：另一个独立建议。'
      const sourceVersion='a'.repeat(64)
      view.setMessages([{id:'m',text,sourceVersion,role:'assistant'}])
      const body=host.querySelector('.pd-message-body')
      const items=new Map([['m',{body,sourceVersion}]])
      const [first,second]=[...body.querySelectorAll('li')].map(el=>el.getBoundingClientRect())
      const stroke=points=>recordStroke(items,points.map(([x,y])=>({x:first.left+x,y:first.top+y})),{color:'#282c31',penSize:3})
      const line=stroke([[25,24],[39,34],[63,27],[97,37],[139,25]])
      const arrow=stroke([[108,5],[124,-3],[188,-9],[234,-6],[278,4],[303,14]])
      const closeArrow=stroke([[108,19],[124,0],[188,-9],[234,-6],[278,4],[303,14]])
      const head=stroke([[289,0],[316,15],[277,27]])
      const writing=stroke([[341,9],[350,3],[345,26],[354,10],[357,27]])
      const next=stroke([[20,25],[52,35],[89,24],[128,25]].map(([x,y])=>[x,y+second.top-first.top]))
      const show=async strokes=>{
        const groups=view.inspectFree(strokes)
        reviewFree(document.createElement('div'),groups,()=>{})
        await Promise.resolve()
        const n=await freePayload({id:'draft',index:1,groups})
        return {count:n.images.length,caption:n.text,
          refs:n.targets.map(t=>t.sourceRef?.ranges.map(([a,b])=>text.slice(a,b)).join(''))}
      }
      return [await show([line,arrow,head,writing]),await show([writing,head,arrow,line,next]),
        await show([line,writing,arrow]),await show([line,next]),await show([{...line,version:'b'.repeat(64)}]),
        await show([line,closeArrow,head,writing]),await show([line,{...arrow,version:'b'.repeat(64)},head,writing])]
    })
    const [linked,adjacent,noHead,standalone,stale,attached,changed]=results
    const first='第一项：请保留这项建议。',second='第二项：另一个独立建议。'
    assert.equal(linked.count,1)
    assert.deepEqual(linked.refs,[first])
    assert.match(linked.caption,/图1.*第3行/)
    assert.doesNotMatch(linked.caption,/请保留这项建议/)
    assert.equal(adjacent.count,2)
    assert.deepEqual(adjacent.refs.sort(),[first,second].sort())
    assert.ok(noHead.count>1)
    assert.deepEqual(standalone.refs,[first,second])
    assert.deepEqual(stale.refs,[undefined])
    assert.deepEqual(attached,linked)
    assert.ok(changed.count>1)
  } finally {
    await browser.close()
    server.close()
  }
})

test('reverse straight underlines across a visual wrap keep two pins and send one exact quote',async () => {
  const engines = await import(process.env.PLAYWRIGHT_MODULE || 'playwright')
  const engine = process.env.TEST_BROWSER || 'chromium'
  const {server,submissions}=fixture()
  const prior=history.messages[1]
  const source='请继续核对这段话中提到的批注内容是否准确，尤其需要确认上下两行能够正确衔接，建议保留原有编号并将两行划线作为一条连续引文提交给我。'
  history.messages[1]={id:'r',role:'assistant',text:source,sourceVersion:'a'.repeat(64)}
  await new Promise(ok=>server.listen(0,'127.0.0.1',ok))
  let browser
  try {
    browser=await engines[engine].launch({executablePath:engine==='chromium'?process.env.CHROME_BIN:undefined})
    const page=await browser.newPage({viewport:{width:1024,height:768},hasTouch:true,isMobile:true})
    page.setDefaultTimeout(4000)
    const $=s=>page.locator(s)
    await page.goto('http://127.0.0.1:'+server.address().port)
    await $('.pd-message-body p').last().waitFor()
    await $('#mode').tap()
    await $('[data-tool=line]').tap()
    const rows=await $('.pd-message-body p').last().evaluate(p=>{
      const t=p.firstChild,range=document.createRange(),lines=[]
      for(let i=0;i<t.length;i++){
        range.setStart(t,i)
        range.setEnd(t,i+1)
        const r=range.getBoundingClientRect()
        if(!lines.length||Math.abs(lines.at(-1)[0].y-r.bottom)>4) lines.push([])
        lines.at(-1).push({x:r.left+1,end:r.right-1,y:r.bottom+2,i})
      }
      return [lines[0].slice(-7),lines[1].slice(0,7)]
    })
    const span=[rows[0][0].i,rows[1].at(-1).i+1], expected=source.slice(...span)
    for(const pts of [...rows].reverse()){
      await page.mouse.move(pts[0].x,pts[0].y)
      await page.mouse.down()
      await page.mouse.move(pts.at(-1).end,pts[0].y,{steps:8})
      await page.mouse.up()
    }
    await $('#create-note').tap()
    assert.equal(await $('#quote').textContent(),'2 笔 · '+expected)
    await $('.pd-mini-pin').nth(1).waitFor({state:'attached'})
    assert.equal(await $('.pd-mini-pin').count(),2)
    await $('#fold').tap()
    await $('#mode').tap()
    await $('#send-main').tap()
    assert.ok((await $('#review-list').textContent()).includes(expected))
    await $('#confirm-review').tap()
    await page.waitForFunction(()=>!document.querySelector('#review').open)
    const [n]=submissions[0].notes
    assert.equal(n.quote,expected)
    assert.equal(n.targets,undefined)
    assert.deepEqual(n.sourceRef.ranges,[span])
  } finally {
    history.messages[1]=prior
    await browser?.close()
    server.close()
  }
})

test('margin workspace keeps full height, last three topics and a collapsible live draft', async () => {
  const engines = await import(process.env.PLAYWRIGHT_MODULE || 'playwright')
  const engine = process.env.TEST_BROWSER || 'chromium'
  const {server,submissions} = fixture()
  await new Promise(done => server.listen(0,'127.0.0.1',done))
  const browser = await engines[engine].launch({executablePath:engine==='chromium'?process.env.CHROME_BIN:undefined})
  try {
    const page=await browser.newPage({viewport:{width:1180,height:820},hasTouch:true,isMobile:true})
    page.setDefaultTimeout(3500)
    const $=selector=>page.locator(selector)
    await page.route('**/api/history*',r=>r.fulfill({json:{...history,messages:[
      ...Array.from({length:5},(_,i)=>({role:'user',id:'q'+i,text:'之前的问题 '+i})),...history.messages]}}))
    await page.goto('http://127.0.0.1:'+server.address().port)
    await $('.pd-message-body strong').waitFor()
    const reader=()=>$('#reader').boundingBox()
    const initial=await reader()
    assert.equal(initial.height,820)
    assert.ok(initial.x>=54 && initial.x<=84)
    assert.ok((await $('#rail').boundingBox()).x >= initial.x+initial.width-1)
    await $('#menu').tap()
    assert.deepEqual(await $('#outline button:visible').allTextContents(),['查看这段材料。','之前的问题 4','之前的问题 3'])
    await $('#outline-all').tap()
    assert.equal(await $('#outline button:visible').count(),6)
    await $('#close-directory').tap()
    await $('#mode').click()
    assert.deepEqual(await reader(),initial)
    await circle(page,await $('.pd-message-body strong').boundingBox(),'pointer-first')
    await $('#comment').fill('把这里的原理讲清楚')
    await $('#fold').tap()
    const card=$('.draft-group .railitem')
    assert.match(await card.innerText(),/把这里的原理讲清楚/)
    await $('#close-rail').tap()
    assert.ok((await reader()).width > initial.width+140)
    await $('#notes-toggle').tap()
    await card.tap()
    assert.equal(await $('#comment').inputValue(),'把这里的原理讲清楚')
    await $('#fold').tap()
    await $('#mode').tap()
    await page.setViewportSize({width:390,height:844})
    assert.ok(!await $('#rail').isVisible())
    await $('#notes-toggle').tap()
    await fits(page,'#rail')
    await card.tap()
    assert.ok(await $('#editor').isVisible())
    assert.ok(!await $('#rail').isVisible())
    assert.deepEqual(submissions,[])
  } finally {await browser.close(); server.close()}
})

test('send in marking mode guards unfinished strokes, preserves tools on return and exits on receipt',async()=>{
  const engines = await import(process.env.PLAYWRIGHT_MODULE || 'playwright')
  const engine = process.env.TEST_BROWSER || 'chromium'
  const {server,submissions} = fixture()
  await new Promise(done => server.listen(0,'127.0.0.1',done))
  const browser = await engines[engine].launch({executablePath:engine==='chromium'?process.env.CHROME_BIN:undefined})
  try {
    const page=await browser.newPage({viewport:{width:1024,height:670},hasTouch:true,isMobile:true})
    page.setDefaultTimeout(4000)
    const $=selector=>page.locator(selector)
    await page.goto('http://127.0.0.1:'+server.address().port)
    const target=$('.pd-message-body strong'), send=$('#send-main')
    await target.waitFor()
    await $('#mode').tap()
    const tool=()=>$('#mark-tools [aria-pressed=true]').getAttribute('data-tool')
    assert.equal(await tool(),'line')
    assert.ok(await send.isVisible() && await send.isDisabled())
    const box=await send.boundingBox()
    assert.ok(box.x<90 && box.y>500 && box.y+box.height<=670)
    await page.setViewportSize({width:744,height:500})
    for (const el of [$('#create-note'),send]) {
      assert.ok(await el.evaluate(button=>{
        const r=button.getBoundingClientRect()
        return button.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))
      }))
    }
    await page.setViewportSize({width:1024,height:670})
    const r=await target.boundingBox()
    async function underline(){
      await page.mouse.move(r.x,r.y+r.height+1)
      await page.mouse.down()
      await page.mouse.move(r.x+r.width,r.y+r.height+1,{steps:6})
      await page.mouse.up()
    }
    await underline()
    await $('#create-note').tap()
    if (await $('#start-typing').isVisible()) await $('#start-typing').tap()
    await $('#comment').fill('直接发送测试')
    await $('#fold').tap()
    await underline()
    await send.tap()
    assert.ok(!await $('#review').isVisible())
    assert.match(await $('#create-note').innerText(),/1 笔/)
    await $('#undo-annotation').tap()
    await $('#mark-tools [data-tool=auto]').tap()
    await send.tap()
    await $('#cancel-review').tap()
    assert.equal(await tool(),'auto')
    assert.equal(submissions.length,0)
    let firstId
    await page.route('**/api/jobs*', route=>{
      if (route.request().method()!=='POST' || firstId) return route.continue()
      firstId=route.request().postDataJSON().id
      return route.fulfill({status:503,json:{error:'请重试'}})
    })
    await send.tap()
    const failed=page.waitForResponse(r=>r.status()===503)
    await $('#confirm-review').tap()
    await failed
    await $('#confirm-review:enabled').waitFor()
    assert.equal(await tool(),'auto')
    assert.ok(await $('#review').isVisible())
    await $('#confirm-review').tap()
    await page.waitForFunction(()=>!document.querySelector('#review').open)
    assert.equal(submissions.length,1)
    assert.equal(submissions[0].id,firstId)
    assert.equal(submissions[0].notes[0].text,'直接发送测试')
    assert.equal(await $('#mode').getAttribute('aria-pressed'),'false')
    await $('#mode').tap()
    assert.equal(await tool(),'line')
  } finally {await browser.close(); server.close()}
})

test('creation input is separate from reopening, voice retries safely and never submits', async () => {
  const engines=await import(process.env.PLAYWRIGHT_MODULE || 'playwright')
  const engine=process.env.TEST_BROWSER || 'chromium'
  const {server,submissions}=fixture()
  await new Promise(done=>server.listen(0,'127.0.0.1',done))
  const browser=await engines[engine].launch({executablePath:engine==='chromium'?process.env.CHROME_BIN:undefined})
  try {
    const page=await browser.newPage({viewport:{width:1180,height:820},hasTouch:true,isMobile:true})
    page.setDefaultTimeout(3500)
    const $=s=>page.locator(s)
    const tap=s=>$(s).tap()
    const focused=()=>$('#comment').evaluate(el=>document.activeElement===el)
    const count=()=>page.evaluate(()=>sessions.length)
    const set=async s=>{
      await tap('#preferences-open')
      await tap(s)
      await tap('#pref-close')
    }
    const add=async()=>{
      const r=await $('.pd-message-body strong').boundingBox()
      await page.mouse.move(r.x,r.y+r.height+1)
      await page.mouse.down()
      await page.mouse.move(r.x+r.width,r.y+r.height+1,{steps:5})
      await page.mouse.up()
      await tap('#create-note')
    }
    await page.addInitScript(()=>{
      window.sessions=[]
      Object.defineProperty(window,'webkitSpeechRecognition',{value:undefined})
      Object.defineProperty(window,'SpeechRecognition',{value:location.search?undefined:class {
        start(){sessions.push(this); this.onstart()}
        abort(){this.aborted=true}
        say(t){this.onresult({results:[Object.assign([{transcript:t}],{isFinal:false})]})}
      }})
    })
    const url='http://127.0.0.1:'+server.address().port+'/'
    await page.goto(url)
    await $('.pd-message-body strong').waitFor()
    await set('#create-keyboard')
    await tap('#mode')
    await add()
    assert.ok(await focused())
    assert.equal(await count(),0)
    await tap('#fold')
    await tap('.pd-main-pin')
    assert.ok(!await focused())
    await tap('#fold')
    await set('#pin-keyboard')
    await tap('.pd-main-pin')
    assert.ok(await focused())
    await tap('#fold')
    await set('#create-voice')
    await page.reload()
    await $('.pd-main-pin').waitFor()
    await tap('#mode')
    await add()
    assert.equal(await count(),1)
    assert.ok(!await focused())
    await page.evaluate(()=>sessions[0].onerror({error:'not-allowed'}))
    assert.ok(await $('#editor').isVisible())
    assert.match(await $('#editor .voice-status').innerText(),/权限/)
    await tap('#comment-voice button')
    assert.equal(await count(),2)
    await page.evaluate(()=>sessions[1].say('保留这句话'))
    await tap('#fold')
    assert.ok(await page.evaluate(()=>sessions[1].aborted))
    await $('.draft-group .railitem').nth(1).tap()
    assert.ok(await focused())
    await page.evaluate(()=>sessions[1].say('迟到的结果'))
    assert.equal(await $('#comment').inputValue(),'保留这句话')
    assert.equal(await count(),2)
    await tap('#fold')
    await page.goto(url+'?unsupported')
    await $('.pd-main-pin').nth(1).waitFor()
    await tap('#mode')
    await add()
    assert.equal(await count(),0)
    assert.ok(!await focused())
    assert.match(await $('#editor .voice-status').innerText(),/键盘听写/)
    await tap('#comment-voice button')
    assert.ok(await focused())
    assert.deepEqual(submissions,[])
  } finally {await browser.close(); server.close()}
})

test('layout switching keeps the same thread, strokes, tools, draft and review', async () => {
  const engines = await import(process.env.PLAYWRIGHT_MODULE || 'playwright')
  const engine = process.env.TEST_BROWSER || 'chromium'
  const { server, submissions } = fixture()
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  let browser
  try {
    browser = await engines[engine].launch({
      executablePath: engine === 'chromium' ? process.env.CHROME_BIN : undefined
    })
    const page = await browser.newPage({ hasTouch: true, isMobile: true, viewport: {width:1024,height:748} })
    page.setDefaultTimeout(4000)
    const errors = []
    page.on('pageerror', e => { errors.push(e.message); console.error(e.message) })
    const $ = s => page.locator(s)
    const tap = s => $(s).tap()
    const change = async name => {
      await tap('#preferences-open')
      await tap('[data-pref=layout]')
      if (name==='desk' && await $('html').getAttribute('data-layout')==='margin') await screenshot(page,'layout-settings')
      await tap('input[name=layout][value='+name+']')
      await tap('#pref-close')
      assert.equal(await $('html').getAttribute('data-layout'), name)
    }
    const questions = ['如何用 Pencil 添加批注？','自由标画识别','多笔批注的阅读顺序','iPad 突然断网，刚写好的批注会丢吗？怎样设计更放心？']
    const messages = questions.map((text,i)=>({id:'q'+i,role:'user',text}))
    messages.push({
      id:'r',role:'assistant',sourceVersion:'b'.repeat(64),
      text:'## 先保存笔迹，再考虑网络\n\n我建议把保存和发送分开。每一笔**先保存在本机**，等网络恢复后，再把草稿同步到 Mac。这样即使断网，也可以接着写。\n\n| 设备 | 负责的工作 |\n| --- | --- |\n| iPad | 保存笔迹和批注文字 |\n| Mac | 接收草稿，确认发送 |\n| Codex | 处理批注并回答 |\n\n### 断网时，页面应该怎么反馈？\n\n把连接状态放在会话名旁边。断网时只显示「已存本机」，让用户继续写，不弹出打断思路的对话框。\n\n- **还在写**　保持当前滚动位置和笔迹，工具仍然可用。\n- **已写完**　保留本轮批注和总说明，等待恢复后再发送。\n- **已点发送**　先核对 Mac 的接收记录，避免重复提交。\n\n### 重新连上 Mac 之后\n\n回到断线前的那句话，刚才圈出的重点还在，侧边也能看到对应的批注。\n\n可以先验证两种情况。\n\n1. 输入过程中断开网络。\n2. 已经提交，但还没有收到确认。'
    })
    await page.route('**/api/history*', route => route.fulfill({json:{title:'擘画师体验优化',messages}}))
    await page.goto('http://127.0.0.1:'+server.address().port)
    const ref = $('.pd-message-body strong').first()
    await ref.waitFor()
    assert.equal(await $('html').getAttribute('data-layout'),'margin')
    const top = async () => $('[data-message-id=q3]').evaluate(n=>n.getBoundingClientRect().top-document.querySelector('#reader').getBoundingClientRect().top)
    await $('[data-message-id=q3]').evaluate(n=>n.scrollIntoView())
    const before = await top()
    await change('desk')
    assert.ok(Math.abs(await top()-before)<3)
    assert.equal(await $('#outline button').count(),3)
    await tap('#outline-all')
    assert.equal(await $('#outline button').count(),4)
    await tap('#outline-all')
    await tap('#side-collapse')
    await tap('#desk-expand')
    await tap('#mode')
    const box = await ref.boundingBox()
    await page.mouse.move(box.x,box.y+box.height+1)
    await page.mouse.down()
    await page.mouse.move(box.x+box.width,box.y+box.height+1,{steps:10})
    await page.mouse.up()
    assert.ok(await $('#create-note').isEnabled())
    await change('classic')
    assert.equal(await $('#outline button').count(),4)
    await screenshot(page,'layout-classic-tools')
    assert.ok(await $('#create-note').isEnabled())
    await tap('#create-note')
    await $('#editor').waitFor()
    assert.match(await $('#quote').innerText(),/保存在本机/)
    await tap('#start-typing')
    await $('#comment').fill('希望断网时也能继续写。')
    await tap('#editor-done')
    await tap('#undo-annotation')
    assert.ok(await $('#send-main').isDisabled())
    await tap('#redo-annotation')
    await change('desk')
    await fits(page,'#send-main')
    await $('#line-hint').waitFor({state:'hidden'})
    await screenshot(page,'layout-marking')
    await tap('#send-main')
    await $('#review').waitFor()
    assert.match(await $('#review').innerText(),/断网时也能继续写/)
    await tap('#cancel-review')
    await tap('[data-tool=free]')
    await tap('#free-pen')
    await fits(page,'#free-settings')
    await screenshot(page,'layout-free')
    await tap('#free-pen')
    await tap('#mode')
    await tap('#round-summary')
    await $('#summary-text').fill('重点讨论草稿。')
    await tap('#close-summary')
    for (const name of ['desk','classic','margin']) {
      if (name!=='desk') await change(name)
      await $('[data-message-id=q3]').evaluate(n=>n.scrollIntoView())
      await page.waitForTimeout(200)
      await $('#reader').evaluate(el=>{el.scrollTop-=16})
      await screenshot(page,'layout-'+name)
      assert.equal(await $('#note-list .railitem').count(),1)
      for (const s of ['#preferences-open','#sketch-tab','#round-summary','#send-main','#choose-thread']) await fits(page,s)
      await tap('#choose-thread')
      await fits(page,'#thread-picker')
      await tap('#picker-close')
      await tap('#round-summary')
      assert.equal(await $('#summary-text').inputValue(),'重点讨论草稿。')
      await tap('#close-summary')
      await tap('#sketch-tab')
      await $('#sketch-drawing canvas.dw-ink').waitFor()
      await tap('#expand-sketch')
      assert.equal(await $('#side-panel').isVisible(),false)
      assert.equal((await $('#sketch').boundingBox()).width,page.viewportSize().width)
      await tap('#expand-sketch')
      await tap(name==='desk'?'#desk-back':'#read-tab')
      await tap('#mode')
      await tap('#send-main')
      await $('#review').waitFor()
      assert.match(await $('#review').innerText(),/重点讨论草稿/)
      await tap('#cancel-review')
      await tap('#mode')
    }
    await change('classic')
    await page.reload()
    await ref.waitFor()
    assert.equal(await $('html').getAttribute('data-surface'),'classic')
    await page.setViewportSize({width:390,height:770})
    await tap('#classic-menu')
    await fits(page,'#choose-thread')
    await tap('#side-close')
    await tap('#mode')
    await fits(page,'#create-note')
    await fits(page,'#send-main')
    await screenshot(page,'layout-phone')
    await change('desk')
    await fits(page,'#mode')
    await page.setViewportSize({width:820,height:1180})
    await $('#desk-home').waitFor()
    await fits(page,'#create-note')
    await fits(page,'#send-main')
    assert.deepEqual(submissions,[])
    await tap('#send-main')
    await tap('#confirm-review')
    await page.waitForFunction(()=>!document.querySelector('#review').open)
    assert.equal(submissions.length,1)
    assert.equal(submissions[0].notes.length,1)
    assert.equal(submissions[0].notes[0].text,'希望断网时也能继续写。')
    assert.equal(submissions[0].summary,'重点讨论草稿。')
    assert.deepEqual(errors,[])
  } finally {
    await browser?.close()
    await new Promise(done=>server.close(done))
  }
})
