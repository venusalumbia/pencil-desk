// No audio blobs or microphone streams are sent to the desk server.
// The browser/OS controls recognition and may use a network service.
const Recognition = window.isSecureContext && (window.SpeechRecognition || window.webkitSpeechRecognition)
const preference = 'pencil.voice.language'
let language = 'zh-CN'
try {
  if (localStorage.getItem(preference) === 'en-US') language = 'en-US'
} catch { /* Private storage can be unavailable. */ }

const errors = {
  'not-allowed': '请允许麦克风和语音识别权限，或轻点键盘上的麦克风。',
  'service-not-allowed': '语音识别未启用。请检查 Siri 设置，或用键盘听写。',
  'audio-capture': '无法使用麦克风，请检查权限或其他录音应用。',
  'language-not-supported': '设备不支持该语言，请切换语言或用键盘听写。',
  'network': '语音识别网络异常，请重试或用键盘听写。',
  'no-speech': '没有听清，请再试一次。',
}
function separate(left, right) {
  return /[\p{L}\d]$/u.test(left) && /^[A-Za-z0-9]/.test(right) ? ' ' : ''
}

export function createVoice(root, field, reveal = () => {}, onChange = () => {}) {
  root.innerHTML = `
    <select class="voice-lang" aria-label="听写语言">
      <option value="zh-CN">中文</option><option value="en-US">English</option>
    </select>
    <button type="button" class="voice-mic" aria-pressed="false">
      <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="2" width="6" height="13" rx="3"/>
      <path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3M9 22h6"/></svg><span></span>
    </button>`
  const mic = root.querySelector('button'), lang = root.querySelector('select')
  const status = document.createElement('div')
  status.className = 'voice-status'
  status.setAttribute('role', 'status')
  field.after(status)
  let session = null
  const idle = Recognition ? '听写' : '键盘听写'
  lang.hidden = !Recognition
  lang.value = language
  lang.onchange = () => {
    language = lang.value
    document.querySelectorAll('.voice-lang').forEach(el => { el.value = language })
    try { localStorage.setItem(preference, language) } catch {}
  }
  function display(label, message) {
    mic.querySelector('span').textContent = label
    mic.setAttribute('aria-pressed', String(!!session))
    lang.disabled = !!session
    mic.disabled = !!session?.stopping
    status.textContent = message
  }
  display(idle, '')

  function insert(s, transcript) {
    const words = transcript.trim()
    if (!words || field.readOnly || field.value !== s.expected) return false
    const before = field.value.slice(0, s.start), after = field.value.slice(s.end)
    const addition = separate(before, words) + words + separate(words, after)
    if (field.maxLength >= 0 && before.length + addition.length + after.length > field.maxLength) {
      finish('总说明字数不足以放下这段听写，请删减后重试。', true)
      return false
    }
    field.setRangeText(addition, s.start, s.end, 'end')
    if (!after) field.scrollTop = field.scrollHeight
    s.start = s.end = field.selectionEnd
    s.expected = field.value
    s.written = true
    field.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  }

  function finish(message = '', abort = false, keepPreview = false) {
    const s = session
    session = null
    if (s) {
      clearTimeout(s.timer)
      if (abort) {
        try { s.rec.abort() } catch {}
      }
      if (keepPreview && s.preview && !insert(s, s.preview)) message ||= status.textContent
      onChange(false)
    }
    display(idle, message)
  }
  function close() { finish('', true, true) }
  field.addEventListener('input', () => {
    if (session && field.value !== session.expected) finish('', true)
    if (!session) status.textContent = ''
  })
  window.addEventListener('pagehide', close)
  document.addEventListener('visibilitychange', () => { if (document.hidden) close() })

  function start(automatic) {
    if (session || field.readOnly || root.hidden) return
    reveal()
    if (!Recognition) {
      if (automatic) {
        status.textContent = '当前页面无法自动听写，可点「键盘听写」手动输入。'
        return
      }
      field.focus({ preventScroll: true })
      status.textContent = '切换到中文或英文键盘，点键盘上的麦克风。未显示时，请在「设置 → 通用 → 键盘」启用听写。'
      return
    }
    const start = field.selectionStart, end = field.selectionEnd
    field.blur()
    try {
      const rec = new Recognition()
      const s = session = { rec, start, end, expected: field.value, next: 0, preview: '' }
      rec.lang = lang.value
      rec.interimResults = true
      rec.continuous = true
      display('停止', '正在启动麦克风…')
      onChange(true)
      rec.onstart = () => {
        if (session === s && !s.stopping) display('停止', '正在听，请说话…')
      }
      rec.onresult = e => {
        if (session !== s) return
        if (field.value !== s.expected || field.readOnly) {
          finish('内容已更新，听写已停止。', true)
          return
        }
        s.preview = ''
        // Results are cumulative. Commit each final segment exactly once.
        for (let i = s.next; i < e.results.length; i++) {
          const result = e.results[i], words = result[0].transcript
          if (result.isFinal) {
            s.next = i + 1
            insert(s, words)
            if (session !== s) return
          } else s.preview += words
        }
        status.textContent = s.preview || (s.stopping ? '正在整理文字…' : '正在听，请继续…')
      }
      rec.onerror = e => {
        if (session === s) finish(errors[e.error] || '听写中断，可重试或用键盘听写。', false, true)
      }
      rec.onend = () => {
        if (session === s) finish(s.written || s.preview ? '' : errors['no-speech'], false, true)
      }
      rec.start()
    } catch {
      finish('无法启动听写，请检查麦克风权限或用键盘听写。', true)
    }
  }
  mic.onclick = () => {
    if (!session) return start(false)
    const s = session
    s.stopping = true
    display('收尾中', s.preview || '正在整理文字…')
    s.timer = setTimeout(() => { if (session === s) close() }, 3500)
    try { s.rec.stop() } catch { close() }
  }
  return {
    start: () => start(true),
    close,
    get active() { return !!session },
    lock(locked) {
      root.hidden = locked
      if (locked) finish('', true)
    }
  }
}
