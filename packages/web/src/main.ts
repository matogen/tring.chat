import '@fontsource/inter/400.css'
import '@fontsource/inter/600.css'
import '@fontsource/jetbrains-mono/400.css'
import '@fontsource/jetbrains-mono/700.css'
import '@xterm/xterm/css/xterm.css'
import './theme.css'
import './style.css'
import './super.css'

import type {
  AgentInfo, ProjectInfo, ScreenSnapshot, ServerMessage, SessionInfo, UpdateInfo, WorkspaceAgentInfo,
} from '@tring/shared/protocol'
import { actionForEvent, isPrefix, legendForSlot, slotForEvent } from '@tring/shared/keymap'
import { api, apiPost, uploadFile, WsClient } from './ws-client.ts'
import { InboxPanel } from './inbox-panel.ts'
import { FocusTerminal } from './focus-terminal.ts'
import { DiffPanel } from './diff-panel.ts'
import { followFocus } from './focus-target.ts'
import { attachFileDrop, filePicker, insertFiles, refuseStrayDrops } from './drop.ts'
import { Dictation, recognitionFactory } from './dictation.ts'
import { Voice, type VoiceTarget } from './voice.ts'
import { voiceSection } from './voice-settings.ts'
import { speechSection } from './speech-settings.ts'
import { workflowSection } from './workflow-settings.ts'
import { arrivedTabs, tabBadges, ticketTileLabels, workRows, workTitle } from './workflow-view.ts'
import type { TicketView, WorkflowSettings } from '@tring/shared/workflow'
import { SuperView } from './super/super-view.ts'
import { attachTileDrag } from './tile-drag.ts'
import { attachImagePaste, pasteFromClipboard, type PasteOptions } from './paste.ts'
import { copyToClipboard, recentLinks, screenText } from './copy.ts'
import { Thumbnail } from './thumbnail.ts'
import {
  applyRing, fitRing, placeInGrid, ringSize, setRingSize, type RingSize,
} from './ring-layout.ts'
import { renderBar } from './project-bar.ts'
import { isGroupOpen, isGrouped, setGroupOpen, setGrouped, shownOrder, splitTabs, workspaceTabIds } from './tab-groups.ts'
import { paintSwitcherLabel, renderSwitcher } from './switcher.ts'
import { barSignature, overviewCovers, stackSignature, switcherSignature } from './repaint.ts'
import { applyUpright, phoneQuery, readUpright, uprightSection } from './orientation.ts'
import * as usage from './usage-panel.ts'
import * as ui from './overlay.ts'
import { detectPhone, dropDesktopSubscription, notificationsSection } from './notifications.ts'
import { isEnabled as soundOn, tring } from './sound.ts'
import { Chimes, ticketTabs } from './chime.ts'
import { CallScreen } from './call/call-screen.ts'

const barEl = document.getElementById('bar') as HTMLElement
const switcherEl = document.getElementById('switcher') as HTMLElement
const ringEl = document.getElementById('ring') as HTMLElement
const stackEl = document.getElementById('stack') as HTMLElement
/** The multi-PR workflow's tickets, from the daemon's state. */
let tickets: TicketView[] = []
/** The inbox as last sent, for the ticket a card button belongs to. */
let inboxItems: import('@tring/shared/protocol').InboxItem[] = []
const usageEl = document.getElementById('usage') as HTMLElement

let projects: ProjectInfo[] = []
let viewedId: string | null = null
let focusedId: string | null = null
/** The focused session's slot, which outlives its id across a respawn. */
let focusedSlot: number | null = null
let prevFocusedId: string | null = null
let ringSig = ''
let askedForFirstProject = false
let overlayMode: 'picker' | 'projects' | null = null
let update: UpdateInfo | null = null
let viewMode: 'ring' | 'usage' = 'ring'
let usageTimer: ReturnType<typeof setInterval> | null = null
/**
 * The phone view: no ring, a switcher bar instead (spec §5.11). Swapped for a
 * wider query while a phone is kept upright (orientation.ts), so a phone on its
 * side keeps it.
 */
let mobile = window.matchMedia(phoneQuery())

const thumbs = new Map<string, Thumbnail>()
/** The last screen seen per session, so a rebuilt tile is not born blank. */
const lastShots = new Map<string, ScreenSnapshot>()
const tiles = new Map<number, HTMLElement>()
/** Project id -> the session you were last in, so switching back returns you. */
const lastFocused = new Map<string, string>()
let restoreFocusFor: string | null = null
/**
 * On a phone a session you just created has no tile to tap, so it is focused
 * the moment it arrives. Desktop keeps focus explicit: the ring never moves you.
 */
let focusOnArrival: number | null = null

/* ---------- terminal ---------- */

const focusCell = document.createElement('div')
focusCell.className = 'focus-cell'
// The terminal gets a host of its own so the diff panel can sit beside it in
// the same cell. The panel is built first: the terminal's initial fit then
// already sees the width the panel leaves it.
const termHost = document.createElement('div')
termHost.className = 'term-host'
focusCell.append(termHost)
const diffPanel = new DiffPanel(focusCell, () => fitTerminal())
const focusTerm = new FocusTerminal(termHost)
// Orchestrator mode: laid over the terminal, never instead of it, so the
// WebGL canvas stays attached and comes back exactly as it was.
const inboxPanel = new InboxPanel(focusCell, {
  label: (id) => {
    const s = sessionById(id)
    if (!s) return null
    const project = projects.find((p) => p.id === s.projectId)
    return {
      name: s.name ?? s.title ?? 'shell',
      slot: s.slot,
      color: s.color,
      elsewhere: s.projectId !== viewedId ? project?.name ?? 'another project' : null,
    }
  },
  onAnswer: (itemId, decision, extra) => ws.send({ type: 'answer', itemId, decision, ...extra }),
  confirm: (text, onYes) => ui.openConfirm(text.title, text.body, onYes, text.yes),
  onReply: (itemId, text) => ws.send({ type: 'reply', itemId, text }),
  upload: uploadFile,
  onAction: (itemId, actionId, text, value) => actionId === 'cleanup'
    ? void openCleanup(inboxItems.find((i) => i.id === itemId)?.ticketId ?? '')
    : ws.send({
    type: 'action', itemId, actionId, ...(text !== undefined ? { text } : {}), ...(value !== undefined ? { value } : {}),
  }),
  onOpen: (id) => openFromInbox(id),
  hooks: () => api<{ installed: boolean; path: string }>('/api/hooks'),
  installHooks: async () => { await apiPost('/api/hooks') },
  onAuto: (enabled) => ws.send({ type: 'autoAnswer', enabled }),
  onAgent: (change) => ws.send({ type: 'agent', ...change }),
  onLayout: () => fitTerminal(),
  onVoice: detectPhone() ? undefined : (box, button) => cardVoice(box, button),
  onCall: () => startCall(),
})

/*
 * The Super-Orchestrator (super/): with Settings → Workflow → Super-Orchestrator
 * on, the open Orchestrator is a command centre laid over the ring's area. It
 * hosts the card panel above in its Approvals rail and shows tiles in the same
 * focus terminal, re-parented (hostTerminal). Off, or the Orchestrator closed,
 * everything is as it was.
 */
const superEl = document.createElement('main')
superEl.id = 'super'
superEl.hidden = true
ringEl.after(superEl)
/** WorkflowSettings.superOrchestrator, from /api/workflow, Settings and the `team` state. */
let superSetting = false
/** The command centre shows the orchestrator agent's terminal, not a tile. */
let superAgent = false
/** Where the focus cell sits while the command centre shows a terminal; null: in the ring. */
let superHost: HTMLElement | null = null
/** The workspace whose Workspace Orchestrator the command centre shows, or null. */
let superWsAgent: string | null = null
/** Every Workspace Orchestrator the daemon has started, by workspace (`workspaceAgents` messages). */
let workspaceAgents = new Map<string, WorkspaceAgentInfo>()
const superView = new SuperView(superEl, {
  send: (op) => ws.send({ type: 'team', op }),
  projects: () => projects,
  session: (id) => sessionById(id),
  lastShot: (id) => lastShots.get(id),
  showTerminal: (into, id) => superShow(into, id),
  workspaceAgent: (id) => workspaceAgents.get(id),
  openWorkspaceAgent: (workspaceId, restart) => ws.send({ type: 'workspaceAgent', workspaceId, ...(restart ? { restart } : {}) }),
  releaseTerminal: () => superRelease(),
  respawn: (id, resume) => ws.send({ type: 'respawn', id, resume }),
  openTile: (id) => openFromInbox(id),
  agentRunning: () => agent.enabled && agent.id !== null,
  inboxEl: inboxPanel.el,
  phone: () => mobile.matches,
  toast: (m) => { showToast(m) },
})

/*
 * A hands-free voice call with tring (call/): cards are read out as they
 * arrive and answered by voice; anything else goes to the orchestrator agent,
 * whose answers are read out too.
 */
const callScreen = new CallScreen({
  answer: (itemId, decision, answers) => ws.send({ type: 'answer', itemId, decision, ...(answers ? { answers } : {}) }),
  reply: (itemId, text) => ws.send({ type: 'reply', itemId, text }),
  agentPrompt: (text) => ws.send({ type: 'agentPrompt', text }),
  label: (id) => spokenName(id),
  items: () => inboxItems,
  agentOn: () => agent.enabled && agent.id !== null,
  toast: (m) => { showToast(m) },
  beforeStart: () => { dictation?.cancel(); voice.cancel() },
})
function startCall(): void {
  callScreen.start()
}
/** A tile's name as it is said: its project too when another tile has the same name. */
function spokenName(id: string): string {
  const s = sessionById(id)
  if (!s) return 'a tile that has gone'
  const name = s.name ?? s.title ?? `slot ${s.slot}`
  const twins = projects.flatMap((p) => p.sessions).filter((o) => (o.name ?? o.title) === name).length
  const project = projects.find((p) => p.id === s.projectId)
  return twins > 1 && project ? `${name} in ${project.name}` : name
}
/** The first `inbox` after connecting is the backlog, not news worth a chime. */
let inboxSeen = false
/** When the tring sounds: not for a ticket's tiles, once for cards arriving together (chime.ts). */
const chimes = new Chimes(tring)

/**
 * The orchestrator agent (off unless switched on in the inbox). While
 * orchestrator mode is up and the agent is running, the centre terminal is
 * the agent's and the cards sit beside it; everything else about the ring —
 * the focused tile, its slot, the picker — carries on underneath unchanged.
 */
let agent: AgentInfo = { enabled: false, id: null, status: null, error: null }
/** The agent session the centre terminal is showing, or null for the focused tile. */
let shownAgent: string | null = null
/** The Workspace Orchestrator's session while the command centre shows it, else null. */
const wsAgentId = (): string | null => (superView.mounted && superWsAgent ? workspaceAgents.get(superWsAgent)?.id ?? null : null)
/** An orchestrator conversation has the centre: the Super-Orchestrator's agent, or a workspace's. */
const agentView = (): boolean =>
  wsAgentId() !== null || (inboxPanel.isOpen && agent.enabled && agent.id !== null && (!superView.mounted || superAgent))
/** Which orchestrator session the centre shows while agentView(). */
const centreAgent = (): string | null => wsAgentId() ?? agent.id
/**
 * Whether this device owns the PTY size of the session in the centre. Set on
 * focusing (a focus claims) and by the daemon's `size` messages after that.
 */
let sizeMine = true
let sizeTimer: ReturnType<typeof setTimeout> | null = null
let pendingSize: { cols: number; rows: number; claim: boolean } | null = null
/** Whose output the centre terminal shows and whose PTY its keys go to. */
const target = (): string | null => (agentView() ? centreAgent() : focusedId)

const ws = new WsClient({
  // Presence too: a daemon that restarted has forgotten every screen.
  onOpen: () => { hideToast(); reattach(); sayPresence(true) },
  onClose: () => showToast('daemon disconnected — reconnecting'),
  onOutput: (id, data) => { if (id === target()) focusTerm.write(data) },
  onMessage: handleMessage,
})

focusTerm.onInput = (data) => {
  const id = target()
  if (id) ws.send({ type: 'input', id, data })
}

// Drag a file onto the terminal and its path is typed into the prompt, the
// way dropping a file on any other terminal types one (see drop.ts).
refuseStrayDrops(window)
const pasteOpts: PasteOptions = {
  upload: uploadFile,
  ready: () => target() !== null,
  insert: (text) => { focusTerm.paste(text); focusTerm.focus() },
  onError: showToast,
}
attachFileDrop(focusCell, pasteOpts)
attachTileDrag(ringEl, {
  sessionAt: (slot) => sessionAt(slot)?.id,
  onMove: (id, slot) => ws.send({ type: 'move', id, slot }),
})
// Ctrl+V with a screenshot on the clipboard goes the same way (see paste.ts).
attachImagePaste(focusCell, pasteOpts)
// And so does a photo or file picked with the phone's attach button.
const pickFiles = filePicker((files) => { void attachFiles(files) })

/** A phone photo takes a few seconds on mobile data, so the upload says it is under way. */
async function attachFiles(files: File[]): Promise<void> {
  const [only] = files
  const note = showToast(files.length === 1 && only ? `uploading ${only.name}…` : `uploading ${files.length} files…`)
  await insertFiles(files, pasteOpts)
  // Only the note: an error raised by the upload replaced it, and stays up.
  if (toast === note) hideToast()
}

// The phone's mic button (see dictation.ts). While it listens, the words heard
// so far show over the top of the terminal.
const heardEl = document.createElement('div')
heardEl.className = 'heard'
heardEl.hidden = true
heardEl.setAttribute('aria-live', 'polite')
focusCell.append(heardEl)
const makeRecognition = recognitionFactory(window)
const dictation = makeRecognition && new Dictation(makeRecognition, {
  onListening: (on) => { heardEl.hidden = !on; paintSwitcher() },
  onHeard: (text) => { heardEl.textContent = text || 'listening… tap the mic again to finish' },
  // A trailing space, so the next words spoken or typed do not run on. Not
  // focused: the keyboard stays as it was, up or down.
  onText: (text) => { if (target()) focusTerm.paste(text + ' ') },
  onError: showToast,
}, navigator.language)

/*
 * The desktop's microphone (voice.ts): a button on the centre terminal — a
 * tile, or the orchestrator agent — and on each card's reply box. Local
 * Whisper when it is on in Settings, else the browser's recognizer. The words
 * go in as text to edit; nothing is sent. The phone keeps its own mic in the
 * bar below the tabs, and its keyboard's dictation in the reply boxes.
 */
const MIC_SVG = '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" ' +
  'stroke-linecap="round" stroke-linejoin="round"><rect x="5.5" y="1.5" width="5" height="8" rx="2.5"/>' +
  '<path d="M3 7.5a5 5 0 0 0 10 0M8 12.5V15"/></svg>'
const termVoiceBtn = document.createElement('button')
termVoiceBtn.className = 'voice-btn term-voice'
termVoiceBtn.type = 'button'
termVoiceBtn.innerHTML = MIC_SVG
termVoiceBtn.title = 'Talk (Ctrl+Space, then v): the words go into the prompt'
termVoiceBtn.setAttribute('aria-label', 'Voice input')
// On the terminal's own box, not the cell: beside the agent the cell holds the cards too.
if (!detectPhone()) termHost.append(termVoiceBtn)
const termTarget: VoiceTarget = {
  // A trailing space, as on the phone, so the next words do not run on.
  insert: (text) => {
    if (!target()) { showToast('the centre terminal closed, so the words were not used'); return }
    focusTerm.paste(text + ' ')
    focusTerm.focus()
  },
  button: termVoiceBtn,
}
const voice = new Voice({
  onState: (state, at) => {
    for (const b of Array.from(document.querySelectorAll('.voice-btn'))) b.classList.remove('listening', 'transcribing')
    at?.button?.classList.add(state === 'transcribing' ? 'transcribing' : 'listening')
    const onTerminal = at === termTarget
    heardEl.hidden = !(onTerminal && state !== 'idle')
    heardEl.textContent = state === 'transcribing' ? 'transcribing on this PC…' : 'listening… click the mic again to finish'
  },
  onHeard: (text) => { if (voice.isFor(termTarget)) heardEl.textContent = text || 'listening… click the mic again to finish' },
  onError: showToast,
})
termVoiceBtn.onmousedown = (e) => e.preventDefault() // the terminal keeps the keyboard
termVoiceBtn.onclick = (e) => { e.stopPropagation(); termVoice() }
/** Talk into the centre terminal, if there is one to talk into. */
function termVoice(): void {
  if (!voice.busy && !target()) { showToast('open a terminal in the centre first, then talk into it'); return }
  void voice.toggle(termTarget)
}
// No engine at all (Firefox without local Whisper): no buttons to promise one.
void voice.engine().then((engine) => document.body.classList.toggle('no-voice', engine === null))
/** One target per reply box, so a second click on its button stops it. */
const boxTargets = new WeakMap<HTMLTextAreaElement, VoiceTarget>()
function cardVoice(box: HTMLTextAreaElement, button: HTMLButtonElement): void {
  let t = boxTargets.get(box)
  if (!t) {
    t = {
      button,
      insert: (text) => {
        if (!box.isConnected) { showToast('that card was answered meanwhile, so the words were not used'); return }
        const at = box.selectionStart ?? box.value.length
        const end = box.selectionEnd ?? at
        const before = box.value.slice(0, at)
        const sep = before && !/\s$/.test(before) ? ' ' : ''
        box.value = `${before}${sep}${text}${box.value.slice(end)}`
        box.focus()
        const caret = before.length + sep.length + text.length
        box.setSelectionRange(caret, caret)
      },
    }
    boxTargets.set(box, t)
  }
  void voice.toggle(t)
}
// The prefix never reaches the PTY, and nothing reaches it while an overlay
// is up (spec §5.4).
focusTerm.shouldSendKey = (e) => !ui.isOpen() && !isPrefix(e)
// Highlighting copies. The copy can borrow focus for a hidden textarea on an
// http origin, so it is handed back to the terminal afterwards.
focusTerm.onSelect = (text) => {
  void copyToClipboard(text).then((ok) => {
    if (!ok) showToast('could not copy the selection')
    focusTerm.focus()
  })
}

/* ---------- state ---------- */

const viewed = (): ProjectInfo | null => projects.find((p) => p.id === viewedId) ?? null
const sessions = (): SessionInfo[] => viewed()?.sessions ?? []
const sessionAt = (slot: number): SessionInfo | undefined => sessions().find((s) => s.slot === slot)
const sessionById = (id: string): SessionInfo | undefined =>
  projects.flatMap((p) => p.sessions).find((s) => s.id === id)

/** The ring you chose, grown to fit the viewed project's sessions (fitRing). */
function effectiveSize(): RingSize {
  return fitRing(ringSize(), Math.max(0, ...sessions().map((s) => s.slot)))
}

/** Global across every project: the title's job is to reach you elsewhere. */
const globalDone = (): number =>
  projects.reduce((n, p) => n + p.sessions.filter((s) => s.status === 'done').length, 0)

function handleMessage(msg: ServerMessage): void {
  switch (msg.type) {
    case 'state': {
      projects = msg.projects
      const arrived = arrivedTabs(knownProjects, projects)
      knownProjects = new Set(projects.map((p) => p.id))
      update = msg.update ?? update
      tickets = msg.tickets ?? []
      const alive = new Set(projects.flatMap((p) => p.sessions).map((s) => s.id))
      for (const id of lastShots.keys()) if (!alive.has(id)) lastShots.delete(id)
      viewedId = msg.activeProjectId ?? projects[0]?.id ?? null
      for (const id of arrived) freshTabs.add(id)
      render()
      if (arrived.length) revealTab(arrived[arrived.length - 1]!)
      reconcileFocus()
      restoreProjectFocus()
      focusArrival()
      if (usage.wasActive()) showUsage()
      maybeAskForFirstProject()
      superView.refresh()
      break
    }
    case 'status': {
      const s = sessionById(msg.id)
      const was = s?.status
      if (s) {
        s.status = msg.status
        s.since = msg.since
        s.title = msg.title
      }
      // Only on the transition, and only from a live `status` message — the
      // `state` sent on connect is full of already-finished sessions, and
      // chiming for those would ring on every page load. `notable` filters out
      // an app that merely finished starting up. A ticket's tile never rings:
      // its orchestrator cards do (chime.ts).
      chimes.status(s, was, msg, ticketTabs(tickets))
      paintStatuses()
      break
    }
    case 'screen':
      if (msg.id === target()) focusTerm.replay(msg.ansi)
      break
    case 'size':
      if (msg.id !== target()) break
      sizeMine = msg.mine
      if (msg.mine) {
        // Back to this panel's own size; if the panel moved meanwhile, say so.
        const own = focusTerm.fitNow()
        if (own.cols !== msg.cols || own.rows !== msg.rows) sendSize(own, false)
      } else {
        focusTerm.adopt(msg.cols, msg.rows)
      }
      paintSizeNote()
      break
    case 'snapshot': {
      lastShots.set(msg.id, msg.snapshot)
      thumbs.get(msg.id)?.paint(msg.snapshot)
      superView.snapshot(msg.id, msg.snapshot)
      break
    }
    case 'exit':
      paintStatuses()
      break
    case 'error':
      showToast(msg.message)
      break
    case 'autoAnswer':
      inboxPanel.setAuto(msg.enabled, msg.history)
      break
    case 'agentSaid':
      callScreen.agentSaid(msg.text)
      break
    case 'agentPromptRefused':
      callScreen.refused(msg.reason)
      break
    case 'workspaceAgents':
      workspaceAgents = new Map(msg.agents.map((a) => [a.workspaceId, a]))
      // Started (or restarted, a new session) while its tab is up: the centre follows it.
      applyCentre()
      superView.refresh()
      break
    case 'agent':
      agent = msg.agent
      callScreen.setAgent(agent.enabled && agent.id !== null)
      inboxPanel.setAgent(agent)
      applyCentre()
      paintSwitcher()
      superView.refresh()
      break
    case 'team':
      superView.setState(msg.state)
      setSuperSetting(msg.state.enabled)
      // Which tabs are a workspace's, for the workspace tab group.
      workspaceTabs = workspaceTabIds(msg.state)
      paintBar()
      break
    case 'inbox': {
      inboxItems = msg.items
      callScreen.inbox(msg.items)
      const fresh = inboxPanel.setItems(msg.items)
      if (inboxSeen) chimes.cards(fresh)
      inboxSeen = true
      paintStatuses()
      break
    }
  }
}

/* ---------- render ---------- */

const barCallbacks = () => ({
  onSelect: (id: string) => { freshTabs.delete(id); activateProject(id); if (superView.mounted) superView.showProject(id) },
  onAdd: () => promptNewProject(false),
  onContext: (id: string) => projectMenu(id),
  onUpdate: (u: UpdateInfo) => ui.openUpdateNotice(u.current, u.latest),
  onSoundToggle: () => paintStatuses(),
  onSettings: () => openSettings(),
  onCall: () => startCall(),
  onUsage: () => showUsage(),
  onInbox: () => toggleInbox(),
})

/** The tabs started for a Super-Orchestrator workspace (tab-groups.ts), from its last `team` state. */
let workspaceTabs = new Set<string>()

/** The tabs as the bar and the project picker show them: a workspace's in their group when it is on. */
const shownTabs = (): ProjectInfo[] => shownOrder(splitTabs(projects, workspaceTabs, isGrouped()))

/** Rebuilt only when what it shows changes: a finger may be on a tab (repaint.ts). */
let barSig = ''
function paintBar(): void {
  const inbox = { open: inboxPanel.isOpen, count: inboxPanel.count }
  const badges = tabBadges(tickets)
  const usageActive = viewMode === 'usage'
  const group = { ids: [...workspaceTabs], grouped: isGrouped(), open: isGroupOpen() }
  const sig = barSignature({
    projects, viewedId, update, usageActive, inbox, tickets: badges, fresh: freshTabs, sound: soundOn(), usage: usage.isEnabled(), group,
  })
  if (sig === barSig) return
  barSig = sig
  renderBar(barEl, projects, viewedId, barCallbacks(), update, usageActive, inbox, badges, freshTabs, {
    workspaces: workspaceTabs, grouped: group.grouped, open: group.open,
    onToggle: () => { setGroupOpen(!isGroupOpen()); paintBar() },
  })
}

/** Which projects the last state had, to tell a tab that has just opened (arrivedTabs). */
let knownProjects: Set<string> | null = null
/** Tabs opened without you, e.g. a ticket's: marked until opened, or for a while. */
const freshTabs = new Set<string>()

/**
 * Scrolls a tab that has just opened into view, on desktop and phone alike.
 * A ticket's tab opens in the background, at the end of a bar that scrolls
 * sideways, so it could open where nobody would see it.
 */
function revealTab(id: string): void {
  // A workspace's tab in its folded group: the group's tab, marked fresh, is what there is to see.
  const tab = barEl.querySelector<HTMLElement>(`.tab[data-id="${CSS.escape(id)}"]`) ?? barEl.querySelector<HTMLElement>('.tab-group')
  tab?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' })
  setTimeout(() => { if (freshTabs.delete(id)) paintBar() }, 15_000)
}

/**
 * On a phone a ticket's overview and a tile cannot share the screen: open, the
 * overview fills it (style.css); closed, it is one bar above the tile that
 * opens it again. A tap on a PR, or a tile picked, closes it.
 */
let stackOpen = true
let stackSig = ''

function setStackOpen(open: boolean): void {
  if (stackOpen === open) return
  stackOpen = open
  // The terminal's box changes with it, which refits it (the ResizeObserver below).
  paintStack()
}

/**
 * A ticket tab's stack: one row per repo, its PRs bottom up with their
 * status and what holds them. A click on a PR opens its tile: its reviewer's
 * while it is reviewed, else its coder's; on the integration check, its tile.
 */
function paintStack(): void {
  const t = tickets.find((x) => x.projectId === viewedId)
  stackEl.hidden = !t || viewMode === 'usage' || superView.mounted
  // On a phone an open overview is the screen (style.css): only a ticket's that is there, and never over the orchestrator.
  const covers = overviewCovers({ shown: !stackEl.hidden, open: stackOpen, orchestrator: agentView() })
  stackEl.classList.toggle('open', covers)
  if (!t) { stackEl.replaceChildren(); stackSig = ''; return }
  // Rebuilt only when what it shows changes: a finger may be on a chip (repaint.ts).
  const sig = stackSignature(t, covers)
  if (sig === stackSig) return
  stackSig = sig
  const open = (slot: number): void => { focusSlot(slot); setStackOpen(false) }
  // The phone's way back to the overview, and away from it (hidden on desktop).
  const toggle = document.createElement('button')
  toggle.type = 'button'
  toggle.className = 'stack-toggle'
  toggle.textContent = covers ? 'Show the tile ▾' : `▸ ${t.localKey} overview · ${t.done}/${t.total}`
  // From the orchestrator, the overview is back where it was: leave the orchestrator for it.
  toggle.onclick = () => {
    if (!agentView()) { setStackOpen(!stackOpen); return }
    stackOpen = true
    closeInbox()
  }
  const rows = workRows(t).map((r) => {
    const row = document.createElement('div')
    row.className = `stack-row shape-${r.shape}`
    const head = document.createElement('span')
    head.className = 'stack-repo'
    head.textContent = r.repo
    head.title = `builds on ${r.base}`
    row.append(head)
    // A single PR: its units' commits inside one outline, with its branch.
    const into = r.shape === 'single' ? document.createElement('span') : row
    if (r.shape === 'single') {
      into.className = 'stack-single'
      const b = document.createElement('span')
      b.className = 'stack-single-branch'
      b.textContent = `${r.combined?.branch ?? 'single PR'} · ${r.combined?.label ?? ''}`
      into.append(b)
      row.append(into)
    }
    for (const c of r.chips) {
      if (c.joined) {
        const arrow = document.createElement('span')
        arrow.className = 'stack-join'
        arrow.textContent = '←'
        arrow.setAttribute('aria-hidden', 'true')
        into.append(arrow)
      }
      const chip = document.createElement('button')
      chip.type = 'button'
      chip.className = `stack-chip status-${c.status}${c.marks.length ? ' held' : ''}`
      chip.title = [`${c.key} ${c.title}`, `on ${c.on}`, ...c.marks, ...(c.prUrl ? [c.prUrl] : [])].join('\n')
      const k = document.createElement('b')
      k.textContent = c.key.replace(`${t.localKey}-`, '')
      const label = document.createElement('span')
      label.textContent = `${c.title} · ${c.label}`
      chip.append(k, label)
      if (c.marks.length) {
        const m = document.createElement('i')
        m.textContent = c.marks.some((x) => x.startsWith('stuck')) ? '\u26a0' : c.marks.includes('needs restack') ? '\u27f3' : '\u23f8'
        chip.append(m)
      }
      if (c.verified !== null) chip.classList.add(c.verified ? 'verified' : 'unverified')
      chip.disabled = c.slot === null
      chip.onclick = () => { if (c.slot !== null) open(c.slot) }
      into.append(chip)
    }
    if (r.integration) {
      const slot = r.integration.slot
      const i = document.createElement(slot !== null ? 'button' : 'span')
      i.className = `stack-integration ${r.integration.state}`
      i.textContent = r.integration.label
      if (slot !== null) {
        (i as HTMLButtonElement).type = 'button'
        i.onclick = () => open(slot)
      }
      row.append(i)
    }
    if (r.combined && r.shape !== 'single') {
      const f = document.createElement('span')
      f.className = 'stack-final'
      f.textContent = `${r.combined.branch} · ${r.combined.label}`
      if (r.combined.prUrl) f.title = r.combined.prUrl
      row.append(f)
    }
    return row
  })
  const title = document.createElement('span')
  title.className = 'stack-title'
  title.textContent = workTitle(t)
  stackEl.replaceChildren(toggle, title, ...rows)
}

/** Clean up… on a finished ticket's card: the dialog, then only what was ticked. */
async function openCleanup(ticketId: string): Promise<void> {
  try {
    const { items } = await api<{ items: ui.CleanupChoice[] }>(`/api/tickets/${encodeURIComponent(ticketId)}/cleanup`)
    const t = tickets.find((x) => x.id === ticketId)
    ui.openCleanupDialog(`Clean up ${t?.localKey ?? 'the ticket'}`, items, (ids) => {
      void apiPost<{ results: Array<{ id: string; error: string | null }> }>(`/api/tickets/${encodeURIComponent(ticketId)}/cleanup`, { items: ids })
        .then((r) => {
          const failed = r.results.filter((x) => x.error)
          showToast(failed.length ? `not removed: ${failed.map((x) => `${x.id} (${x.error})`).join('; ')}` : 'cleaned up')
        }, (err: Error) => showToast(`could not clean up: ${err.message}`))
    })
  } catch (err) {
    showToast(`could not clean up: ${(err as Error).message}`)
  }
}

function render(): void {
  paintBar()
  paintStack()
  renderRing()
  paintStatuses()
}

/** Rebuild tiles only when the slot layout actually changed, so repainting a
 *  thumbnail never has its canvas pulled out from under it. */
function renderRing(): void {
  const size = effectiveSize()
  const sig = `${viewedId}|${size}|` + sessions().map((s) => `${s.slot}:${s.id}`).sort().join(',')
  if (sig === ringSig) return
  ringSig = sig

  applyRing(ringEl, focusCell, size)
  // Detaching the focus cell would take the live terminal's canvas out of the
  // document; re-attaching it does not repaint, so the previous session's
  // pixels can survive a rebuild. Only the tiles are replaced.
  for (const child of Array.from(ringEl.children)) {
    if (child !== focusCell) child.remove()
  }
  if (!superHost && focusCell.parentElement !== ringEl) ringEl.append(focusCell)
  tiles.clear()
  thumbs.clear()

  for (let slot = 1; slot <= size; slot++) {
    const s = sessionAt(slot)
    // A div, not a button: tiles carry their own action button, and nesting
    // buttons is invalid markup that swallows the inner click in some engines.
    const tile = document.createElement('div')
    tile.className = 'tile'
    tile.tabIndex = 0
    // A tile is focusable so it can be tabbed to, but pressing a mouse on one
    // must not move the keyboard there — it does nothing with it, and the
    // terminal goes deaf. Cancelling the default on mousedown keeps the
    // keyboard where it belongs without the round trip through blur and back,
    // and covers the action button nested inside, whose own click is stopped
    // from bubbling and so never reaches the guard below.
    tile.onmousedown = (e) => e.preventDefault()
    placeInGrid(tile, slot, size)
    tile.dataset['slot'] = String(slot)

    if (!s) {
      tile.classList.add('empty')
      tile.textContent = `+ ${legendForSlot(slot)}`
      tile.onclick = () => promptNewSession(slot)
    } else {
      const canvas = document.createElement('canvas')
      tile.append(canvas)
      const thumb = new Thumbnail(canvas)
      thumbs.set(s.id, thumb)
      // A rebuild discards the old canvas, and the daemon only resends a
      // screen when it changes — so without this an idle session goes black
      // until it next prints something, which may be never.
      const shot = lastShots.get(s.id)
      if (shot) thumb.paint(shot)

      // The centred label: the slot number in a circle (visible only while
      // `done`, so the key to press is the biggest thing on a finished tile)
      // above the session name. `.meta` below keeps the small footer.
      const label = document.createElement('div')
      label.className = 'label'
      const badge = span('slot-badge')
      badge.textContent = String(slot)
      label.append(badge, span('big-nm'))
      tile.append(label)

      // Only the parts that cannot change while this session holds the slot.
      // Everything else is paintTile's, or it goes stale behind this guard.
      const meta = document.createElement('div')
      meta.className = 'meta'
      const key = document.createElement('span')
      key.className = 'key'
      key.textContent = String(slot)
      meta.append(key, span('nm'), span('cwd'))
      tile.append(meta)
      tile.onclick = () => focusSession(s.id)
      tile.oncontextmenu = (e) => {
        e.preventDefault()
        sessionMenu(s.id)
      }

      const btn = document.createElement('button')
      btn.className = 'tile-action'
      btn.onclick = (e) => {
        e.stopPropagation()
        ws.send({ type: 'respawn', id: s.id })
      }
      tile.append(btn)

      paintTile(tile, s)
    }

    tiles.set(slot, tile)
    ringEl.append(tile)
  }
  requestAnimationFrame(() => fitTerminal())
}

const span = (cls: string): HTMLElement => {
  const el = document.createElement('span')
  el.className = cls
  return el
}

/**
 * Everything about a tile that can change while the session keeps its slot.
 *
 * renderRing rebuilds only when the slot layout does, so a thumbnail's canvas
 * is never pulled out from under it — which means a rename, a new window
 * title, a `cd` or an exit reach the tile through here or not at all.
 */
function paintTile(tile: HTMLElement, s: SessionInfo | undefined): void {
  tile.classList.remove('st-idle', 'st-busy', 'st-done', 'st-exited', 'viewing', 'asking')
  tile.style.removeProperty('--tint')
  if (!s) return

  tile.classList.add(`st-${s.status}`)
  if (s.id === focusedId) tile.classList.add('viewing')
  if (inboxPanel.countFor(s.id) > 0) tile.classList.add('asking')
  if (s.color) tile.style.setProperty('--tint', s.color)

  const name = s.name ?? s.title ?? 'shell'
  const nm = tile.querySelector<HTMLElement>('.nm')
  if (nm) nm.textContent = name
  const bigNm = tile.querySelector<HTMLElement>('.big-nm')
  if (bigNm) bigNm.textContent = name
  const cwd = tile.querySelector<HTMLElement>('.cwd')
  if (cwd) cwd.textContent = s.cwd.split('/').filter(Boolean).pop() ?? ''
  tile.title = `${legendForSlot(s.slot)} — ${s.cwd}`

  const btn = tile.querySelector<HTMLButtonElement>('.tile-action')
  const action = respawnAction(s)
  if (!btn) return
  btn.hidden = !action
  if (action) {
    btn.textContent = action.label
    btn.title = action.title
  }
}

/**
 * A dead tile offers a restart in place (spec §4.2), and a session carrying a
 * command it has not run — the shape every restored session has, since restore
 * deliberately spawns a plain shell — offers that command as a one-key re-run.
 */
function respawnAction(s: SessionInfo): { label: string; title: string } | null {
  if (s.parked) return { label: '\u263e', title: 'Parked to free memory: open it, or click here, and Claude Code comes back in the same conversation' }
  if (s.status === 'exited') {
    return {
      label: '\u21bb',
      title: s.command ? `Restart: ${s.command}` : `Restart shell (exit ${s.exitCode ?? '?'})`,
    }
  }
  if (s.command && s.status === 'idle') {
    return { label: '\u25b8', title: `Run: ${s.command}` }
  }
  return null
}

function paintStatuses(): void {
  for (let slot = 1; slot <= effectiveSize(); slot++) {
    const tile = tiles.get(slot)
    if (!tile) continue
    paintTile(tile, sessionAt(slot))
  }
  paintBar()
  paintSwitcher()
  inboxPanel.repaint()
  const done = globalDone()
  document.title = done > 0 ? `(${done}) tring` : 'tring'
}

/**
 * On a phone the ring is hidden by the stylesheet, so this bar is the only
 * thing that says which session is in the centre and how many have finished.
 * The count is this project's: "next finished" walks this project's slots.
 */
let switcherSig = { shape: '', label: '' }
function paintSwitcher(): void {
  switcherEl.hidden = !mobile.matches || viewMode !== 'ring'
  if (switcherEl.hidden) {
    switcherSig = { shape: '', label: '' }
    // The bar holds the only button that stops the mic, so the mic goes with it.
    dictation?.cancel()
    return
  }
  const focused = focusedId ? sessionById(focusedId) ?? null : null
  const done = sessions().filter((s) => s.status === 'done').length
  const listening = dictation?.listening ?? false
  const inbox = { open: inboxPanel.isOpen, count: inboxPanel.count }
  const ws = wsAgentId() && superWsAgent ? workspaceAgents.get(superWsAgent) : undefined
  const override = agentView() ? { key: '\u25c6', name: ws ? 'Workspace Orchestrator' : 'Orchestrator', status: (ws ?? agent).status ?? 'idle' } : null
  const state = { focused, done, listening, inbox, override }
  // Rebuilt only when its buttons change; a name or status that moved on is
  // rewritten in place (repaint.ts: every title change sends a status).
  const sig = switcherSignature(state)
  if (sig.shape === switcherSig.shape) {
    if (sig.label !== switcherSig.label) paintSwitcherLabel(switcherEl, state)
    switcherSig = sig
    return
  }
  switcherSig = sig
  renderSwitcher(switcherEl, state, {
    onOpen: openPicker, onNext: nextDone, onEsc: escFromButton,
    onPaste: pasteFromButton, onAttach: pickFiles, onCopy: copyFromButton,
    onMic: dictation ? () => dictation.toggle() : undefined,
    onInbox: toggleInbox,
    onCall: callScreen.supported ? startCall : undefined,
  })
}

/** The switcher's Esc button: the key a phone keyboard does not have. */
function escFromButton(): void {
  const id = target()
  if (id) ws.send({ type: 'input', id, data: '\x1b' })
}

/** The switcher's paste button: the clipboard if it can be read, a sheet if not. */
function pasteFromButton(): void {
  void pasteFromClipboard({
    ...pasteOpts,
    fallback: () => ui.openPasteSheet({
      onText: pasteOpts.insert,
      onImages: (files) => { void insertFiles(files, pasteOpts) },
    }),
  })
}

/** The switcher's copy button: the screen's links and text, as a sheet to copy from. */
function copyFromButton(): void {
  if (!target()) return
  const buffer = focusTerm.term.buffer.active
  ui.openCopySheet(
    { text: screenText(buffer, focusTerm.term.rows), links: recentLinks(buffer) },
    copyToClipboard,
  )
}

/* ---------- actions ---------- */

/**
 * Fits the centre terminal to its panel and tells the daemon, for whichever
 * session it shows — a tile or the orchestrator agent. (It used to send only
 * for a focused tile, so the agent's PTY never followed the card column's
 * drag: the terminal kept its old width and the cards slid over it.)
 *
 * `claim` is a deliberate act on this device — a window resize, a click, the
 * window coming back to the front — and takes the PTY's size for it. Without
 * it, a device that does not own the size (see the daemon's size-owner.ts)
 * stays drawn at the owner's size and only reports its own.
 */
function fitTerminal(claim = false): void {
  const id = target()
  if (!sizeMine && !claim) {
    const own = focusTerm.proposed()
    if (id && own) sendSize(own, false)
    return
  }
  const size = focusTerm.fitNow()
  if (id) sendSize(size, claim)
  for (const t of thumbs.values()) t.refresh()
}

/**
 * Debounced: a drag fits xterm every frame, but the PTY gets one resize when
 * the size settles — a resize per pixel makes Claude Code redraw per pixel.
 * A claim is never lost to the debounce.
 */
function sendSize(size: { cols: number; rows: number }, claim: boolean): void {
  pendingSize = { ...size, claim: claim || (pendingSize?.claim ?? false) }
  if (sizeTimer) clearTimeout(sizeTimer)
  const flush = (): void => {
    sizeTimer = null
    const p = pendingSize
    pendingSize = null
    if (p && target()) ws.send({ type: 'resize', cols: p.cols, rows: p.rows, ...(p.claim ? { claim: true } : {}) })
  }
  // A claim goes at once: the keystroke that made it is on its way too, and
  // should land at this device's size.
  if (claim) flush()
  else sizeTimer = setTimeout(flush, 80)
}

/** Every focus carries this device's own size, and takes the PTY's size for it. */
function sendFocus(id: string | null): void {
  const { cols, rows } = focusTerm.fitNow()
  sizeMine = true
  paintSizeNote()
  ws.send({ type: 'focus', id, cols, rows })
}

/**
 * Over the terminal while another device owns its size: what is going on, and
 * the way back. Any click or keystroke on the terminal claims it too.
 */
const sizeNote = document.createElement('button')
sizeNote.className = 'size-note'
sizeNote.type = 'button'
sizeNote.hidden = true
sizeNote.textContent = 'Sized for another screen \u00b7 click to fit here'
sizeNote.onclick = (e) => { e.stopPropagation(); fitTerminal(true); focusTerm.focus() }
focusCell.append(sizeNote)

function paintSizeNote(): void {
  sizeNote.hidden = sizeMine || !target()
}

// Using this device is claiming it: back to the front, or a press on its terminal.
window.addEventListener('focus', () => fitTerminal(true))
document.addEventListener('visibilitychange', () => { if (!document.hidden) { fitTerminal(true); focusTerm.repaint() } })
termHost.addEventListener('pointerdown', () => { if (!sizeMine) fitTerminal(true) })
// And typing or pasting into it. Listened for here, on real key and paste
// events, not on what xterm sends the PTY: that also carries xterm's own
// answers to a program's queries, which a redraw on this device would set off.
termHost.addEventListener('keydown', () => { if (!sizeMine) fitTerminal(true) }, true)
termHost.addEventListener('paste', () => { if (!sizeMine) fitTerminal(true) }, true)

// Whatever changes the terminal's box — the card column's handle, cards
// arriving above it on a phone, the diff panel, the window — or shows it
// again after it was hidden refits it, once per frame (FocusTerminal watches
// the box and redraws itself; term-visibility.ts).
let fitFrame = 0
focusTerm.onShown = () => {
  if (fitFrame) return
  fitFrame = requestAnimationFrame(() => { fitFrame = 0; fitTerminal() })
}

function focusSession(id: string | null, keepInbox = false): void {
  showRing()
  // Picking a session is leaving the inbox for it — except where the focus
  // moves on its own (a project switch restoring where you were), which must
  // not pull you out of a view you chose.
  if (!keepInbox && inboxPanel.isOpen) closeInbox()
  attachSession(id)
  // Also when the session did not change. Whatever got us here — a click on a
  // tile, a key in the picker — left the keyboard somewhere else, and
  // attachSession returns early rather than re-aiming at what it already has.
  if (focusedId && !inboxPanel.isOpen) focusTerm.focus()
}

function toggleInbox(): void {
  if (inboxPanel.isOpen) closeInbox()
  else openInbox()
}

function openInbox(): void {
  showRing()
  // With the agent running the keyboard goes to it, not to the first card.
  inboxPanel.open(!(agent.enabled && agent.id))
  applySuper()
  applyCentre()
  paintBar()
  paintSwitcher()
}

function closeInbox(): void {
  inboxPanel.close()
  applySuper()
  applyCentre()
  paintBar()
  paintSwitcher()
  if (focusedId) focusTerm.focus()
}

/**
 * Points the centre terminal at the agent or back at the focused tile, when
 * that changes. The socket's focus moves with it, so output, replay and
 * resizes follow; the tile's own focus is left alone to come back to.
 */
function applyCentre(): void {
  const want = agentView() ? centreAgent() : null
  focusCell.classList.toggle('agent-view', want !== null)
  // In the command centre the cards are in its Approvals rail, never beside the terminal.
  inboxPanel.setBeside(want !== null && !superView.mounted)
  // A ticket's overview steps aside on a phone while the orchestrator has the centre.
  paintStack()
  if (want === shownAgent) return
  shownAgent = want
  dictation?.cancel()
  focusTerm.clear()
  // After layout: the cards beside the terminal take width it must not count.
  requestAnimationFrame(() => {
    sendFocus(target())
    for (const t of thumbs.values()) t.refresh()
    if (want) focusTerm.focus()
  })
}

/** A card's Open: that session in the centre, across projects if need be. */
function openFromInbox(id: string): void {
  const s = sessionById(id)
  if (!s) return
  closeInbox()
  if (s.projectId !== viewedId) {
    lastFocused.set(s.projectId, s.id)
    activateProject(s.projectId)
    return
  }
  focusSession(s.id)
}

/**
 * Point the centre terminal at a session and tell the daemon so.
 *
 * Separate from focusSession because the two paths that re-aim the focus on
 * their own — a respawn, a reconnect — must not also drag the window back to
 * the ring from wherever the user had put it.
 */
function attachSession(id: string | null): void {
  if (id && id === focusedId) return
  // The agent has the centre: the tile becomes the one to come back to, and
  // nothing is sent or drawn for it until orchestrator mode closes.
  if (agentView()) {
    const s = id ? sessionById(id) : undefined
    if (focusedId) prevFocusedId = focusedId
    focusedId = s?.id ?? null
    focusedSlot = s?.slot ?? null
    diffPanel.setSession(focusedId)
    if (s) lastFocused.set(s.projectId, s.id)
    paintStatuses()
    return
  }
  // Words spoken to one session never land in the next one's prompt.
  if (voice.isFor(termTarget)) voice.cancel()
  dictation?.cancel()
  // Never aim at a session that is not in the state we hold — `prevFocusedId`
  // can outlive one. The daemon would take the focus, send nothing back, and
  // the centre terminal would sit frozen with nothing on screen saying why.
  const s = id ? sessionById(id) : undefined
  if (focusedId) prevFocusedId = focusedId
  focusedId = s?.id ?? null
  focusedSlot = s?.slot ?? null
  diffPanel.setSession(focusedId)
  if (!s) {
    focusTerm.clear()
    paintStatuses()
    return
  }
  lastFocused.set(s.projectId, s.id)
  sendFocus(s.id)
  focusTerm.focus()
  paintStatuses()
}

/**
 * Re-asserts the focus on a socket that has just opened.
 *
 * The daemon records what each *socket* is watching, so a reconnect — a laptop
 * waking, a daemon restart, a background tab the browser dropped — leaves it
 * with no record of this one, and output for the focused session stops being
 * sent. Keystrokes still arrive at the PTY, and the thumbnail still updates,
 * so the only symptom is a centre terminal that answers nothing: pressing
 * enter on a question Claude is asking looks like a key that does not work.
 *
 * Re-sending `focus` also asks for a replay, which is what we want regardless
 * after a gap in which output was missed.
 */
function reattach(): void {
  const id = target()
  if (!id) return
  sendFocus(id)
}

/** Follows the focus into whatever now holds its slot (see focus-target.ts). */
function reconcileFocus(): void {
  if (focusedId === null || focusedSlot === null) return
  const next = followFocus({ id: focusedId, slot: focusedSlot }, sessions())
  if (next && next.id === focusedId) {
    focusedSlot = next.slot
    return
  }
  attachSession(next?.id ?? null)
}

function focusSlot(slot: number): void {
  const s = sessionAt(slot)
  if (s) focusSession(s.id)
  else promptNewSession(slot)
}

/**
 * A view mode, not a project: it owns no slots, spawns nothing and persists
 * nothing on the daemon. Only the centre of the window changes.
 */
function showUsage(): void {
  if (viewMode === 'usage') return
  viewMode = 'usage'
  ringEl.hidden = true
  usageEl.hidden = false
  usage.renderUsage(usageEl, null, null)
  void refreshUsage()
  usageTimer = setInterval(() => void refreshUsage(), 30_000)
  usage.setActive(true)
  applySuper()
  paintBar()
  paintSwitcher()
}

function showRing(): void {
  if (viewMode === 'ring') return
  viewMode = 'ring'
  if (usageTimer) clearInterval(usageTimer)
  usageTimer = null
  usageEl.hidden = true
  ringEl.hidden = false
  usage.setActive(false)
  applySuper()
  paintBar()
  paintSwitcher()
  requestAnimationFrame(() => fitTerminal())
}

/* ---------- the Super-Orchestrator ---------- */

function setSuperSetting(on: boolean): void {
  if (on === superSetting) return
  superSetting = on
  applySuper()
}

/** Mounted while the setting is on, the Orchestrator open and the ring (not Usage) in view. */
function applySuper(): void {
  const want = superSetting && inboxPanel.isOpen && viewMode === 'ring'
  ringEl.hidden = viewMode !== 'ring' || want
  if (want === superView.mounted) return
  if (want) {
    superView.mount()
  } else {
    superView.unmount()
    // The card panel goes back over the terminal, where InboxPanel put it.
    focusCell.insertBefore(inboxPanel.el, heardEl)
  }
  applyCentre()
  paintStack()
  requestAnimationFrame(() => fitTerminal())
}

/**
 * The command centre's Terminals (or its agent view): the real focus cell is
 * moved into `into`, and pointed at the tile, or at the orchestrator agent.
 * A tile in another tab opens that tab, as a card's Open does.
 */
function superShow(into: HTMLElement, id: string): void {
  superAgent = id === 'agent'
  superWsAgent = id.startsWith('workspace:') ? id.slice('workspace:'.length) : null
  hostTerminal(into)
  applyCentre()
  if (superAgent || superWsAgent) return
  const s = sessionById(id)
  if (!s) return
  if (s.projectId !== viewedId) {
    lastFocused.set(s.projectId, s.id)
    activateProject(s.projectId)
    return
  }
  attachSession(s.id)
  focusTerm.focus()
}

function superRelease(): void {
  superAgent = false
  superWsAgent = null
  hostTerminal(null)
  applyCentre()
}

function hostTerminal(into: HTMLElement | null): void {
  superHost = into
  const parent = into ?? ringEl
  if (focusCell.parentElement !== parent) parent.append(focusCell)
  // Moved, or put back where it was, the canvas can hold stale pixels: refit
  // and redraw. Shown only later (its pane still hidden), FocusTerminal
  // redraws itself when it appears.
  requestAnimationFrame(() => { fitTerminal(); focusTerm.repaint() })
}

async function refreshUsage(): Promise<void> {
  if (viewMode !== 'usage') return
  try {
    usage.renderUsage(usageEl, await usage.fetchUsage(), null)
  } catch (err) {
    usage.renderUsage(usageEl, null, (err as Error).message)
  }
}

function openSettings(): void {
  ui.openSettingsDialog({ ring: ringSize(), usage: usage.isEnabled(), workspaceGroup: isGrouped() }, (v) => {
    if (v.workspaceGroup !== isGrouped()) setGrouped(v.workspaceGroup)
    if (v.usage !== usage.isEnabled()) {
      usage.setEnabled(v.usage)
      if (!v.usage) showRing()
    }
    void refreshSuperSetting()
    if (v.ring !== ringSize()) changeRingSize(v.ring)
    else { paintBar(); void refreshUsage() }
    // Notifications are a phone's: a desktop is not offered them at all.
    // The workflow and a call's spoken voice are the daemon's, so both are offered them.
  }, detectPhone() ? [notificationsSection(), uprightSection(keepUpright), speechSection(), workflowSection()] : [voiceSection(() => {
    voice.forget()
    void voice.engine().then((engine) => document.body.classList.toggle('no-voice', engine === null))
  }), speechSection(), workflowSection()])
}

function changeRingSize(size: RingSize): void {
  setRingSize(size)
  render()
  const shown = effectiveSize()
  if (shown !== size) {
    showToast(`slots above ${size} are still in use — the ring stays at ${shown} until they are closed`)
  } else {
    hideToast()
  }
}

function activateProject(id: string): void {
  showRing()
  if (id === viewedId) return
  viewedId = id
  dictation?.cancel()
  focusedId = null
  focusedSlot = null
  diffPanel.setSession(null)
  if (!agentView()) focusTerm.clear()
  // The project's sessions arrive with the next `state`, so the session to
  // return to can only be chosen once they do.
  restoreFocusFor = id
  ws.send({ type: 'activateProject', projectId: id })
}

function focusArrival(): void {
  const slot = focusOnArrival
  if (slot === null) return
  const s = sessionAt(slot)
  if (!s) return
  focusOnArrival = null
  focusSession(s.id, true)
}

/** Puts you back in the session you were last using in this project. */
function restoreProjectFocus(): void {
  const want = restoreFocusFor
  if (!want || want !== viewedId) return
  restoreFocusFor = null
  const id = lastFocused.get(want)
  if (id && sessions().some((s) => s.id === id)) focusSession(id, true)
}

function nextDone(): void {
  const list = sessions()
  const current = sessionAt(sessionById(focusedId ?? '')?.slot ?? 0)
  const start = current?.slot ?? 0
  const size = effectiveSize()
  for (let i = 1; i <= size; i++) {
    const slot = ((start + i - 1) % size) + 1
    const s = list.find((x) => x.slot === slot)
    if (s?.status === 'done') return focusSession(s.id)
  }
}

function promptNewSession(slot: number): void {
  const project = viewed()
  if (!project) return
  ui.openNewSessionDialog({ cwd: project.root, slot }, (v) => {
    if (mobile.matches) focusOnArrival = slot
    ws.send({ type: 'create', projectId: project.id, slot, cwd: v.cwd, ...(v.command ? { command: v.command } : {}), ...(v.name ? { name: v.name } : {}) })
  })
}

function promptNewProject(blocking: boolean): void {
  ui.openProjectDialog(
    { title: blocking ? 'Create your first project' : 'New project', root: '', blocking },
    (name, root) => ws.send({ type: 'createProject', name, root }),
  )
}

/** Right-clicking a tile: the two things that belong to the tile itself. */
function sessionMenu(id: string): void {
  const s = sessionById(id)
  if (!s) return
  ui.openSessionDialog(
    s,
    (v) => {
      if (v.name !== (s.name ?? '')) ws.send({ type: 'rename', id, name: v.name })
      if (v.color !== s.color) ws.send({ type: 'color', id, color: v.color })
    },
    () => killSession(s),
    {
      open: diffPanel.isOpen,
      // The panel always describes the centre terminal, so opening it from
      // another tile brings that tile to the centre first.
      onToggle: () => {
        if (!diffPanel.isOpen) focusSession(id)
        diffPanel.toggle()
      },
    },
  )
}

/** Kills the PTY and frees the slot, so the tile goes back to `+`. */
function killSession(s: SessionInfo): void {
  ui.openConfirm(
    'Delete session',
    `Slot ${s.slot} — ${s.cwd}. The slot goes back to empty.`,
    () => ws.send({ type: 'kill', id: s.id }),
  )
}

function projectMenu(id: string): void {
  const p = projects.find((x) => x.id === id)
  if (!p) return
  ui.openProjectDialog(
    {
      title: 'Project settings',
      name: p.name,
      root: p.root,
      rootLocked: true,
      onDelete: () => {
        const n = p.sessions.length
        ui.openConfirm(
          `Delete ${p.name}?`,
          n > 0
            ? `This kills ${n} session${n === 1 ? '' : 's'} in this project.`
            : 'This project has no running sessions.',
          () => ws.send({ type: 'deleteProject', projectId: id }),
        )
      },
    },
    (name) => ws.send({ type: 'renameProject', projectId: id, name }),
  )
}

function maybeAskForFirstProject(): void {
  if (projects.length > 0) { askedForFirstProject = false; return }
  if (askedForFirstProject || ui.isOpen()) return
  askedForFirstProject = true
  promptNewProject(true)
}

/* ---------- keys (spec §5.5) ---------- */

document.addEventListener('keydown', (e) => {
  if (ui.isOpen()) return pickerKey(e)

  if (isPrefix(e)) {
    e.preventDefault()
    openPicker()
  }
})

/**
 * The keyboard belongs to the terminal.
 *
 * Everything else on the ring is a click target that keeps the DOM focus it
 * takes — a project tab, the settings button, a tile — and the browser then
 * delivers keystrokes there instead of to the terminal. Nothing looks wrong
 * while it is happening: the tile still carries its viewing border, the
 * session is still running, output still arrives. Only the keys do nothing,
 * so answering a question Claude asked is impossible until you happen to
 * click the terminal itself.
 *
 * A panel is the exception — its fields are the one place the keyboard is
 * meant to go instead — and so is the usage view, which has no terminal.
 */
document.addEventListener('click', (e) => {
  if (ui.isOpen() || viewMode !== 'ring') return
  // The command centre's fields keep their clicks; only a click on its terminal goes to it.
  if (superView.mounted) {
    if (superHost && focusCell.contains(e.target as Node)) focusTerm.focus()
    return
  }
  // Beside the agent, the cards keep the clicks made on them; anywhere else
  // goes back to typing to the agent.
  if (agentView()) {
    if (!inboxPanel.el.contains(e.target as Node)) focusTerm.focus()
    return
  }
  if (!focusedId || inboxPanel.isOpen) return
  focusTerm.focus()
})

/** Ctrl+Space on desktop, a tap on the switcher on a phone: the same picker. */
function openPicker(): void {
  if (ui.isOpen()) return
  showRing()
  overlayMode = 'picker'
  const t = tickets.find((x) => x.projectId === viewedId)
  ui.openPicker(viewed(), projects, globalDone(), {
    // A tile picked is a tile to see: on a phone, the ticket's overview steps aside.
    onPickSlot: (slot) => { overlayMode = null; focusSlot(slot); setStackOpen(false) },
    onPickProject: (id) => { overlayMode = null; activateProject(id) },
    onNextDone: () => { overlayMode = null; nextDone() },
    onNewSession: () => { overlayMode = null; newSessionInFirstEmptySlot() },
  }, t ? ticketTileLabels(t) : undefined)
}

function newSessionInFirstEmptySlot(): void {
  const size = effectiveSize()
  const empty = [...Array(size)].map((_, i) => i + 1).find((s) => !sessionAt(s))
  if (empty) promptNewSession(empty)
  else showToast(`all ${size} slots are full`)
}

function pickerKey(e: KeyboardEvent): void {
  if (overlayMode === null) return // a dialog is up; let it have its keys

  if (overlayMode === 'projects') {
    const n = Number(e.key)
    const shown = shownTabs()
    if (n >= 1 && n <= 9 && shown[n - 1]) {
      e.preventDefault()
      const target = shown[n - 1]!
      ui.close()
      overlayMode = null
      activateProject(target.id)
      return
    }
  }

  const slot = slotForEvent(e)
  // The keymap always binds all 24; a smaller ring simply has no slot 13.
  if (slot !== null && slot <= effectiveSize() && overlayMode === 'picker') {
    e.preventDefault()
    ui.close()
    overlayMode = null
    focusSlot(slot)
    return
  }

  if (isPrefix(e) || e.code === 'Space') {
    e.preventDefault()
    ui.close()
    overlayMode = null
    if (prevFocusedId) focusSession(prevFocusedId)
    return
  }

  const action = actionForEvent(e)
  if (!action) return
  e.preventDefault()
  const current = focusedId ? sessionById(focusedId) : undefined

  switch (action) {
    case 'close':
      ui.close()
      overlayMode = null
      break
    case 'next-done':
      ui.close(); overlayMode = null; nextDone()
      break
    case 'projects':
      ui.close()
      overlayMode = 'projects'
      ui.openProjectPicker(shownTabs(), (id) => { overlayMode = null; activateProject(id) },
        isGrouped() ? projects.filter((p) => !workspaceTabs.has(p.id)).length : null)
      break
    case 'new-session':
      ui.close(); overlayMode = null
      newSessionInFirstEmptySlot()
      break
    case 'rename':
      if (!current) break
      ui.close(); overlayMode = null
      sessionMenu(current.id)
      break
    case 'kill':
      if (!current) break
      ui.close(); overlayMode = null
      killSession(current)
      break
    case 'orchestrator':
      ui.close(); overlayMode = null
      toggleInbox()
      break
    case 'mark-seen':
      if (current) ws.send({ type: 'ack', id: current.id })
      ui.close(); overlayMode = null
      break
    case 'voice':
      // Talk into the centre terminal: the phone's mic there, the desktop's here.
      ui.close(); overlayMode = null
      if (mobile.matches) dictation?.toggle()
      else termVoice()
      break
  }
}

/* ---------- misc ---------- */

let toast: HTMLElement | null = null
function showToast(message: string): HTMLElement {
  hideToast()
  toast = document.createElement('div')
  toast.id = 'toast'
  toast.textContent = message
  document.body.append(toast)
  return toast
}
function hideToast(): void {
  toast?.remove()
  toast = null
}

// Installable as an app (spec §5.12). Production only: Vite's dev server does
// not serve the worker, and a worker registered against it would shadow HMR.
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => { /* still a web page */ })
}

window.addEventListener('resize', () => fitTerminal(true))
// Crossing the phone breakpoint swaps ring for switcher, and the terminal
// changes size with it, so both are redone together.
function onMobileChange(): void {
  paintSwitcher()
  // The card column turns into a band above the terminal, or back: its size
  // is a width in one layout and a height in the other.
  inboxPanel.setBeside(agentView() && !superView.mounted)
  superView.refresh()
  requestAnimationFrame(() => fitTerminal(true))
}
mobile.addEventListener('change', onMobileChange)

/** Keep tring upright on this phone, or let it turn (Settings → Screen). */
function keepUpright(on: boolean): ReturnType<typeof applyUpright> {
  return applyUpright(detectPhone(), on, () => {
    mobile.removeEventListener('change', onMobileChange)
    mobile = window.matchMedia(phoneQuery())
    mobile.addEventListener('change', onMobileChange)
    onMobileChange()
  })
}
// Once this module has finished setting up: the change it may report repaints the bar and the cards.
queueMicrotask(() => { void keepUpright(readUpright()) })
/*
 * Presence, for phone notifications: whether tring is in front of someone on
 * this screen — visible, and touched in the last two minutes. The daemon only
 * notifies a phone when no screen is (notifier.ts), so the phone stays quiet
 * while you sit at the PC. Repeated every minute while true; a screen that
 * stops saying so lapses on the daemon's side.
 */
const ACTIVE_MS = 120_000
let lastTouch = Date.now()
let saidActive: boolean | null = null
const isActive = (): boolean => !document.hidden && Date.now() - lastTouch < ACTIVE_MS
function sayPresence(force = false): void {
  const now = isActive()
  if (!force && now === saidActive) return
  saidActive = now
  ws.send({ type: 'presence', active: now })
}
for (const ev of ['keydown', 'pointerdown', 'wheel', 'touchstart'] as const) {
  window.addEventListener(ev, () => { lastTouch = Date.now(); sayPresence() }, { capture: true, passive: true })
}
document.addEventListener('visibilitychange', () => sayPresence())
setInterval(() => sayPresence(isActive()), 60_000)

/* A tapped notification lands on the orchestrator: a fresh window by its URL,
   an open one by a message from the service worker. */
const params = new URLSearchParams(location.search)
const fromNotification = params.has('inbox')
if (fromNotification) {
  params.delete('inbox')
  history.replaceState(null, '', `${location.pathname}${params.size ? `?${params}` : ''}${location.hash}`)
}
navigator.serviceWorker?.addEventListener('message', (e: MessageEvent<{ type?: string }>) => {
  if (e.data?.type === 'open-inbox' && !inboxPanel.isOpen) openInbox()
})

/** Settings → Workflow → Super-Orchestrator, read from the daemon. */
async function refreshSuperSetting(): Promise<void> {
  try {
    setSuperSetting((await api<WorkflowSettings>('/api/workflow')).superOrchestrator === true)
  } catch { /* the `team` state says so too */ }
}
// The switch in Settings acts at once (workflow-settings.ts).
window.addEventListener('tring-workflow', (e) => setSuperSetting((e as CustomEvent<WorkflowSettings>).detail.superOrchestrator === true))
void refreshSuperSetting()

if (fromNotification || InboxPanel.wanted()) openInbox()
// A desktop that subscribed while 0.1.24 offered it there lets go now.
void dropDesktopSubscription()
ws.connect()
