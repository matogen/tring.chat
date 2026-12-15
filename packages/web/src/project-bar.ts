import type { ProjectInfo, UpdateInfo } from '@tring/shared/protocol'
import { isEnabled, setEnabled } from './sound.ts'
import { isEnabled as usageEnabled } from './usage-panel.ts'
import { groupLabel, splitTabs } from './tab-groups.ts'

export interface BarCallbacks {
  onSelect: (projectId: string) => void
  onAdd: () => void
  onContext: (projectId: string, at: { x: number; y: number }) => void
  onUpdate: (update: UpdateInfo) => void
  onSoundToggle: () => void
  onSettings: () => void
  /** Starts a hands-free voice call (call/); no button without it. */
  onCall?: () => void
  onUsage: () => void
  onInbox: () => void
}

/**
 * Fixed 36px bar (spec §5.6). Never hidden: its badges are the only way a
 * finished agent in a project you are not looking at becomes visible, so the
 * permanent ambient signal is the point rather than overhead.
 */
export function renderBar(
  container: HTMLElement,
  projects: ProjectInfo[],
  viewedId: string | null,
  cb: BarCallbacks,
  update?: UpdateInfo | null,
  usageActive = false,
  inbox: { open: boolean; count: number } = { open: false, count: 0 },
  /** Multi-PR ticket tabs, by project id: their progress, e.g. "2/5". */
  tickets: Record<string, string> = {},
  /** Tabs that have just appeared (arrivedTabs), marked until they have been seen. */
  fresh: ReadonlySet<string> = new Set(),
  /** Settings → workspace tab group: whether it is unfolded, and how to fold it (tab-groups.ts). */
  group: { workspaces: ReadonlySet<string>; grouped: boolean; open: boolean; onToggle: () => void } =
    { workspaces: new Set(), grouped: false, open: false, onToggle: () => {} },
): void {
  container.replaceChildren()
  const layout = splitTabs(projects, group.workspaces, group.grouped)

  const logo = document.createElement('div')
  logo.className = 'logo'
  logo.title = 'tring'
  for (let i = 0; i < 9; i++) logo.append(document.createElement('i'))
  container.append(logo)

  const tabOf = (p: ProjectInfo, extra = ''): HTMLButtonElement => {
    const done = p.sessions.filter((s) => s.status === 'done').length
    const tab = document.createElement('button')
    // Only one tab is active at a time, and the usage view is a tab.
    tab.className = 'tab' + extra + (!usageActive && p.id === viewedId ? ' active' : '') + (fresh.has(p.id) ? ' fresh' : '')
    tab.title = p.root
    tab.dataset['id'] = p.id

    const nm = document.createElement('span')
    nm.className = 'nm'
    nm.textContent = p.name
    tab.append(nm)
    // A multi-PR ticket's tab: how far its stack is.
    const ticket = tickets[p.id]
    if (ticket) {
      const tb = document.createElement('span')
      tb.className = 'ticket-badge'
      tb.textContent = ticket
      tab.append(tb)
    }

    if (done > 0) {
      const badge = document.createElement('span')
      badge.className = 'badge'
      badge.textContent = String(done)
      tab.append(badge)
    }

    tab.onclick = () => cb.onSelect(p.id)
    tab.oncontextmenu = (e) => {
      e.preventDefault()
      cb.onContext(p.id, { x: e.clientX, y: e.clientY })
    }
    return tab
  }

  for (const p of layout.main) container.append(tabOf(p))

  // The Super-Orchestrator's workspace tabs, together behind one tab (tab-groups.ts).
  if (layout.group.length) {
    const label = groupLabel(layout, usageActive ? null : viewedId, group.open)
    const done = layout.group.reduce((n, p) => n + p.sessions.filter((s) => s.status === 'done').length, 0)
    const head = document.createElement('button')
    head.className = 'tab tab-group' + (group.open ? ' open' : '') + (label.active && !group.open ? ' active' : '') +
      (layout.group.some((p) => fresh.has(p.id)) && !group.open ? ' fresh' : '')
    head.title = `${layout.group.length} workspace tab${layout.group.length === 1 ? '' : 's'}: click to ${group.open ? 'fold' : 'unfold'}`
    head.setAttribute('aria-expanded', String(group.open))
    const chev = document.createElement('span')
    chev.className = 'chev'
    chev.textContent = group.open ? '▾' : '▸'
    const nm = document.createElement('span')
    nm.className = 'nm'
    nm.textContent = label.name
    const count = document.createElement('span')
    count.className = 'count'
    count.textContent = String(layout.group.length)
    head.append(chev, nm, count)
    // Folded, its finished agents still show: the bar's badges are the point (spec §5.6).
    if (done > 0 && !group.open) {
      const badge = document.createElement('span')
      badge.className = 'badge'
      badge.textContent = String(done)
      head.append(badge)
    }
    head.onclick = () => group.onToggle()
    container.append(head)
    if (group.open) for (const p of layout.group) container.append(tabOf(p, ' in-group'))
  }

  // Pinned, and never a project: it owns no slots, no root and no shells.
  if (usageEnabled()) {
    const tab = document.createElement('button')
    tab.className = 'tab pinned' + (usageActive ? ' active' : '')
    tab.title = 'Claude usage'
    const nm = document.createElement('span')
    nm.className = 'nm'
    nm.textContent = 'Usage'
    tab.append(nm)
    tab.onclick = () => cb.onUsage()
    container.append(tab)
  }

  // Pinned like Usage: a view over every project's sessions, not a project.
  {
    const tab = document.createElement('button')
    tab.className = 'tab pinned' + (inbox.open ? ' active' : '')
    tab.title = 'Orchestrator — every agent waiting on you (Ctrl+Space, o)'
    const nm = document.createElement('span')
    nm.className = 'nm'
    nm.textContent = 'Orchestrator'
    tab.append(nm)
    if (inbox.count > 0) {
      const badge = document.createElement('span')
      badge.className = 'badge asking'
      badge.textContent = String(inbox.count)
      tab.append(badge)
    }
    tab.onclick = () => cb.onInbox()
    container.append(tab)
  }

  const add = document.createElement('button')
  add.className = 'add'
  add.textContent = '+'
  add.title = 'New project'
  add.onclick = () => cb.onAdd()
  container.append(add)

  const sound = document.createElement('button')
  sound.className = 'iconbtn' + (isEnabled() ? ' on' : '')
  sound.innerHTML = bellSvg(isEnabled())
  sound.title = isEnabled() ? 'Sound on — click to mute' : 'Sound off — click to unmute'
  sound.setAttribute('aria-label', sound.title)
  sound.setAttribute('aria-pressed', String(isEnabled()))
  sound.onclick = () => {
    setEnabled(!isEnabled())
    cb.onSoundToggle()
  }
  sound.style.marginLeft = update ? '0' : 'auto'
  container.append(sound)

  if (cb.onCall) {
    const onCall = cb.onCall
    const call = document.createElement('button')
    call.className = 'iconbtn call-iconbtn'
    call.title = 'Call tring: hands-free, it reads out what the agents say and you answer by voice'
    call.setAttribute('aria-label', call.title)
    call.innerHTML = icon('<path d="M3.5 2h2l1 3-1.5 1a8 8 0 0 0 4 4l1-1.5 3 1v2a1.5 1.5 0 0 1-1.5 1.5A10.5 10.5 0 0 1 2 3.5 1.5 1.5 0 0 1 3.5 2z"/>')
    call.onclick = () => onCall()
    container.append(call)
  }

  const settings = document.createElement('button')
  settings.className = 'iconbtn'
  settings.innerHTML = gearSvg()
  settings.title = 'Settings'
  settings.setAttribute('aria-label', settings.title)
  settings.onclick = () => cb.onSettings()
  container.append(settings)

  if (update) {
    // Deliberately not mint: this is not a finished agent, and the one colour
    // that means "done" stays reserved for that (spec §5.1).
    const notice = document.createElement('button')
    notice.className = 'update'
    notice.textContent = `v${update.latest} available`
    notice.title = `You are on ${update.current}`
    notice.onclick = () => cb.onUpdate(update)
    container.insertBefore(notice, sound)
  }
}

/**
 * A cog, not a sun. The teeth belong to the body — a circle with detached
 * radial spokes is the universal brightness icon, which is what this was.
 * Six teeth rather than eight: at this size eight turn to mush.
 */
function gearSvg(): string {
  const cog =
    'M6.09 3.71 L6.43 1.18 L9.57 1.18 L9.91 3.71 L10.76 4.2 L13.12 ' +
    '3.23 L14.69 5.95 L12.67 7.51 L12.67 8.49 L14.69 10.05 L13.12 ' +
    '12.77 L10.76 11.8 L9.91 12.29 L9.57 14.82 L6.43 14.82 L6.09 ' +
    '12.29 L5.24 11.8 L2.88 12.77 L1.31 10.05 L3.33 8.49 L3.33 ' +
    '7.51 L1.31 5.95 L2.88 3.23 L5.24 4.2 Z'
  return icon(`<path d="${cog}"/><circle cx="8" cy="8" r="2.4"/>`)
}

/**
 * Drawn 1:1 with the viewBox. At 14px a 16-unit box scales by 0.875, so every
 * coordinate and the stroke itself land between device pixels and the whole
 * icon reads soft — the cheapest sharpness there is.
 */
function icon(body: string): string {
  return `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" ` +
    `stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`
}

function bellSvg(on: boolean): string {
  const bell =
    '<path d="M8 2a3 3 0 0 1 3 3v3l1.4 2.1a.5.5 0 0 1-.4.8H4a.5.5 0 0 1-.4-.8L5 8V5a3 3 0 0 1 3-3z"/>' +
    '<path d="M6.6 12.6a1.5 1.5 0 0 0 2.8 0"/>'
  const slash = on ? '' : '<path d="M2.5 2.5l11 11"/>'
  return icon(`${bell}${slash}`)
}
