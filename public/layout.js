// The reading surface, editors and all action controls live for the whole session.
// Move only the controls, never clone their state or rebind their handlers.
const $ = id => document.getElementById(id)
const layoutKey = 'pencil.layout'
const collapsedKey = 'pencil.deskCollapsed'

export function setupLayouts({ compact, capture, restore, outline, refresh, closeOverlays }) {
  const root = document.documentElement
  const choices = [...document.querySelectorAll('input[name=layout]')]
  const original = new Map()
  let selected = localStorage.getItem(layoutKey)
  if (!choices.some(c => c.value === selected)) selected = 'margin'
  let collapsed = localStorage.getItem(collapsedKey) === 'yes'

  function place(target, ...ids) {
    for (const id of ids) {
      const node = $(id)
      if (!original.has(node)) {
        const anchor = document.createComment(id)
        node.before(anchor)
        original.set(node, anchor)
      }
      $(target).append(node)
    }
  }
  function apply() {
    const view = capture()
    closeOverlays()
    for (const [node, anchor] of original) anchor.after(node)
    const desk = selected === 'desk' && !compact.matches && !collapsed
    const classic = selected === 'classic'
    const panel = desk || classic
    root.dataset.layout = selected
    root.dataset.surface = desk ? 'desk' : classic ? 'classic' : 'margin'
    $('side-panel').hidden = !panel
    $('classic-header').hidden = $('classic-controls').hidden = !classic
    $('classic-compact').hidden = !classic || !compact.matches
    $('desk-expand').hidden = selected !== 'desk' || compact.matches || desk
    document.querySelector('.top').hidden = panel
    $('workbench').classList.toggle('no-notes', !panel && localStorage.getItem('pencil.marginCollapsed') === 'yes')
    $('outline-all').setAttribute('aria-expanded', String(classic))
    $('outline-all').textContent = classic ? '收起' : '全部'
    $('side-outline-label').textContent = classic ? '对话目录' : '最近对话'
    if (panel) {
      place('side-source','thread-project','thread-controls')
      place('side-outline-head','outline-all')
      place('side-list','outline','rail')
      place(desk ? 'side-state' : 'classic-state','connection')
      if (desk) {
        place('desk-actions','mode','gesture-help','mark-dock','free-dock')
        place('desk-extras','round-summary','sketch-tab')
        place('desk-footer','preferences-open','dual','send-main')
      } else {
        place('classic-tabs','read-tab','sketch-tab')
        place('classic-options','dual','preferences-open')
        place('classic-actions','mode','round-summary','send-main')
        place('classic-tools','gesture-help')
        if (compact.matches) place('classic-compact','mark-dock')
        else place('side-footer','mark-dock','free-dock')
      }
      outline()
    }
    for (const choice of choices) choice.checked = choice.value === selected
    refresh()
    restore(view)
  }
  for (const choice of choices) {
    choice.onchange = () => {
      selected = choice.value
      localStorage.setItem(layoutKey, selected)
      apply()
    }
  }
  $('side-collapse').onclick = $('desk-expand').onclick = () => {
    collapsed = !collapsed
    localStorage.setItem(collapsedKey, collapsed ? 'yes' : 'no')
    apply()
  }
  compact.addEventListener('change', apply)
  apply()
}
