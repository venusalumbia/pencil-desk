import { createDrawing } from './drawing.js'

const board = document.querySelector('#board')
const report = document.querySelector('#counts')
const guard = document.querySelector('#guard')
let canvas, drawing, counts, frame

function show() {
  frame = undefined
  report.textContent = [
    '落笔 ' + counts.pointerdown,
    '抬笔 ' + counts.pointerup,
    '取消 ' + counts.pointercancel,
    '触摸开始 ' + counts.touchstart,
    '保留笔迹 ' + counts.strokes,
  ].join(' · ')
}
function schedule() {
  frame ??= requestAnimationFrame(show)
}
function watch(event) {
  if (event.target !== canvas) return
  if (event.type.startsWith('pointer') && event.pointerType !== 'pen') return
  counts[event.type]++
  schedule()
}
for (const name of ['pointerdown', 'pointerup', 'pointercancel', 'touchstart'])
  board.addEventListener(name, watch, { capture: true, passive: true })

function reset() {
  if (frame !== undefined) cancelAnimationFrame(frame)
  drawing?.destroy()
  counts = { pointerdown: 0, pointerup: 0, pointercancel: 0, touchstart: 0, strokes: 0 }
  drawing = createDrawing(board, {
    guardNativeTouch: guard.checked,
    onChange: (value) => {
      counts.strokes = value.strokes.length
      schedule()
    },
  })
  canvas = board.querySelector('canvas.dw-ink')
  show()
}
document.querySelector('#reset').addEventListener('click', reset)
guard.addEventListener('change', reset)
reset()
