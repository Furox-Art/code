// Approval page, served by the approval origin (ADR-105). The secret arrives only in the URL fragment, is moved
// into memory and removed from the address bar. All text is rendered with textContent, never as HTML.
const secret = location.hash.slice(1)
history.replaceState(null, '', location.pathname)
const statusEl = document.getElementById('status')
const listEl = document.getElementById('list')

const el = (tag, cls, text) => {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text !== undefined) n.textContent = text
  return n
}

async function post(path, body) {
  const r = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-approval-nonce': secret },
    body: JSON.stringify({ ...body, nonce: secret }),
  })
  return r.ok ? null : `${path} failed: HTTP ${r.status}`
}

// Characters that draw nothing or reorder what is drawn (controls, bidi, zero width). Newline and tab are fine.
const HIDDEN = /(?![\n\t])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu
const BLANK = /^[\s\p{Cc}\p{Default_Ignorable_Code_Point}]*$/u
const BLANK_RUN = 4

// The text as it will be drawn: hidden characters spelled out, and a long run of blank lines folded into one line
// that says so, so that nothing can be pushed far below what the person reads.
function visible(raw) {
  const out = []
  let blank = []
  let folded = false
  let hidden = 0
  const spell = (line) => line.replace(HIDDEN, (c) => `[U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}]`)
  const flush = () => {
    if (blank.length >= BLANK_RUN) {
      folded = true
      out.push(`[${blank.length} blank lines]`)
    } else out.push(...blank.map(spell))
    blank = []
  }
  for (const line of raw.split('\n')) {
    hidden += line.match(HIDDEN)?.length ?? 0
    if (BLANK.test(line)) blank.push(line)
    else {
      flush()
      out.push(spell(line))
    }
  }
  flush()
  const lines = raw.replace(/\n$/, '').split('\n').length
  const notes = []
  if (hidden > 0) notes.push(`${hidden} invisible or control characters, shown as [U+....]`)
  if (folded) notes.push('long runs of blank lines are folded: read to the end')
  return { text: out.join('\n'), lines, notes }
}

// The one card that covers future calls (ADR-126), so it looks and reads unlike the card for a single action.
function describeAutopilot(c) {
  c.className = 'card autopilot'
  c.append(el('strong', '', 'Turn on Autopilot?'))
  c.append(el('p', '', 'Tasks you switch to Autopilot change files and run commands without asking you. Commands are not sandboxed: they can read and send anything your account can. This lasts until Flisk Code is restarted.'))
}

// Claude (this computer) is turned on for good, not for one action (ADR-125).
function describeAiLogin(c) {
  c.className = 'card autopilot'
  c.append(el('strong', '', 'Turn on Claude (this computer)?'))
  c.append(el('p', '', 'Your own Claude Code, with its own sign-in, works in this project. What it reads goes to Anthropic under your account. It asks before changes and commands, except in Autopilot. Commands are not sandboxed. For the owner of this computer only. It stays on after restarts until you turn it off in Settings.'))
}

// Also covers future calls: reading in another folder (ADR-135).
function describeFolder(c) {
  c.className = 'card autopilot'
  c.append(el('strong', '', 'Let this task work in another folder?'))
  c.append(el('p', '', 'It reads files there without asking (secret files stay refused) and changes them like project files: with a card in Co-pilot, without asking in Autopilot. What it reads goes to the model. This lasts until Flisk Code is restarted.'))
}

// Titled fields for a command (s20-approval-): what it wants, the command, where, and hints about what it can touch.
const S20_LABEL = { description: 'What it wants to do', command: 'Command', cwd: 'Where' }
const S20_RISK = [
  [/\brm\b|\brmdir\b|\bunlink\b|\bshred\b|\bpkill\b|\bkill\b|git\s+(clean|reset\s+--hard)|\bdrop\s+(table|database)\b/i, 'Can delete files or stop programs.'],
  [/(^|[^>])>>?\s*[^\s&]|\btee\b|\bmv\b|\bcp\b|\bsed\s+-i|\btouch\b|\bmkdir\b|git\s+(commit|push|checkout|merge|rebase)|\b(npm|bun|pnpm|yarn|pip)\s+(install|add|i)\b/i, 'Can write or change files.'],
  [/\b(curl|wget|ssh|scp|rsync|nc|ncat)\b|git\s+(push|pull|fetch|clone)|\b(npm|bun|pnpm|yarn|pip)\s+(install|add|i|publish)\b|https?:\/\//i, 'Can use the network.'],
]
const s20Home = (p) => p.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~')

// A name a person reads: the tool's own name stays for tools this does not know (an MCP tool shows its server and action).
const TOOL_TITLE = { Bash: 'Run a command?', Write: 'Create a file?', Edit: 'Change a file?', MultiEdit: 'Change a file?', NotebookEdit: 'Change a notebook?', WebFetch: 'Open a web page?', WebSearch: 'Search the web?' }
function toolTitle(tool) {
  const name = String(tool ?? 'unknown')
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name)
  return TOOL_TITLE[name] ?? (mcp ? `Use ${visible(mcp[1]).text}: ${visible(mcp[2]).text.replace(/_/g, ' ')}?` : visible(name).text)
}
const ORDER = ['description', 'command', 'cwd']

function card(a) {
  const { tool, args, autopilot, aiLogin } = a.payload ?? {}
  const c = el('div', 'card')
  if (autopilot === true) describeAutopilot(c)
  else if (aiLogin) describeAiLogin(c)
  else if (tool === 'add_folder') describeFolder(c)
  else c.append(el('strong', '', toolTitle(tool)))
  const a2 = args && typeof args === 'object' ? args : {}
  const host = { maps: 'maps.flisk.si', weather: 'open-meteo.com' }[/^(maps|weather)_/.exec(tool)?.[1]]
  if (host) c.append(el('div', 'warn', `Sends the values below over the internet to ${host}.`))
  // What it wants to do, in the model's own words, comes first, right under the title.
  if (typeof a2.description === 'string') {
    const d = visible(a2.description)
    c.append(el('div', 's20-approval-what', d.text))
    if (d.notes.length > 0) c.append(el('div', 'warn', `Description: ${d.notes.join('; ')}`))
  }
  if (typeof a2.command === 'string') for (const [re, hint] of S20_RISK) if (re.test(a2.command)) c.append(el('div', 'warn s20-approval-risk', hint))
  if (typeof a2.path === 'string') c.append(el('div', 'muted', `path: ${visible(a2.path).text}`))
  // Every other argument is shown in full, so nothing the person approves is hidden (a flag, a timeout, a second text).
  const entries = Object.entries(a2).sort(([x], [y]) => (ORDER.indexOf(x) + 1 || 9) - (ORDER.indexOf(y) + 1 || 9))
  for (const [key, value] of entries) {
    const shownAsPath = key === 'path' && typeof value === 'string'
    const v = visible(typeof value === 'string' ? value : JSON.stringify(value, null, 2))
    const label = S20_LABEL[key] && typeof value === 'string' ? S20_LABEL[key] : visible(key).text
    if (key === 'description' && typeof value === 'string') continue
    if (key === 'cwd' && typeof value === 'string') {
      const body = el('div', 'muted s20-approval-cwd', `In ${s20Home(v.text)}`)
      body.title = v.text
      if (v.notes.length > 0) c.append(el('div', 'warn', `${label}: ${v.notes.join('; ')}`))
      c.append(body)
      continue
    }
    if (/^timeout(_?ms)?$/i.test(key) && typeof value === 'number' && value > 0) {
      c.append(el('div', 'muted', `Time limit: ${value >= 1000 ? `${Math.round(value / 1000)} s` : `${value} ms`}`))
      continue
    }
    // The path has its own line above; it still gets the warning when it carries a hidden character.
    if (!shownAsPath) c.append(el('div', 'muted', v.lines > 1 ? `${label} (${v.lines} lines)` : label))
    if (v.notes.length > 0) c.append(el('div', 'warn', `${label}: ${v.notes.join('; ')}`))
    if (!shownAsPath) c.append(el('pre', '', v.text))
  }
  const row = el('div', 'row')
  const button = (into, cls, label, path, extra, gate) => {
    const b = el('button', cls, label)
    b.type = 'button'
    b.addEventListener('click', async () => {
      if (gate?.()) return
      b.disabled = true
      const err = await post(path, { approvalId: a.approvalId, payloadSha256: a.payloadSha256, ...extra?.() }).catch(() => `${path} failed`)
      await refresh()
      // The card stays on screen across refreshes, so a failed decision must leave it usable.
      if (err) {
        b.disabled = false
        statusEl.textContent = err
      }
    })
    into.append(b)
    return b
  }
  const labels = autopilot === true ? ['Turn on Autopilot', 'Keep Co-pilot'] : aiLogin ? ['Turn on Claude', 'Keep it off'] : tool === 'add_folder' ? ['Allow this folder', 'Do not allow'] : ['Approve', 'Deny']
  button(row, 'approve', labels[0], '/approve')
  if (a.exact) button(row, '', 'Allow this exact command for this task', '/approve', () => ({ always: true }))
  const deny = button(row, 'deny', labels[1], '/deny', () => ({ note: note?.value }), () => {
    if (!note || deny.s20Confirm) return false
    note.hidden = false
    deny.textContent = `Confirm: ${labels[1]}`
    deny.s20Confirm = true
    note.focus?.()
    return true
  })
  const approve = row.children[0]
  c.append(row)
  // One Deny. Choosing it opens the optional "what to do instead" field and the same button then confirms.
  let note = null
  if (autopilot !== true && !aiLogin) {
    note = el('textarea', 's20-approval-note')
    note.rows = 2
    note.maxLength = 2000
    note.hidden = true
    note.placeholder = 'Optional: tell it what to do instead'
    note.ariaLabel = note.placeholder
    c.append(note)
  }
  const label = labels[1]
  const closeDeny = () => { if (note) note.hidden = true; deny.textContent = label; deny.s20Confirm = false }
  // Keys act on the focused card only. Enter alone never approves.
  c.tabIndex = 0
  c.addEventListener('keydown', (e) => {
    const cmd = e.metaKey || e.ctrlKey
    if (e.key === 'Escape' && deny.s20Confirm) { closeDeny(); c.focus?.() }
    else if (cmd && e.key === 'Enter') { e.preventDefault(); (deny.s20Confirm ? deny : approve).click() }
    else if (cmd && e.key === 'Backspace') { e.preventDefault(); deny.click() }
  })
  const hint = el('div', 's20-approval-hint muted', note ? 'Cmd+Enter approves, Cmd+Backspace denies, Esc goes back. Enter alone does nothing.' : 'Cmd+Enter approves.')
  c.append(hint)
  const left = el('div', 's20-approval-left muted')
  c.append(left)
  c.s20Expires = Number(a.expiresAt)
  c.s20Left = left
  c.s20Row = [approve, deny]
  return c
}

// Cards already on screen are left alone: rebuilding one would throw away the person's place in it.
const onScreen = new Map()

async function refresh() {
  const r = await fetch('/pending', { headers: { 'x-approval-nonce': secret } }).catch(() => null)
  if (!r || !r.ok) { statusEl.textContent = 'Cannot load approvals. Open the link from the launcher or the app again.'; return }
  const { approvals } = await r.json()
  statusEl.textContent = approvals.length === 0 ? 'Nothing waiting for approval.' : `${approvals.length} waiting`
  const waiting = new Set(approvals.map((a) => a.approvalId))
  for (const [id, node] of onScreen) {
    if (waiting.has(id)) continue
    node.remove()
    onScreen.delete(id)
  }
  for (const a of approvals) {
    if (onScreen.has(a.approvalId)) continue
    const node = card(a)
    onScreen.set(a.approvalId, node)
    listEl.append(node)
  }
}

// A visible countdown on every card: the approval lapses by itself and then cannot be decided.
function countdown() {
  for (const node of onScreen.values()) {
    if (!(node.s20Expires > 0)) continue
    const s = Math.ceil((node.s20Expires - Date.now()) / 1000)
    node.s20Left.textContent = s > 0 ? `Expires in ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : 'Expired: ask the task again.'
    node.s20Left.className = s <= 60 ? 's20-approval-left warn' : 's20-approval-left muted'
    if (s <= 0) for (const b of node.s20Row) b.disabled = true
  }
  setTimeout(countdown, 1000)
}

refresh().then(countdown)
setInterval(refresh, 2000)
