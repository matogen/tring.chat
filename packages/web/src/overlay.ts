import type { ProjectInfo, SessionInfo } from '@tring/shared/protocol'
import { legendForSlot } from '@tring/shared/keymap'
import { RING_SIZES, ringSize, type RingSize } from './ring-layout.ts'
import { phoneQuery } from './orientation.ts'
import { imagesIn } from './paste.ts'
import { api } from './ws-client.ts'

const root = document.getElementById('overlay') as HTMLElement

let onClose: (() => void) | null = null

export function isOpen(): boolean {
  return !root.hidden
}

export function close(): void {
  root.hidden = true
  root.replaceChildren()
  const cb = onClose
  onClose = null
  cb?.()
}

function open(panel: HTMLElement, opts: { dismissible?: boolean; onClosed?: () => void } = {}): void {
  onClose = opts.onClosed ?? null
  root.replaceChildren(panel)
  root.hidden = false
  if (opts.dismissible !== false) {
    root.onclick = (e) => { if (e.target === root) close() }
  } else {
    root.onclick = null
  }
  panel.querySelector<HTMLElement>('input, button')?.focus()
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K, cls?: string, text?: string,
): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text !== undefined) n.textContent = text
  return n
}

/* ---------- directory browser ---------- */

interface DirListing {
  path: string
  parent: string | null
  entries: { name: string; path: string }[]
}

/**
 * A browser can never hand back an absolute filesystem path —
 * `webkitdirectory` and `showDirectoryPicker()` both withhold it by design —
 * so the daemon lists directories and this walks them, keeping the text input
 * in sync. Typing a path still works; this just means you do not have to.
 */
function directoryBrowser(input: HTMLInputElement): HTMLElement {
  const wrap = el('div', 'browser')
  const crumb = el('div', 'crumb')
  const list = el('div', 'dirlist')
  wrap.append(crumb, list)

  let loading = false

  async function load(target?: string): Promise<void> {
    if (loading) return
    loading = true
    list.replaceChildren(el('div', 'dirnote', 'loading…'))
    try {
      const q = target ? `?path=${encodeURIComponent(target)}` : ''
      const dir = await api<DirListing>(`/api/fs${q}`)
      input.value = dir.path
      crumb.replaceChildren()

      if (dir.parent) {
        const up = el('button', 'up', '↑ ' + dir.parent)
        up.type = 'button'
        up.onclick = () => void load(dir.parent!)
        crumb.append(up)
      } else {
        crumb.append(el('span', 'dirnote', dir.path))
      }

      list.replaceChildren()
      if (dir.entries.length === 0) {
        list.append(el('div', 'dirnote', 'no subdirectories'))
      }
      for (const entry of dir.entries) {
        const b = el('button', undefined, entry.name)
        b.type = 'button'
        b.onclick = () => void load(entry.path)
        list.append(b)
      }
    } catch (err) {
      list.replaceChildren(el('div', 'dirnote', (err as Error).message))
    } finally {
      loading = false
    }
  }

  // Typing a path and leaving the field navigates there.
  input.addEventListener('change', () => void load(input.value.trim() || undefined))
  void load(input.value.trim() || undefined)
  return wrap
}

/* ---------- picker (spec §5.5) ---------- */

export interface PickerCallbacks {
  onPickSlot: (slot: number) => void
  onPickProject: (projectId: string) => void
  onNextDone: () => void
  onNewSession: () => void
}

export function openPicker(
  project: ProjectInfo | null,
  projects: ProjectInfo[],
  doneCount: number,
  cb: PickerCallbacks,
  /** A ticket tab's tiles by slot: its PR's number and title (ticketTileLabels), in place of the tile's own name. */
  labels?: ReadonlyMap<number, string>,
): void {
  const panel = el('div', 'panel picker')
  panel.append(el('h2', undefined, project ? project.name : 'No project'))
  panel.append(el('p', 'hint',
    `${doneCount} session${doneCount === 1 ? '' : 's'} finished across all projects`))

  const rows = el('div', 'rows')
  const bySlot = new Map<number, SessionInfo>()
  for (const s of project?.sessions ?? []) bySlot.set(s.slot, s)

  // A phone has no Ctrl or Shift to press: the key column is just the slot.
  const touch = window.matchMedia(phoneQuery()).matches
  for (let slot = 1; slot <= ringSize(); slot++) {
    const s = bySlot.get(slot)
    const row = el('button', `row st-${s?.status ?? 'idle'}`)
    // busy sessions are dimmed but still selectable
    if (s?.status === 'busy') row.classList.add('dim')
    if (!s) row.classList.add('dim')
    row.append(el('span', 'key', touch ? String(slot) : legendForSlot(slot)))
    row.append(el('span', 'nm', s ? (labels?.get(slot) ?? s.name ?? s.title ?? s.cwd.split('/').pop() ?? 'shell') : '— empty'))
    if (s) row.append(el('span', 'tag', s.status))
    row.onclick = () => { close(); cb.onPickSlot(slot) }
    rows.append(row)
  }
  panel.append(rows)

  // What the legend's keys do, as buttons, for a screen with no keyboard.
  // Shown only in the phone view (style.css); the legend takes over on desktop.
  const actions = el('div', 'picker-actions')
  const next = el('button', 'btn', 'Next finished') as HTMLButtonElement
  next.type = 'button'
  next.disabled = doneCount === 0
  next.onclick = () => { close(); cb.onNextDone() }
  const create = el('button', 'btn', 'New session') as HTMLButtonElement
  create.type = 'button'
  create.onclick = () => { close(); cb.onNewSession() }
  actions.append(next, create)
  panel.append(actions)

  const legend = el('div', 'legend')
  legend.innerHTML =
    '<b>n</b> next finished &nbsp; <b>p</b> projects &nbsp; <b>c</b> new session &nbsp; ' +
    '<b>r</b> rename &nbsp; <b>x</b> kill &nbsp; <b>m</b> mark seen &nbsp; <b>o</b> orchestrator &nbsp; <b>esc</b> close'
  panel.append(legend)

  open(panel)
  // `p` switches project without leaving the picker's mental model.
  panel.dataset['projects'] = String(projects.length)
}

/** `groupFrom`: the index the workspace tab group starts at (tab-groups.ts), under a heading of its own. */
export function openProjectPicker(projects: ProjectInfo[], onPick: (id: string) => void, groupFrom: number | null = null): void {
  const panel = el('div', 'panel')
  panel.append(el('h2', undefined, 'Projects'))
  panel.append(el('p', 'hint', `Each project owns its own ${ringSize()} slots.`))
  const rows = el('div', 'rows')
  projects.forEach((p, i) => {
    if (i === groupFrom) rows.append(el('div', 'rows-heading', 'Workspaces'))
    const done = p.sessions.filter((s) => s.status === 'done').length
    const row = el('button', 'row st-done')
    row.append(el('span', 'key', i < 9 ? String(i + 1) : '—'))
    row.append(el('span', 'nm', p.name))
    row.append(el('span', 'tag', done > 0 ? `${done} done` : p.root))
    row.onclick = () => { close(); onPick(p.id) }
    rows.append(row)
  })
  panel.append(rows)
  open(panel)
}

/* ---------- dialogs (spec §5.7, §5.8) ---------- */

export function openProjectDialog(
  opts: {
    title: string
    name?: string
    root?: string
    rootLocked?: boolean
    blocking?: boolean
    onDelete?: () => void
  },
  onSubmit: (name: string, root: string) => void,
): void {
  const panel = el('div', 'panel')
  panel.append(el('h2', undefined, opts.title))
  panel.append(el('p', 'hint',
    opts.blocking
      ? 'A project is a name and a root directory. New sessions start there.'
      : 'New sessions in this project start in its root directory.'))

  const form = el('form')
  const name = el('input') as HTMLInputElement
  name.value = opts.name ?? ''
  name.placeholder = 'api-service'
  name.required = true
  const nameField = el('label', 'field')
  nameField.append(el('span', undefined, 'Project name'), name)

  const root = el('input') as HTMLInputElement
  root.value = opts.root ?? ''
  root.placeholder = '/home/you/code/api-service'
  root.required = true
  root.disabled = Boolean(opts.rootLocked)
  const rootField = el('label', 'field')
  rootField.append(el('span', undefined,
    opts.rootLocked ? 'Root directory (fixed after creation)' : 'Root directory'), root)

  form.append(nameField, rootField)
  if (!opts.rootLocked) form.append(directoryBrowser(root))

  const actions = el('div', 'actions')
  if (opts.onDelete) {
    const del = el('button', 'btn danger', 'Delete project') as HTMLButtonElement
    del.type = 'button'
    // Deleting the last project drops back to the first-run dialog, so there
    // is one empty state rather than two (spec §4.3).
    del.onclick = () => { close(); opts.onDelete?.() }
    actions.append(del)
    actions.style.justifyContent = 'space-between'
  }
  if (!opts.blocking) {
    const cancel = el('button', 'btn', 'Cancel') as HTMLButtonElement
    cancel.type = 'button'
    cancel.onclick = () => close()
    actions.append(cancel)
  }
  const ok = el('button', 'btn primary', opts.onDelete ? 'Save' : 'Create') as HTMLButtonElement
  ok.type = 'submit'
  actions.append(ok)
  form.append(actions)

  form.onsubmit = (e) => {
    e.preventDefault()
    if (!name.value.trim() || !root.value.trim()) return
    close()
    onSubmit(name.value.trim(), root.value.trim())
  }
  panel.append(form)
  open(panel, { dismissible: !opts.blocking })
  name.focus()
  name.select()
}

export function openNewSessionDialog(
  defaults: { cwd: string; slot: number },
  onSubmit: (v: { cwd: string; command: string | null; name: string | null }) => void,
): void {
  const panel = el('div', 'panel')
  panel.append(el('h2', undefined, `New session in slot ${defaults.slot}`))
  panel.append(el('p', 'hint', 'Defaults to the project root.'))

  const form = el('form')
  const mk = (label: string, value: string, placeholder: string) => {
    const input = el('input') as HTMLInputElement
    input.value = value
    input.placeholder = placeholder
    const field = el('label', 'field')
    field.append(el('span', undefined, label), input)
    form.append(field)
    return input
  }
  const cwd = mk('Working directory', defaults.cwd, defaults.cwd)
  form.append(directoryBrowser(cwd))
  const command = mk('Command (optional)', '', 'claude')
  const name = mk('Name (optional)', '', 'agent')

  const actions = el('div', 'actions')
  const cancel = el('button', 'btn', 'Cancel') as HTMLButtonElement
  cancel.type = 'button'
  cancel.onclick = () => close()
  const ok = el('button', 'btn primary', 'Start') as HTMLButtonElement
  ok.type = 'submit'
  actions.append(cancel, ok)
  form.append(actions)

  form.onsubmit = (e) => {
    e.preventDefault()
    close()
    onSubmit({
      cwd: cwd.value.trim() || defaults.cwd,
      command: command.value.trim() || null,
      name: name.value.trim() || null,
    })
  }
  panel.append(form)
  open(panel)
}

/**
 * Twelve hues, a bright and a deep tier each.
 *
 * Red and gold are in here at the user's explicit request, so a tint can sit
 * next to a status border that means something else. That stays readable
 * because the two are separate rings — the tint is an outline outside the
 * status border, never a replacement for it — but a red-tinted busy tile does
 * put two reds on screen, and a green-tinted one sits beside the mint that
 * means "finished" (spec §5.1). Worth knowing when picking, not worth
 * refusing.
 */
export const TILE_COLORS = [
  '#f87171', '#b91c1c', // red
  '#fb923c', '#c2410c', // orange
  '#fbbf24', '#b45309', // gold
  '#a3e635', '#4d7c0f', // lime
  '#4ade80', '#15803d', // green
  '#2dd4bf', '#0f766e', // teal
  '#22d3ee', '#0e7490', // cyan
  '#60a5fa', '#1d4ed8', // blue
  '#818cf8', '#4338ca', // indigo
  '#c084fc', '#7e22ce', // violet
  '#f472b6', '#be185d', // pink
  '#94a3b8', '#475569', // slate
] as const

export function openSessionDialog(
  session: SessionInfo,
  onSubmit: (v: { name: string; color: string | null }) => void,
  onDelete: () => void,
  diff: { open: boolean; onToggle: () => void },
): void {
  const panel = el('div', 'panel')
  panel.append(el('h2', undefined, `Slot ${session.slot}`))
  panel.append(el('p', 'hint', session.cwd))

  const form = el('form')

  const name = el('input') as HTMLInputElement
  name.value = session.name ?? ''
  name.placeholder = session.title ?? 'shell'
  const nameField = el('label', 'field')
  nameField.append(el('span', undefined, 'Name'), name)
  form.append(nameField)

  let color: string | null = session.color
  const swatches = el('div', 'swatches')
  const mark = () => {
    for (const b of Array.from(swatches.children) as HTMLElement[]) {
      b.classList.toggle('active', b.dataset['color'] === (color ?? ''))
    }
  }
  const swatch = (value: string | null, label: string) => {
    const b = el('button', 'swatch') as HTMLButtonElement
    b.type = 'button'
    b.dataset['color'] = value ?? ''
    b.title = label
    b.setAttribute('aria-label', label)
    if (value) b.style.setProperty('--tint', value)
    else b.classList.add('none')
    b.onclick = () => { color = value; mark() }
    swatches.append(b)
  }
  swatch(null, 'No colour')
  for (const c of TILE_COLORS) swatch(c, c)
  mark()

  const colorField = el('div', 'field')
  colorField.append(el('span', undefined, 'Border colour'), swatches)
  form.append(colorField)

  const actions = el('div', 'actions')
  // Same shape as the project dialog: the destructive action sits apart from
  // Cancel/Save so it is never the button you hit on the way to Save.
  const del = el('button', 'btn danger', 'Delete') as HTMLButtonElement
  del.type = 'button'
  del.onclick = () => { close(); onDelete() }
  const diffBtn = el('button', 'btn diff-toggle',
    diff.open ? 'Hide diff viewer' : 'Diff viewer') as HTMLButtonElement
  diffBtn.type = 'button'
  // Delete and this sit on the left: both act now rather than on Save.
  diffBtn.style.marginRight = 'auto'
  diffBtn.onclick = () => { close(); diff.onToggle() }
  const cancel = el('button', 'btn', 'Cancel') as HTMLButtonElement
  cancel.type = 'button'
  cancel.onclick = () => close()
  const ok = el('button', 'btn primary', 'Save') as HTMLButtonElement
  ok.type = 'submit'
  actions.append(del, diffBtn, cancel, ok)
  form.append(actions)

  form.onsubmit = (e) => {
    e.preventDefault()
    close()
    onSubmit({ name: name.value.trim(), color })
  }
  panel.append(form)
  open(panel)
  name.focus()
  name.select()
}

export interface Settings {
  ring: RingSize
  usage: boolean
  /** Workspace tabs in a group of their own in the bar (tab-groups.ts). */
  workspaceGroup: boolean
}

/**
 * `extra` sections act on their own (phone notifications: the browser's
 * permission prompt must come from the tap itself), not on Save.
 */
export function openSettingsDialog(current: Settings, onApply: (next: Settings) => void, extra: HTMLElement[] = []): void {
  const panel = el('div', 'panel')
  panel.append(el('h2', undefined, 'Settings'))

  let ring = current.ring
  const ringField = el('div', 'field ring-size')
  ringField.append(el('span', undefined, 'Terminals around the focus'))
  const choices = el('div', 'choices')
  for (const size of RING_SIZES) {
    const b = el('button', 'choice' + (size === ring ? ' active' : '')) as HTMLButtonElement
    b.type = 'button'
    b.append(el('b', undefined, String(size)))
    b.append(el('span', undefined, size < 12 ? 'wide centre' : 'full ring'))
    b.onclick = () => {
      ring = size
      for (const c of Array.from(choices.children)) c.classList.remove('active')
      b.classList.add('active')
    }
    choices.append(b)
  }
  ringField.append(choices)
  panel.append(ringField)

  panel.append(el('p', 'hint ring-size',
    'Slots stay where they are. Shrinking needs the slots above the new size ' +
    'to be empty first, so nothing is killed or hidden behind your back.'))

  /* ---- Claude usage ---- */

  const toggleField = el('label', 'field toggle')
  const toggle = el('input') as HTMLInputElement
  toggle.type = 'checkbox'
  toggle.checked = current.usage
  toggleField.append(toggle, el('span', undefined, 'Enable Claude usage monitoring'))
  panel.append(toggleField)

  panel.append(el('p', 'hint',
    'The tab asks Claude Code for the real numbers with `claude -p /usage`, which it ' +
    'answers locally and bills nothing. Nothing is read from your credentials, and ' +
    'nothing leaves this machine.'))

  /* ---- workspace tabs ---- */

  const groupField = el('label', 'field toggle')
  const grouped = el('input') as HTMLInputElement
  grouped.type = 'checkbox'
  grouped.checked = current.workspaceGroup
  groupField.append(grouped, el('span', undefined, 'Show workspaces in a separate tab group'))
  panel.append(groupField)

  panel.append(el('p', 'hint',
    'The tabs the Super-Orchestrator opens for its workspaces sit together behind one ' +
    'Workspaces tab, which unfolds like a folder, so your own project tabs stay a short row. ' +
    'Off: every tab in one row, as before. This screen only.'))

  for (const section of extra) panel.append(section)

  const actions = el('div', 'actions')
  const cancel = el('button', 'btn', 'Cancel') as HTMLButtonElement
  cancel.type = 'button'
  cancel.onclick = () => close()
  const ok = el('button', 'btn primary', 'Save') as HTMLButtonElement
  ok.onclick = () => {
    close()
    onApply({ ring, usage: toggle.checked, workspaceGroup: grouped.checked })
  }
  actions.append(cancel, ok)
  panel.append(actions)
  open(panel)
}

export function openUpdateNotice(current: string, latest: string): void {
  const panel = el('div', 'panel')
  panel.append(el('h2', undefined, `tring ${latest} is available`))
  panel.append(el('p', 'hint', `You are running ${current}. Update with:`))

  const cmd = el('pre', 'cmd', 'npm i -g tring-chat')
  panel.append(cmd)

  panel.append(el('p', 'hint',
    'Running sessions are not affected until you restart the daemon.'))

  const actions = el('div', 'actions')
  const copy = el('button', 'btn', 'Copy command') as HTMLButtonElement
  copy.onclick = () => {
    void navigator.clipboard?.writeText('npm i -g tring-chat').then(
      () => { copy.textContent = 'Copied' },
      () => { copy.textContent = 'Copy failed' },
    )
  }
  const ok = el('button', 'btn primary', 'Close') as HTMLButtonElement
  ok.onclick = () => close()
  actions.append(copy, ok)
  panel.append(actions)
  open(panel)
}

export interface CleanupChoice { id: string; label: string; safe: boolean; why: string }

/**
 * Clean up… for a finished or cancelled ticket: what could go, with only the
 * safe things ticked. Nothing goes until Remove, and git is never forced.
 */
export function openCleanupDialog(title: string, items: CleanupChoice[], onRemove: (ids: string[]) => void): void {
  const panel = el('div', 'panel')
  panel.append(el('h2', undefined, title))
  panel.append(el('p', 'hint', 'Ticked: nothing would be lost. Worktrees go with git worktree remove and branches with git branch -d, never forced; the ticket stays in the record.'))
  const boxes: Array<[HTMLInputElement, string]> = []
  for (const it of items) {
    const row = el('label', 'field toggle cleanup-row')
    const cb = el('input') as HTMLInputElement
    cb.type = 'checkbox'
    cb.checked = it.safe
    row.append(cb, el('span', undefined, it.label), el('small', 'hint', it.why))
    boxes.push([cb, it.id])
    panel.append(row)
  }
  const actions = el('div', 'actions')
  const cancel = el('button', 'btn', 'Cancel') as HTMLButtonElement
  cancel.onclick = () => close()
  const ok = el('button', 'btn primary', 'Remove') as HTMLButtonElement
  ok.onclick = () => { close(); onRemove(boxes.filter(([b]) => b.checked).map(([, id]) => id)) }
  actions.append(cancel, ok)
  panel.append(actions)
  open(panel)
}

export function openConfirm(title: string, body: string, onYes: () => void, yes = 'Confirm'): void {
  const panel = el('div', 'panel')
  panel.append(el('h2', undefined, title))
  panel.append(el('p', 'hint', body))
  const actions = el('div', 'actions')
  const cancel = el('button', 'btn', 'Cancel') as HTMLButtonElement
  cancel.onclick = () => close()
  const ok = el('button', 'btn primary', yes) as HTMLButtonElement
  ok.onclick = () => { close(); onYes() }
  actions.append(cancel, ok)
  panel.append(actions)
  open(panel)
}

/**
 * A destructive step spelled out first: what it does, the things it ends (a
 * list), and, when `confirm` is given, a tick the user must give before the
 * button works (busy agents to stop). `note` fills in what is read after it
 * opens (uncommitted changes); a warning stands out.
 */
export function openDangerConfirm(
  opts: { title: string; lines: string[]; items: string[]; confirm: string | null; yes: string; pending?: string },
  onYes: () => void,
): { note: (text: string, warn: boolean) => void } {
  const panel = el('div', 'panel')
  panel.append(el('h2', undefined, opts.title))
  const [first, ...rest] = opts.lines
  if (first) panel.append(el('p', 'hint', first))
  if (opts.items.length) {
    const list = el('ul', 'danger-list')
    for (const it of opts.items) list.append(el('li', undefined, it))
    panel.append(list)
  }
  for (const line of rest) panel.append(el('p', 'hint', line))
  const note = el('p', 'hint', opts.pending ?? '')
  note.hidden = !opts.pending
  panel.append(note)
  const actions = el('div', 'actions')
  const cancel = el('button', 'btn', 'Cancel') as HTMLButtonElement
  cancel.onclick = () => close()
  const ok = el('button', 'btn danger', opts.yes) as HTMLButtonElement
  if (opts.confirm) {
    const row = el('label', 'field toggle')
    const tick = el('input') as HTMLInputElement
    tick.type = 'checkbox'
    row.append(tick, el('span', undefined, opts.confirm))
    panel.append(row)
    ok.disabled = true
    tick.onchange = () => { ok.disabled = !tick.checked }
  }
  ok.onclick = () => { close(); onYes() }
  actions.append(cancel, ok)
  panel.append(actions)
  open(panel)
  return {
    note: (text, warn) => {
      note.textContent = text
      note.hidden = !text
      note.classList.toggle('warn', warn)
    },
  }
}

/**
 * Asks for words: a name, a reason, a brief. `multiline` gives a textarea
 * (Ctrl+Enter submits). Nothing is sent for an empty answer unless `allowEmpty`.
 */
export function openTextPrompt(
  opts: { title: string; hint?: string; label: string; value?: string; placeholder?: string; multiline?: boolean; ok?: string; allowEmpty?: boolean },
  onSubmit: (text: string) => void,
): void {
  const panel = el('div', 'panel')
  panel.append(el('h2', undefined, opts.title))
  if (opts.hint) panel.append(el('p', 'hint', opts.hint))
  const form = el('form')
  const input = opts.multiline ? el('textarea', 'prompt-area') : el('input')
  input.value = opts.value ?? ''
  input.placeholder = opts.placeholder ?? ''
  const field = el('label', 'field')
  field.append(el('span', undefined, opts.label), input)
  const actions = el('div', 'actions')
  const cancel = el('button', 'btn', 'Cancel') as HTMLButtonElement
  cancel.type = 'button'
  cancel.onclick = () => close()
  const ok = el('button', 'btn primary', opts.ok ?? 'Save') as HTMLButtonElement
  ok.type = 'submit'
  actions.append(cancel, ok)
  form.append(field, actions)
  const submit = (): void => {
    const text = input.value.trim()
    if (!text && !opts.allowEmpty) return
    close()
    onSubmit(text)
  }
  form.onsubmit = (e) => { e.preventDefault(); submit() }
  if (opts.multiline) {
    input.addEventListener('keydown', (e) => {
      if (e instanceof KeyboardEvent && e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit() }
    })
  }
  panel.append(form)
  open(panel)
  input.focus()
  if (input instanceof HTMLInputElement) input.select()
}

/** A short list to pick one from: Move to…, Assign to…, Attach a tile. */
export function openMenu(title: string, hint: string, items: Array<{ label: string; tag?: string; disabled?: boolean; onPick: () => void }>): void {
  const panel = el('div', 'panel picker')
  panel.append(el('h2', undefined, title))
  if (hint) panel.append(el('p', 'hint', hint))
  const rows = el('div', 'rows')
  for (const item of items) {
    const row = el('button', `row${item.disabled ? ' dim' : ''}`) as HTMLButtonElement
    row.type = 'button'
    row.disabled = !!item.disabled
    row.append(el('span', 'nm', item.label))
    if (item.tag) row.append(el('span', 'tag', item.tag))
    row.onclick = () => { close(); item.onPick() }
    rows.append(row)
  }
  if (items.length === 0) rows.append(el('p', 'hint', 'Nothing to choose from.'))
  panel.append(rows)
  open(panel)
}

/**
 * The fallback for the paste button (spec §5.11): a textarea big enough to
 * long-press, for a browser that will not read the clipboard on request. A
 * pasted image is taken the moment it lands, the way a drop is; text waits
 * for the button, so a password can be checked before it goes.
 */
export function openPasteSheet(
  cb: { onText: (text: string) => void; onImages: (files: File[]) => void },
): void {
  const panel = el('div', 'panel paste-sheet')
  panel.append(el('h2', undefined, 'Paste'))
  panel.append(el('p', 'hint',
    'The clipboard could not be read directly. Long-press the box and paste: ' +
    'text is typed into the terminal, an image goes in as a path.'))
  const box = el('textarea', 'paste-box') as HTMLTextAreaElement
  box.rows = 4
  box.placeholder = 'paste here'
  box.autocomplete = 'off'
  box.autocapitalize = 'off'
  box.spellcheck = false
  box.addEventListener('paste', (e) => {
    const images = imagesIn(e.clipboardData?.files)
    if (images.length === 0) return
    e.preventDefault()
    close()
    cb.onImages(images)
  })
  panel.append(box)
  const actions = el('div', 'actions')
  const cancel = el('button', 'btn', 'Cancel') as HTMLButtonElement
  cancel.onclick = () => close()
  const ok = el('button', 'btn primary', 'Insert') as HTMLButtonElement
  ok.onclick = () => {
    const text = box.value
    close()
    if (text) cb.onText(text)
  }
  actions.append(cancel, ok)
  panel.append(actions)
  open(panel)
  box.focus()
}

/**
 * The copy button's sheet (spec §5.11). The terminal is a canvas, so a
 * long-press finds nothing to select there; this is the same text as DOM. The
 * links get a button each, because the link a CLI just printed is what a
 * phone most often needs and tapping beats selecting it character by
 * character. The screen itself sits below, in a box the phone can select
 * from the ordinary way.
 */
export function openCopySheet(
  contents: { text: string; links: string[] },
  copy: (text: string) => Promise<boolean>,
): void {
  const panel = el('div', 'panel copy-sheet')
  panel.append(el('h2', undefined, 'Copy'))

  const copyButton = (label: string, text: string, cls = 'btn'): HTMLButtonElement => {
    const b = el('button', cls, label) as HTMLButtonElement
    b.type = 'button'
    b.onclick = () => {
      void copy(text).then((ok) => {
        b.textContent = ok ? 'Copied' : 'Copy failed'
        // A second tap after the first must read as a fresh tap.
        setTimeout(() => { b.textContent = label }, 1500)
      })
    }
    return b
  }

  if (contents.links.length > 0) {
    panel.append(el('p', 'hint', 'Links on screen, the latest first.'))
    const list = el('div', 'links')
    for (const url of contents.links) {
      const row = el('div', 'link')
      row.append(el('span', 'url', url), copyButton('Copy', url))
      list.append(row)
    }
    panel.append(list)
  }

  panel.append(el('p', 'hint', contents.text
    ? 'The screen as text. Long-press to select part of it, or copy all of it.'
    : 'Nothing on the screen yet.'))
  const box = el('pre', 'copy-box', contents.text)
  panel.append(box)

  const actions = el('div', 'actions')
  const cancel = el('button', 'btn', 'Close') as HTMLButtonElement
  cancel.onclick = () => close()
  const all = copyButton('Copy screen', contents.text, 'btn primary')
  all.disabled = contents.text === ''
  actions.append(cancel, all)
  panel.append(actions)
  open(panel)
}
