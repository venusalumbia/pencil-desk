// Keep the draft list in creation order. Spend only spare space on aligning
// cards with their pins, so other actions and older notes remain reachable.
export function setupMargin(reader, rail) {
  const scroller = rail.querySelector('.notes-scroll')
  const archive = rail.querySelector('#archive')
  let frame, idle, positions = new Map()
  function align() {
    frame = null
    const group = rail.querySelector('.draft-group')
    if (rail.closest('#side-panel') || !group || reader.hidden || !rail.clientWidth) return
    const cards = [...group.querySelectorAll('.railitem')]
    if (!cards.length) return
    const gaps = cards.map(card => parseFloat(card.style.marginTop) || 0)
    const spare = scroller.clientHeight + gaps.reduce((a, b) => a + b, 0)
      - rail.querySelector('#note-list').offsetHeight - rail.querySelector('#margin-summary').offsetHeight
      - (archive.hidden ? 0 : archive.offsetHeight + 14) - 38
    const available = !archive.open && cards.length <= 4 && !rail.classList.contains('open')
    let room = available ? Math.max(0, spare) : 0, shift = 0
    const viewport = reader.getBoundingClientRect()
    const origin = viewport.top - reader.scrollTop
    const targets = cards.map((card, i) => {
      const pin = positions.get(card.dataset.noteId)
      shift -= gaps[i]
      if (!room || pin == null || origin + pin > viewport.bottom) return 0
      const r = card.getBoundingClientRect()
      const gap = Math.round(Math.max(0, Math.min(room, origin + pin - r.top - shift - r.height / 2)))
      shift += gap
      room -= gap
      return gap
    })
    cards.forEach((card, i) => {
      if (gaps[i] !== targets[i]) card.style.marginTop = targets[i] + 'px'
    })
  }
  function schedule() {
    if (!frame) frame = requestAnimationFrame(align)
  }
  archive.addEventListener('toggle', schedule)
  new ResizeObserver(schedule).observe(scroller)
  reader.addEventListener('scroll', () => {
    clearTimeout(idle)
    idle = setTimeout(schedule, 150)
  }, {passive:true})
  return {
    pins(next) { positions = next; schedule() },
    schedule
  }
}
