export function createSketchExpansion(sketch, button) {
  let expanded = false

  function setExpanded(next) {
    if (expanded === next) return false
    expanded = next
    document.body.classList.toggle('sketch-expanded', expanded)
    sketch.classList.toggle('sketch-full', expanded)
    button.textContent = expanded ? '退出整页' : '展开整页'
    button.setAttribute('aria-expanded', String(expanded))
    return true
  }

  const close = () => setExpanded(false)
  button.addEventListener('click', () => setExpanded(!expanded))
  for (const name of ['contextmenu', 'selectstart']) {
    sketch.addEventListener(name, event => {
      if (expanded) event.preventDefault()
    })
  }
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.defaultPrevented && close()) {
      event.preventDefault()
      button.focus({preventScroll: true})
    }
  })
  return {close}
}
