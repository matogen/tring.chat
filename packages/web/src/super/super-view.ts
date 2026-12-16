import type { ScreenSnapshot } from '@tring/shared/protocol'
import type { TeamState, WorkspaceGit, WorkspaceSource, WorkspaceView } from '@tring/shared/team'
import * as ui from '../overlay.ts'
import { api } from '../ws-client.ts'
import { agentRows, exitActions, statusWords } from './agents-model.ts'
import { BoardView } from './board-view.ts'
import { agentDot, agentFor, button, chip, dot, el, saveNumber, savedNumber, sig, workspaceDot } from './dom.ts'
import {
  breadcrumb, HOME, resolveRoute, TAB_LABEL, WORKSPACE_TABS, type Route,
} from './nav-model.ts'
import { isFiltered, NO_FILTER, overviewGroups, type OverviewFilter, type WorkspaceCard } from './overview-model.ts'
import { removalText, uncommittedNote } from './removal-model.ts'
import { relTime } from './time.ts'
import type { Ctx, SuperHost } from './types.ts'
import { ActivityView, ContextView, TerminalsView, WorkspaceAgentView } from './workspace-views.ts'

const LEFT_KEY = 'tring.super.left'
const RIGHT_KEY = 'tring.super.right'
const LEFT = { min: 180, max: 480, def: 240 }
const RIGHT = { min: 260, max: 720, def: 380 }

const SOURCE_LABEL: Record<WorkspaceSource, string> = { derived: 'derived', ticket: 'ticket', team: 'team', manual: 'manual' }
const STATUS_WORDS: Record<WorkspaceView['status'], string> = {
  working: 'working', waiting: 'waiting on you', review: 'in review', ready: 'ready for next task', stalled: 'stalled', idle: 'idle', error: 'error', empty: 'no terminals',
}

/** What a workspace's status says in its header: a stall with its reason. */
export function statusLine(w: Pick<WorkspaceView, 'status' | 'stall'>): string {
  return w.status === 'stalled' && w.stall ? `stalled: ${w.stall}` : STATUS_WORDS[w.status]
}

/**
 * The Super-Orchestrator: a command centre over every project, its feature
 * workspaces and the agents in them (spec §7). main.ts mounts it over the
 * ring while the setting is on and the Orchestrator is open.
 *
 * Every region is rebuilt only when what it draws changes (a signature per
 * region, repaint.ts's rule), so a tap is never lost to a repaint and a
 * half-typed field keeps its words.
 */
export class SuperView {
  mounted = false
  private state: TeamState | null = null
  private route: Route = HOME
  private filter: OverviewFilter = { ...NO_FILTER }

  private readonly top = el('div', 'so-top')
  private readonly crumbs = el('nav', 'so-crumbs')
  private readonly agentBtn = button('Orchestrator agent', 'so-small', () => this.go({ ...HOME, agent: true }),
    'The orchestrator agent\'s own terminal: tell it what you want done')
  private readonly body = el('div', 'so-body')
  private readonly left = el('aside', 'so-left')
  private readonly tree = el('div', 'so-tree')
  private readonly main = el('section', 'so-main')
  private readonly right = el('aside', 'so-right')
  private readonly agentsBox = el('div', 'so-agents')
  private readonly approvals = el('div', 'so-approvals')
  private readonly leftHandle = el('div', 'so-handle')
  private readonly rightHandle = el('div', 'so-handle')

  private readonly overview = el('div', 'so-overview')
  private readonly frame = el('div', 'so-frame')
  private readonly wsHead = el('header', 'so-ws-head')
  private readonly tabs = el('nav', 'so-tabs')
  private readonly tabBody = el('div', 'so-tab-body')
  private readonly agentPane = el('div', 'so-term-pane so-agent-pane')
  private readonly agentNote = el('div', 'so-empty-state')
  private readonly board = new BoardView()
  private readonly terminals = new TerminalsView()
  private readonly activity = new ActivityView()
  private readonly context = new ContextView()
  private readonly wsAgent = new WorkspaceAgentView()

  private sigs = { crumbs: '', tree: '', agents: '', overview: '', head: '', tabs: '' }
  /** What the main area shows: 'overview', 'agent' or `ws:<id>:<tab>`. */
  private mode = ''
  private left_ = savedNumber(LEFT_KEY) ?? LEFT.def
  private right_ = savedNumber(RIGHT_KEY) ?? RIGHT.def
  private ticker: ReturnType<typeof setInterval> | null = null
  /** The focus terminal is in the agent pane. */
  private agentShown = false

  constructor(private readonly root: HTMLElement, private readonly host: SuperHost) {
    root.classList.add('so-root')
    this.top.append(this.crumbs, el('span', 'so-spacer'), this.agentBtn)
    this.left.append(this.filters(), this.tree)
    this.right.append(this.agentsBox, this.approvals)
    this.leftHandle.title = 'Drag to resize'
    this.rightHandle.title = 'Drag to resize'
    this.body.append(this.left, this.leftHandle, this.main, this.rightHandle, this.right)
    this.frame.append(this.wsHead, this.tabs, this.tabBody)
    this.agentPane.append(this.agentNote)
    root.append(this.top, this.body)
    this.bindHandle(this.leftHandle, 'left')
    this.bindHandle(this.rightHandle, 'right')
    this.applyWidths()
    this.board.el.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && e.target instanceof HTMLElement && e.target.classList.contains('so-card')) e.target.blur()
    })
  }

  /** Over the ring: the Approvals rail takes the Orchestrator's card panel. */
  mount(): void {
    if (this.mounted) return
    this.mounted = true
    this.root.hidden = false
    this.approvals.append(this.host.inboxEl)
    this.ticker = setInterval(() => this.render(), 30_000)
    this.mode = ''
    this.render()
  }

  /** Back to the ring exactly as it was; main.ts puts the card panel back. */
  unmount(): void {
    if (!this.mounted) return
    this.mounted = false
    this.root.hidden = true
    if (this.ticker) clearInterval(this.ticker)
    this.ticker = null
    this.leaveMode()
    this.mode = ''
  }

  setState(state: TeamState): void {
    this.state = state
    this.render()
  }

  /** The ring's state moved on (names, sessions, the agent): repaint what changed. */
  refresh(): void {
    this.render()
  }

  snapshot(id: string, shot: ScreenSnapshot): void {
    if (this.mounted) this.terminals.snapshot(id, shot)
  }

  /** A tab clicked in the bar while the command centre is up: that project's overview. */
  showProject(projectId: string): void {
    this.go({ ...HOME, projectId })
  }

  private go(r: Route): void {
    this.route = r
    this.render()
    this.main.scrollTop = 0
  }

  private ctx(): Ctx | null {
    if (!this.state) return null
    return {
      state: this.state, route: this.route, host: this.host, phone: this.host.phone(), now: Date.now(),
      go: (r) => this.go(r),
      showTile: (workspaceId, sessionId) => {
        if (this.host.phone()) { this.host.openTile(sessionId); return }
        this.terminals.select(workspaceId, sessionId)
        this.go({ ...HOME, workspaceId, tab: 'terminals' })
      },
      openTask: (workspaceId, taskId) => {
        this.go({ ...HOME, workspaceId, tab: 'board' })
        this.board.openTask(taskId)
      },
    }
  }

  private render(): void {
    if (!this.mounted) return
    const projects = this.host.projects()
    this.root.classList.toggle('phone', this.host.phone())
    if (!this.state) {
      this.leaveMode()
      this.mode = 'waiting'
      this.crumbs.replaceChildren(el('span', 'so-crumb current', 'Super-Orchestrator'))
      this.main.replaceChildren(el('div', 'so-empty-state', 'Waiting for the board from tring…'))
      return
    }
    this.route = resolveRoute(this.route, this.state, projects.map((p) => p.id))
    const ctx = this.ctx()!
    this.paintCrumbs(ctx)
    this.paintTree(ctx)
    this.paintAgents(ctx)
    this.paintMain(ctx)
  }

  private paintCrumbs(ctx: Ctx): void {
    const names = new Map(this.host.projects().map((p) => [p.id, p.name]))
    const crumbs = breadcrumb(ctx.route, ctx.state, (id) => names.get(id) ?? null)
    this.agentBtn.classList.toggle('active', ctx.route.agent)
    const s = sig(crumbs)
    if (s === this.sigs.crumbs) return
    this.sigs.crumbs = s
    const parts: HTMLElement[] = []
    crumbs.forEach((c, i) => {
      if (i > 0) parts.push(el('span', 'so-crumb-sep', '›'))
      const to = c.to
      parts.push(to ? button(c.label, 'so-crumb', () => this.go(to)) : el('span', 'so-crumb current', c.label))
    })
    this.crumbs.replaceChildren(...parts)
  }

  /** The left rail's search and filters: built once, so typing is never interrupted. */
  private filters(): HTMLElement {
    const box = el('div', 'so-filters')
    const q = el('input', 'so-input so-search')
    q.type = 'search'
    q.placeholder = 'Search workspaces, branches, tasks'
    q.setAttribute('aria-label', 'Search workspaces')
    q.oninput = () => { this.filter = { ...this.filter, query: q.value }; this.render() }
    const select = (label: string, options: Array<[string, string]>, on: (v: string) => void): HTMLSelectElement => {
      const s = el('select', 'so-input')
      s.setAttribute('aria-label', label)
      for (const [v, l] of options) { const o = el('option', undefined, l); o.value = v; s.append(o) }
      s.onchange = () => on(s.value)
      return s
    }
    const status = select('Status', [['all', 'Any status'], ['working', 'Working'], ['waiting', 'Waiting on you'], ['review', 'In review'], ['ready', 'Ready for next task'], ['stalled', 'Stalled'], ['idle', 'Idle'], ['error', 'Error'], ['empty', 'No terminals']],
      (v) => { this.filter = { ...this.filter, status: v as OverviewFilter['status'] }; this.render() })
    const source = select('Source', [['all', 'Any source'], ['derived', 'Derived'], ['ticket', 'Ticket'], ['team', 'Team'], ['manual', 'Manual']],
      (v) => { this.filter = { ...this.filter, source: v as OverviewFilter['source'] }; this.render() })
    const approvals = el('label', 'so-check')
    const cb = el('input')
    cb.type = 'checkbox'
    cb.onchange = () => { this.filter = { ...this.filter, approvals: cb.checked }; this.render() }
    approvals.append(cb, el('span', undefined, 'Has approvals'))
    const row = el('div', 'so-filter-row')
    row.append(status, source)
    const clear = button('Clear', 'so-small so-clear', () => {
      q.value = ''; status.value = 'all'; source.value = 'all'; cb.checked = false
      this.filter = { ...NO_FILTER }
      this.render()
    })
    box.append(q, row, approvals, clear, button('+ New workspace', 'so-small primary so-new', () => this.newWorkspace()))
    return box
  }

  private paintTree(ctx: Ctx): void {
    const order = this.host.projects().map((p) => p.id)
    const all = overviewGroups(ctx.state, this.filter, order)
    // Every tab, even one with no workspace yet, so the tree is the bar's.
    const known = new Set(all.map((g) => g.projectId))
    const empty = isFiltered(this.filter) ? [] : this.host.projects().filter((p) => !known.has(p.id)).map((p) => ({ projectId: p.id, name: p.name, workspaces: [] as WorkspaceCard[] }))
    const groups = [...all, ...empty]
    const s = sig(groups.map((g) => [g.projectId, g.name, g.workspaces.map((w) => [w.id, w.name, w.status, w.approvals, w.errors])]), ctx.route.projectId, ctx.route.workspaceId)
    if (s === this.sigs.tree) return
    this.sigs.tree = s
    this.tree.replaceChildren(...groups.map((g) => {
      const box = el('div', 'so-tree-group')
      const head = button(g.name, `so-tree-project${ctx.route.projectId === g.projectId && !ctx.route.workspaceId ? ' active' : ''}`,
        () => this.go({ ...HOME, projectId: g.projectId }))
      head.append(el('span', 'so-count', String(g.workspaces.length)))
      box.append(head)
      for (const w of g.workspaces) {
        const b = button('', `so-tree-ws${ctx.route.workspaceId === w.id ? ' active' : ''}`, () => this.go({ ...HOME, workspaceId: w.id, projectId: g.projectId }))
        b.append(dot(workspaceDot(w.status), STATUS_WORDS[w.status]), el('span', 'so-tree-name', w.name))
        if (w.approvals) b.append(chip(String(w.approvals), 'so-chip-wait'))
        if (w.errors) b.append(chip(String(w.errors), 'so-chip-err'))
        box.append(b)
      }
      return box
    }))
    if (groups.length === 0) this.tree.append(el('p', 'so-empty-note', isFiltered(this.filter) ? 'Nothing matches.' : 'No tabs yet.'))
  }

  private paintAgents(ctx: Ctx): void {
    // Inside a workspace, only its own agents; the global view keeps every one.
    const inWs = ctx.route.workspaceId ? ctx.state.workspaces.find((w) => w.id === ctx.route.workspaceId) ?? null : null
    const rows = agentRows(ctx.state, inWs)
    const s = sig(inWs?.id ?? null, rows, Math.floor(ctx.now / 30_000), ctx.phone)
    if (s === this.sigs.agents) return
    this.sigs.agents = s
    const head = el('div', 'so-section-head')
    head.append(el('span', 'so-section-title', inWs ? `Agents in ${inWs.name} (${rows.length})` : `Agents (${rows.length})`))
    const list = el('div', 'so-agent-list')
    for (const r of rows) {
      const row = el('button', 'so-agent-row')
      row.type = 'button'
      const a = agentFor(ctx.state, r.sessionId)!
      const line1 = el('div', 'so-agent-line')
      line1.append(dot(agentDot(a), statusWords(r)), el('b', 'so-agent-name', r.name), el('span', 'so-meta', r.project))
      if (r.role) line1.append(chip(r.role, 'so-role'))
      line1.append(el('span', 'so-spacer'), el('span', 'so-meta', relTime(r.lastActivityAt, ctx.now)))
      const line2 = el('div', 'so-agent-line so-meta')
      line2.append(
        el('span', undefined, r.workspace ?? 'no workspace'),
        ...(r.tasks.length ? [el('span', 'so-mono', r.tasks.join(' '))] : []),
        el('span', 'so-mono', r.model),
        el('span', `so-agent-status${r.waiting ? ' wait' : ''}`, statusWords(r)),
      )
      row.append(line1, line2)
      if (r.error) row.append(el('div', 'so-error so-agent-error', r.error))
      else if (r.note) row.append(el('div', 'so-meta so-agent-error', r.note))
      row.title = r.workspaceId ? 'Open its terminal in its workspace' : 'Open its tile'
      row.onclick = () => {
        if (r.workspaceId) ctx.showTile(r.workspaceId, r.sessionId)
        else this.host.openTile(r.sessionId)
      }
      list.append(row)
      // An error that needs you says what to do about it; once it is resolved or dismissed, it is only Activity.
      if (r.error) {
        const acts = el('div', 'so-agent-actions')
        for (const act of exitActions(r.status, a.claude)) {
          acts.append(act === 'resume'
            ? button('Resume', 'so-small', () => ctx.host.respawn(r.sessionId, true), 'Start Claude Code again in this conversation (claude --resume)')
            : button('Restart', 'so-small', () => ctx.host.respawn(r.sessionId, false), 'Start it again in place'))
        }
        acts.append(button('Dismiss', 'so-small', () => ctx.host.send({ op: 'dismissError', sessionId: r.sessionId }), 'Put this error away; it stays in Activity'))
        list.append(acts)
      }
    }
    if (rows.length === 0) list.append(el('p', 'so-empty-note', 'No agents running. Open a tile in any tab, or ask the orchestrator agent to start a workspace.'))
    this.agentsBox.replaceChildren(head, list)
  }

  private paintMain(ctx: Ctx): void {
    const r = ctx.route
    const w = r.workspaceId ? ctx.state.workspaces.find((x) => x.id === r.workspaceId) ?? null : null
    const mode = r.agent ? 'agent' : w ? `ws:${w.id}:${r.tab}` : 'overview'
    if (mode !== this.mode) {
      this.leaveMode()
      this.mode = mode
      if (mode === 'agent') this.main.replaceChildren(this.agentPane)
      else if (mode === 'overview') this.main.replaceChildren(this.overview)
      else {
        this.main.replaceChildren(this.frame)
        const body = r.tab === 'board' ? this.board.el : r.tab === 'terminals' ? this.terminals.el : r.tab === 'activity' ? this.activity.el
          : r.tab === 'orchestrator' ? this.wsAgent.el : this.context.el
        this.tabBody.replaceChildren(body)
        if (r.tab === 'board') this.board.restore()
        if (r.tab === 'context') this.context.show()
      }
      this.sigs.overview = ''
      this.sigs.head = ''
      this.sigs.tabs = ''
    }
    this.root.classList.toggle('on-overview', mode === 'overview')
    if (mode === 'agent') return this.paintAgentPane()
    if (mode === 'overview') return this.paintOverview(ctx)
    if (!w) return
    this.paintHead(ctx, w)
    this.paintTabs(ctx, w)
    if (r.tab === 'board') this.board.update(ctx, w)
    else if (r.tab === 'terminals') this.terminals.update(ctx, w)
    else if (r.tab === 'activity') this.activity.update(ctx, w)
    else if (r.tab === 'orchestrator') this.wsAgent.update(ctx, w)
    else this.context.update(ctx, w)
  }

  /** Whatever the main area showed lets go: the terminal back to the ring, git polling off, the board's scroll kept. */
  private leaveMode(): void {
    if (this.mode.endsWith(':board')) this.board.remember()
    if (this.mode.endsWith(':context')) this.context.hide()
    this.terminals.leave(this.host)
    this.wsAgent.leave(this.host)
    if (this.agentShown) {
      this.agentShown = false
      this.host.releaseTerminal()
    }
  }

  private paintAgentPane(): void {
    const on = this.host.agentRunning()
    this.agentNote.hidden = on
    this.agentNote.textContent = 'The orchestrator agent is off. Switch it on with Agent at the top of Approvals, then talk to it here.'
    if (on && !this.agentShown) {
      this.agentShown = true
      this.host.showTerminal(this.agentPane, 'agent')
    } else if (!on && this.agentShown) {
      this.agentShown = false
      this.host.releaseTerminal()
    }
  }

  private paintOverview(ctx: Ctx): void {
    const order = this.host.projects().map((p) => p.id)
    const groups = overviewGroups(ctx.state, this.filter, order, ctx.route.projectId)
    const s = sig(groups, ctx.route.projectId, this.filter, ctx.state.workspaces.length)
    if (s === this.sigs.overview) return
    this.sigs.overview = s
    const head = el('div', 'so-overview-head')
    const pname = ctx.route.projectId ? this.host.projects().find((p) => p.id === ctx.route.projectId)?.name ?? null : null
    head.append(el('h2', 'so-h2', pname ? `${pname}: workspaces` : 'Workspaces'), el('span', 'so-spacer'),
      button('+ New workspace', 'so-small primary', () => this.newWorkspace()))
    const parts: HTMLElement[] = [head]
    if (ctx.state.workspaces.length === 0) {
      parts.push(el('div', 'so-empty-state',
        'No workspaces yet. They appear by themselves when tiles in a tab work on a repo branch, when a multi-PR ticket starts, ' +
        'or when the orchestrator agent starts one for a ticket (start_workspace). You can also create one with New workspace.'))
    } else if (groups.length === 0) {
      const e = el('div', 'so-empty-state', ctx.route.projectId && !isFiltered(this.filter)
        ? 'This tab has no workspaces yet. Open tiles in it, or create one with New workspace.'
        : 'No workspace matches the search or filters.')
      parts.push(e)
    }
    for (const g of groups) {
      const sec = el('section', 'so-group')
      const gh = el('div', 'so-group-head')
      gh.append(el('span', 'so-group-name', g.name), el('span', 'so-count', String(g.workspaces.length)))
      const grid = el('div', 'so-cards')
      for (const w of g.workspaces) grid.append(this.wsCard(w, g.projectId))
      sec.append(gh, grid)
      parts.push(sec)
    }
    this.overview.replaceChildren(...parts)
  }

  private wsCard(w: WorkspaceCard, projectId: string | null): HTMLElement {
    const card = el('button', `so-ws-card ${workspaceDot(w.status)}`)
    card.type = 'button'
    const top = el('div', 'so-ws-top')
    top.append(dot(workspaceDot(w.status), STATUS_WORDS[w.status]), el('b', 'so-ws-name', w.name), chip(SOURCE_LABEL[w.source], `so-src src-${w.source}`))
    if (w.phase !== 'active') top.append(chip(w.phase.replace('-', ' '), w.phase === 'awaiting-approval' ? 'so-chip-wait' : ''))
    card.append(top)
    for (const p of w.places) card.append(el('div', 'so-mono so-place', p))
    if (w.places.length === 0) card.append(el('div', 'so-meta', w.closed ? 'tab closed' : 'no repository'))
    const stats = el('div', 'so-ws-stats')
    const word = el('span', `so-status-word ${workspaceDot(w.status)}`, STATUS_WORDS[w.status])
    if (w.stall) word.title = statusLine(w)
    stats.append(el('span', undefined, `${w.terminals} terminal${w.terminals === 1 ? '' : 's'}`), el('span', undefined, `${w.activeAgents} active`), word)
    if (w.approvals) stats.append(chip(`${w.approvals} approval${w.approvals === 1 ? '' : 's'}`, 'so-chip-wait'))
    if (w.errors) stats.append(chip(`${w.errors} error${w.errors === 1 ? '' : 's'}`, 'so-chip-err'))
    card.append(stats, progress(w.done, w.total))
    card.onclick = () => this.go({ ...HOME, workspaceId: w.id, projectId })
    return card
  }

  /**
   * Delete…: what goes is listed first (Team.removal), busy agents need a
   * tick, and uncommitted work in its worktrees is warned of once git is read.
   */
  private confirmDelete(ctx: Ctx, w: WorkspaceView): void {
    const t = removalText(w)
    const dialog = ui.openDangerConfirm({
      title: `Delete ${w.name}?`, lines: t.lines, items: t.tiles, confirm: t.confirm, yes: 'Delete',
      pending: w.repos.length ? 'Checking its worktrees for uncommitted changes…' : '',
    }, () => {
      // Not navigated from here: refused (an agent went busy since), it stays in view with the reason;
      // deleted, its route falls back by itself once the board no longer has it (resolveRoute).
      ctx.host.send({ op: 'deleteWorkspace', workspaceId: w.id, ...(t.busy ? { busyOk: true } : {}) })
    })
    if (!w.repos.length) return
    api<WorkspaceGit>(`/api/team/workspaces/${encodeURIComponent(w.id)}/git`).then((git) => {
      const warn = uncommittedNote(git)
      dialog.note(warn ?? 'No uncommitted changes in its worktrees.', !!warn)
    }, () => dialog.note('Could not read its worktrees: check them for uncommitted changes yourself.', true))
  }

  private paintHead(ctx: Ctx, w: WorkspaceView): void {
    const total = Object.values(w.counts).reduce((a, b) => a + b, 0)
    const agents = w.sessionIds.map((id) => agentFor(ctx.state, id) ?? null)
    const s = sig(w.name, w.source, w.phase, w.status, w.stall ?? null, w.managed !== false, w.counts, w.approvals, w.errors, w.projectId, w.repos, agents.map((a) => a && [a.sessionId, a.name, a.slot, a.role, agentDot(a)]), w.sessionIds, ctx.phone)
    if (s === this.sigs.head) return
    this.sigs.head = s
    const title = el('div', 'so-ws-title')
    title.append(dot(workspaceDot(w.status), STATUS_WORDS[w.status]), el('h2', 'so-h2', w.name), chip(SOURCE_LABEL[w.source], `so-src src-${w.source}`))
    if (w.phase !== 'active') title.append(chip(w.phase.replace('-', ' '), w.phase === 'awaiting-approval' ? 'so-chip-wait' : ''))
    if (w.projectId === null) title.append(chip('tab closed', 'so-chip-err'))
    // Off: nothing in this workspace wakes tring's team lead; the user assigns its work.
    const manages = el('label', 'so-check')
    manages.title = 'On: the team lead hands review on and assigns the next task as the team works. Off: it is never woken for this workspace.'
    const managed = el('input')
    managed.type = 'checkbox'
    managed.checked = w.managed !== false
    managed.onchange = () => ctx.host.send({ op: 'updateWorkspace', workspaceId: w.id, managed: managed.checked })
    manages.append(managed, el('span', undefined, 'Orchestrator manages this team'))
    title.append(el('span', 'so-spacer'), manages,
      button('Rename…', 'so-small', () => ui.openTextPrompt({ title: 'Rename workspace', label: 'Name', value: w.name },
        (name) => ctx.host.send({ op: 'updateWorkspace', workspaceId: w.id, name }))),
      button('Delete…', 'so-small danger', () => this.confirmDelete(ctx, w)))
    const stats = el('div', 'so-ws-stats')
    for (const r of w.repos) stats.append(el('span', 'so-mono so-place', r.branch ? `${r.repo} · ${r.branch}` : r.repo))
    stats.append(el('span', undefined, `${w.counts.done}/${total} done`))
    if (w.approvals) stats.append(chip(`${w.approvals} approval${w.approvals === 1 ? '' : 's'}`, 'so-chip-wait'))
    if (w.errors) stats.append(chip(`${w.errors} error${w.errors === 1 ? '' : 's'}`, 'so-chip-err'))
    stats.append(el('span', `so-status-word ${workspaceDot(w.status)}`, statusLine(w)))
    const strip = el('div', 'so-agent-strip')
    w.sessionIds.forEach((id, i) => {
      const a = agents[i]
      const sess = ctx.host.session(id)
      const name = a?.member ?? a?.name ?? sess?.name ?? sess?.title ?? `slot ${a?.slot ?? sess?.slot ?? '?'}`
      const role = a?.role ?? (sess ? w.roles[`${sess.projectId}:${sess.slot}`] : undefined) ?? null
      const b = button('', 'so-agent-chip', () => ctx.showTile(w.id, id), 'Open its terminal')
      b.append(dot(a ? agentDot(a) : 'st-idle'), el('span', undefined, role ? `${name} · ${role}` : name))
      strip.append(b)
    })
    if (w.sessionIds.length === 0) strip.append(el('span', 'so-meta', 'no terminals'))
    const parts: HTMLElement[] = [title, stats, progress(w.counts.done, total), strip]
    if (w.phase === 'awaiting-approval') {
      const banner = el('div', 'so-banner')
      banner.append(el('span', undefined, 'The orchestrator proposed a task plan for this workspace. Review the Backlog, then approve it to let agents start.'),
        button('Approve plan', 'so-small primary', () => ctx.host.send({ op: 'approvePlan', workspaceId: w.id })))
      parts.push(banner)
    }
    this.wsHead.replaceChildren(...parts)
  }

  private paintTabs(ctx: Ctx, w: WorkspaceView): void {
    const s = sig(w.id, ctx.route.tab, w.sessionIds.length)
    if (s === this.sigs.tabs) return
    this.sigs.tabs = s
    this.tabs.replaceChildren(...WORKSPACE_TABS.map((t) => {
      const label = t === 'terminals' ? `${TAB_LABEL[t]} ${w.sessionIds.length}` : TAB_LABEL[t]
      const b = button(label, `so-tab${ctx.route.tab === t ? ' active' : ''}`, () => this.go({ ...ctx.route, tab: t }))
      b.setAttribute('aria-pressed', String(ctx.route.tab === t))
      return b
    }))
  }

  /** New workspace: in the tab on screen, else the one picked. */
  private newWorkspace(): void {
    const projects = this.host.projects()
    const create = (projectId: string | null): void => {
      ui.openTextPrompt({ title: 'New workspace', hint: 'A feature or ticket: its own board, terminals and memory.', label: 'Name', ok: 'Create' },
        (name) => this.host.send({ op: 'createWorkspace', name, projectId }))
    }
    const here = this.route.projectId ?? (this.route.workspaceId ? this.state?.workspaces.find((w) => w.id === this.route.workspaceId)?.projectId ?? null : null)
    if (here || projects.length === 1) return create(here ?? projects[0]!.id)
    ui.openMenu('New workspace in…', 'The tab its terminals open in.', [
      ...projects.map((p) => ({ label: p.name, tag: p.root, onPick: () => create(p.id) })),
      { label: 'No tab', tag: 'tasks only', onPick: () => create(null) },
    ])
  }

  private applyWidths(): void {
    this.root.style.setProperty('--so-left', `${this.left_}px`)
    this.root.style.setProperty('--so-right', `${this.right_}px`)
  }

  /** The rails' handles, as split.ts / the inbox's: pointer capture, a minimum each, saved per browser. */
  private bindHandle(handle: HTMLElement, side: 'left' | 'right'): void {
    let from = 0
    let start = 0
    handle.addEventListener('pointerdown', (e) => {
      e.preventDefault()
      from = e.clientX
      // From the width on screen: the CSS caps a rail to its share of the window (super.css .so-body).
      start = Math.round((side === 'left' ? this.left : this.right).getBoundingClientRect().width)
      handle.setPointerCapture(e.pointerId)
      handle.classList.add('dragging')
    })
    handle.addEventListener('pointermove', (e) => {
      if (!handle.hasPointerCapture(e.pointerId)) return
      const lim = side === 'left' ? LEFT : RIGHT
      const delta = side === 'left' ? e.clientX - from : from - e.clientX
      const room = this.body.clientWidth - (side === 'left' ? this.right_ : this.left_) - 320
      const v = Math.round(Math.max(lim.min, Math.min(start + delta, lim.max, Math.max(lim.min, room))))
      if (side === 'left') this.left_ = v
      else this.right_ = v
      this.applyWidths()
    })
    const end = (e: PointerEvent): void => {
      if (!handle.hasPointerCapture(e.pointerId)) return
      handle.releasePointerCapture(e.pointerId)
      handle.classList.remove('dragging')
      saveNumber(side === 'left' ? LEFT_KEY : RIGHT_KEY, side === 'left' ? this.left_ : this.right_)
    }
    handle.addEventListener('pointerup', end)
    handle.addEventListener('pointercancel', end)
  }
}

function progress(done: number, total: number): HTMLElement {
  const box = el('div', 'so-progress')
  box.title = `${done} of ${total} tasks done`
  const bar = el('span', 'so-bar')
  const fill = el('i')
  fill.style.width = total ? `${Math.round((done / total) * 100)}%` : '0%'
  bar.append(fill)
  box.append(bar, el('span', 'so-mono so-progress-text', total ? `${done}/${total}` : 'no tasks'))
  return box
}
