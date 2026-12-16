import type { ScreenSnapshot } from '@tring/shared/protocol'
import { NOTE_KINDS, TEAM_ROLES, type NoteKind, type WorkspaceGit, type WorkspaceView } from '@tring/shared/team'
import { renderMarkdown, safeHref } from '../markdown.ts'
import * as ui from '../overlay.ts'
import { Thumbnail } from '../thumbnail.ts'
import { api } from '../ws-client.ts'
import { exitActions, statusWords } from './agents-model.ts'
import { seats } from './roster-model.ts'
import { decisionEl } from './board-view.ts'
import { actorLabel, agentDot, agentFor, button, chip, dot, el, sig, tileName, typingIn } from './dom.ts'
import { ACTIVITY_FILTERS, ACTIVITY_ICON, notesByKind, workspaceActivity, type ActivityFilter } from './nav-model.ts'
import { relTime, stamp } from './time.ts'
import type { Ctx, SuperHost } from './types.ts'
import { agentPane } from './workspace-agent-model.ts'

/** How often the Context view reads git while it is on screen. */
const GIT_EVERY_MS = 15_000
/** Uncommitted files listed before "+N more". */
const UNCOMMITTED_SHOWN = 20
/** Repos whose whole uncommitted list was asked for. */
const expandedRepos = new Set<string>()

/**
 * The workspace's own orchestrator conversation (the daemon's
 * workspace-agents.ts), in the real focus terminal re-parented into `pane`,
 * as the Super-Orchestrator's agent is. Opening the tab the first time starts
 * it; after a restart of tring it resumes the same conversation.
 */
export class WorkspaceAgentView {
  readonly el = el('div', 'so-wsagent')
  private readonly bar = el('div', 'so-wsagent-bar')
  readonly pane = el('div', 'so-term-pane so-agent-pane')
  private readonly note = el('div', 'so-empty-state')
  /** The workspace whose conversation is in the pane, or null while the terminal is the ring's. */
  private shown: string | null = null
  /** Workspaces asked for once this visit, so a slow start is not asked for again on every repaint. */
  private readonly asked = new Set<string>()
  private barSig = ''

  constructor() {
    this.pane.append(this.note)
    this.el.append(this.bar, this.pane)
  }

  update(ctx: Ctx, w: WorkspaceView): void {
    const info = ctx.host.workspaceAgent(w.id)
    const p = agentPane(info, { phone: ctx.phone, asked: this.asked.has(w.id) })
    if (p.open) {
      this.asked.add(w.id)
      ctx.host.openWorkspaceAgent(w.id)
    }
    const s = sig(w.id, w.managed !== false, p.restart, !!info?.id)
    if (s !== this.barSig) {
      this.barSig = s
      const words = el('span', 'so-meta', w.managed !== false
        ? 'Scoped to this workspace. The team lead assigns the backlog; ask here to add or change tasks, comment, @mention or reassign.'
        : 'Scoped to this workspace. The team lead is off for it: ask here to assign the work.')
      const acts: HTMLElement[] = []
      if (info?.enabled && !ctx.phone) {
        acts.push(button(p.restart ? 'Resume' : 'Restart', 'so-small', () => ctx.host.openWorkspaceAgent(w.id, 'resume'), 'Start its Claude Code again in the same conversation'),
          button('New conversation', 'so-small', () => ctx.host.openWorkspaceAgent(w.id, 'fresh'), 'Start over with a fresh conversation'))
      }
      this.bar.replaceChildren(words, el('span', 'so-spacer'), ...acts)
    }
    this.note.hidden = p.show
    this.note.textContent = p.note
    const want = p.show ? w.id : null
    if (want === this.shown) return
    if (this.shown) ctx.host.releaseTerminal()
    this.shown = want
    if (want) ctx.host.showTerminal(this.pane, `workspace:${want}`)
  }

  /** The focus terminal goes back to the ring; the next visit may ask for a start again. */
  leave(host: SuperHost): void {
    this.asked.clear()
    if (this.shown === null) return
    this.shown = null
    host.releaseTerminal()
  }
}

/**
 * A workspace's tiles as thumbnails; the one picked is shown in the real
 * focus terminal, re-parented into `pane` (main.ts hostTerminal). On a phone
 * a tap opens the tile in the normal phone focus instead.
 */
export class TerminalsView {
  readonly el = el('div', 'so-terms')
  private readonly list = el('div', 'so-term-list')
  readonly pane = el('div', 'so-term-pane')
  private readonly empty = el('div', 'so-empty-state')
  private listSig = ''
  private readonly selected = new Map<string, string>()
  /** The tile the focus terminal shows here, or null while it is the ring's. */
  private shown: string | null = null
  private readonly thumbs = new Map<string, Thumbnail>()

  constructor() {
    this.el.append(this.list, this.pane)
    this.pane.append(this.empty)
  }

  select(workspaceId: string, sessionId: string): void {
    this.selected.set(workspaceId, sessionId)
    this.listSig = ''
  }

  update(ctx: Ctx, w: WorkspaceView): void {
    const live = w.sessionIds.filter((id) => ctx.host.session(id))
    let pick = this.selected.get(w.id) ?? null
    if (!pick || !live.includes(pick)) pick = live[0] ?? null
    if (pick) this.selected.set(w.id, pick)
    const s = sig(w.id, ctx.phone, pick, live.map((id) => {
      const s = ctx.host.session(id)!
      const a = agentFor(ctx.state, id)
      return [id, s.name, s.slot, s.projectId, w.roles[`${s.projectId}:${s.slot}`] ?? null, a ? agentDot(a) : s.status, a?.model ?? null,
        exitActions(s.status, !!a?.claude).join()]
    }))
    if (s !== this.listSig) {
      this.listSig = s
      this.paintList(ctx, w, live, pick)
    }
    this.el.classList.toggle('phone', ctx.phone)
    this.empty.hidden = !!pick && !ctx.phone
    this.empty.textContent = live.length === 0
      ? 'No terminals in this workspace yet. Attach a tile, or assign a task and the orchestrator opens one for it.'
      : ctx.phone ? 'Tap a terminal to open it.' : ''
    if (ctx.phone || !pick) {
      this.leave(ctx.host)
      return
    }
    if (pick !== this.shown) {
      this.shown = pick
      ctx.host.showTerminal(this.pane, pick)
    }
  }

  /** The focus terminal goes back to the ring. */
  leave(host: SuperHost): void {
    if (this.shown === null) return
    this.shown = null
    host.releaseTerminal()
  }

  snapshot(id: string, shot: ScreenSnapshot): void {
    this.thumbs.get(id)?.paint(shot)
  }

  private paintList(ctx: Ctx, w: WorkspaceView, live: string[], pick: string | null): void {
    this.thumbs.clear()
    const head = el('div', 'so-term-head')
    head.append(el('span', 'so-section-title', `Terminals (${live.length})`), button('Attach a tile…', 'so-small', () => attachMenu(ctx, w)))
    const items = live.map((id) => {
      const s = ctx.host.session(id)!
      const a = agentFor(ctx.state, id)
      const role = w.roles[`${s.projectId}:${s.slot}`] ?? a?.role ?? null
      const item = el('div', `so-term${id === pick && !ctx.phone ? ' selected' : ''}`)
      item.tabIndex = 0
      const canvas = el('canvas', 'so-thumb')
      const thumb = new Thumbnail(canvas)
      this.thumbs.set(id, thumb)
      const shot = ctx.host.lastShot(id)
      if (shot) requestAnimationFrame(() => thumb.paint(shot))
      const label = el('div', 'so-term-label')
      label.append(dot(a ? agentDot(a) : `st-${s.status}`, a ? statusWords(a) : s.status),
        el('span', 'so-term-name', tileName(s)))
      if (role) label.append(chip(role, 'so-role'))
      const meta = el('div', 'so-meta', `slot ${s.slot}${a?.model ? ` · ${a.model}` : ''}${a?.branch ? ` · ${a.branch}` : ''}`)
      const tools = el('div', 'so-term-tools')
      // Exited, it can still be opened and read; these start it again in the same slot.
      for (const act of exitActions(s.status, !!a?.claude)) {
        tools.append(act === 'resume'
          ? button('Resume', 'so-small', () => ctx.host.respawn(id, true), 'Start Claude Code again in this conversation (claude --resume)')
          : button('Restart', 'so-small', () => ctx.host.respawn(id, false), s.command ? `Run ${s.command} again` : 'Start its shell again'))
      }
      tools.append(
        button('Role…', 'so-small', () => roleMenu(ctx, w, id, role)),
        button('Detach', 'so-small', () => ctx.host.send({ op: 'detachTile', workspaceId: w.id, sessionId: id }), 'Take this tile out of the workspace'),
      )
      item.append(canvas, label, meta, tools)
      const open = (): void => {
        if (ctx.phone) { ctx.host.openTile(id); return }
        this.select(w.id, id)
        this.update(ctx, w)
      }
      item.onclick = open
      item.onkeydown = (e) => { if (e.key === 'Enter' && e.target === item) { e.preventDefault(); open() } }
      return item
    })
    this.list.replaceChildren(head, ...items)
  }
}

function attachMenu(ctx: Ctx, w: WorkspaceView): void {
  const inWs = new Set(w.sessionIds)
  const tiles = ctx.host.projects().flatMap((p) => p.sessions.map((s) => ({ s, p }))).filter(({ s }) => !inWs.has(s.id))
  ui.openMenu(`Attach a tile to ${w.name}`, 'Its agent then sees this workspace\'s board.', tiles.map(({ s, p }) => ({
    label: s.name ?? s.title ?? `slot ${s.slot}`, tag: `${p.name} · slot ${s.slot}`,
    onPick: () => ctx.host.send({ op: 'attachTile', workspaceId: w.id, sessionId: s.id }),
  })))
}

function roleMenu(ctx: Ctx, w: WorkspaceView, sessionId: string, now: string | null): void {
  const set = (role: string | null): void => ctx.host.send({ op: 'setRole', workspaceId: w.id, sessionId, role })
  ui.openMenu('Role in this workspace', 'Tasks for a role and @role mentions reach this tile.', [
    ...TEAM_ROLES.map((r) => ({ label: r, disabled: r === now, onPick: () => set(r) })),
    { label: 'Other…', onPick: () => ui.openTextPrompt({ title: 'Role', label: 'A short label', value: now ?? '' }, (r) => set(r)) },
    { label: 'No role', disabled: now === null, onPick: () => set(null) },
  ])
}

/** The workspace's events, newest first, filtered by kind. */
export class ActivityView {
  readonly el = el('div', 'so-activity')
  private readonly filters = el('div', 'so-filter-chips')
  private readonly list = el('ol', 'so-feed')
  private filter: ActivityFilter = 'all'
  private listSig = ''

  constructor() {
    this.el.append(this.filters, this.list)
  }

  update(ctx: Ctx, w: WorkspaceView): void {
    const events = workspaceActivity(ctx.state.activity, w.id, this.filter)
    const s = sig(w.id, this.filter, events.map((e) => e.id), Math.floor(ctx.now / 30_000))
    if (s === this.listSig) return
    this.listSig = s
    this.filters.replaceChildren(...ACTIVITY_FILTERS.map((f) => {
      const b = button(f.label, `so-filter${f.id === this.filter ? ' active' : ''}`, () => {
        this.filter = f.id
        this.update(ctx, w)
      })
      b.setAttribute('aria-pressed', String(f.id === this.filter))
      return b
    }))
    const keys = new Map(ctx.state.tasks.map((t) => [t.id, t.key]))
    this.list.replaceChildren(...events.map((e) => {
      const li = el('li', `so-event kind-${e.kind}`)
      const when = el('span', 'so-meta so-event-time', relTime(e.at, ctx.now))
      when.title = stamp(e.at)
      li.append(el('span', 'so-event-icon', ACTIVITY_ICON[e.kind] ?? '•'), el('span', 'so-event-actor', actorLabel(e.actor)), el('span', 'so-event-text', e.text))
      const key = e.taskId ? keys.get(e.taskId) : undefined
      if (key && e.taskId) {
        const taskId = e.taskId
        li.append(button(key, 'so-key-btn', () => ctx.openTask(w.id, taskId), 'Open the task'))
      }
      li.append(when)
      return li
    }))
    if (events.length === 0) this.list.append(el('li', 'so-empty-note', this.filter === 'all' ? 'Nothing has happened in this workspace yet.' : 'No events of this kind yet.'))
  }
}

type GitResult = { at: number; data: WorkspaceGit | null; error: string | null }

/** Memory notes by kind, the brief, open decisions and the Git panel (read every 15 s while on screen). */
export class ContextView {
  readonly el = el('div', 'so-context')
  private readonly brief = el('section', 'so-ctx-section')
  private readonly team = el('section', 'so-ctx-section so-team')
  private readonly decisions = el('section', 'so-ctx-section')
  private readonly notes = el('section', 'so-ctx-section')
  private readonly noteForm = el('div', 'so-note-form')
  private readonly notesList = el('div', 'so-notes')
  private readonly git = el('section', 'so-ctx-section so-git')
  private readonly kind = el('select', 'so-input')
  private readonly text = el('textarea', 'so-input')
  private sigs = { brief: '', team: '', notes: '', git: '', decisions: '' }
  private readonly results = new Map<string, GitResult>()
  private timer: ReturnType<typeof setInterval> | null = null
  private workspaceId: string | null = null
  private loading: string | null = null
  private ctx: Ctx | null = null
  private w: WorkspaceView | null = null

  constructor() {
    for (const k of NOTE_KINDS) { const o = el('option', undefined, k); o.value = k; this.kind.append(o) }
    this.kind.setAttribute('aria-label', 'Note kind')
    this.text.rows = 2
    this.text.placeholder = 'A requirement, plan, decision, discovery or handover the team should not have to find out again'
    this.text.onkeydown = (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); this.addNote() } }
    this.noteForm.append(this.kind, this.text, button('Add note', 'so-small primary', () => this.addNote()))
    this.notes.append(el('div', 'so-section-title', 'Memory'), this.noteForm, this.notesList)
    this.el.append(this.brief, this.team, this.decisions, this.notes, this.git)
  }

  /** The workspace's named team (T9): who is on it, and the means to change it. */
  private paintTeam(ctx: Ctx, w: WorkspaceView): void {
    const team = seats(ctx.state, w)
    const s = sig(w.id, team.map((x) => [x.member.id, x.member.name, x.member.role, x.state, x.tasks]))
    if (s === this.sigs.team) return
    this.sigs.team = s
    const roleMenu = (title: string, pick: (role: string) => void): void => ui.openMenu(title, 'Its role decides its brief and who @role reaches.', [
      ...TEAM_ROLES.map((r) => ({ label: r, onPick: () => pick(r) })),
      { label: 'Another role…', onPick: () => ui.openTextPrompt({ title, label: 'Role' }, (r) => pick(r)) },
    ])
    const head = el('div', 'so-section-head')
    head.append(el('span', 'so-section-title', `Team (${team.length})`),
      button('Add member…', 'so-small', () => roleMenu(`Add a member to ${w.name}`, (role) => ctx.host.send({ op: 'addMember', workspaceId: w.id, role }))))
    const list = el('div', 'so-team-list')
    for (const x of team) {
      const row = el('div', 'so-team-row')
      row.append(el('b', undefined, x.member.name), el('span', 'so-meta', ` · ${x.member.role} · ${x.state}${x.tasks.length ? ` · ${x.tasks.join(', ')}` : ''}`), el('span', 'so-spacer'),
        button('Rename…', 'so-small', () => ui.openTextPrompt({ title: `Rename ${x.member.name}`, label: 'Name', value: x.member.name },
          (name) => ctx.host.send({ op: 'updateMember', workspaceId: w.id, memberId: x.member.id, name }))),
        button('Role…', 'so-small', () => roleMenu(`${x.member.name}'s role`, (role) => ctx.host.send({ op: 'updateMember', workspaceId: w.id, memberId: x.member.id, role }))),
        button('Remove', 'so-small danger', () => ui.openConfirm(`Remove ${x.member.name} from the team?`,
          x.agent ? 'Its tile keeps running; it is only no longer a member.' : 'No agent runs for it.',
          () => ctx.host.send({ op: 'removeMember', workspaceId: w.id, memberId: x.member.id }), 'Remove')))
      list.append(row)
    }
    if (!team.length) list.append(el('p', 'so-empty-note', 'No named members. Add one; it runs nothing until it is given a task.'))
    this.team.replaceChildren(head, list)
  }

  private addNote(): void {
    const text = this.text.value.trim()
    if (!text || !this.ctx || !this.w) return
    this.ctx.host.send({ op: 'addNote', workspaceId: this.w.id, kind: this.kind.value as NoteKind, text })
    this.text.value = ''
  }

  /** On screen: read git now and every 15 s. */
  show(): void {
    if (this.timer) return
    this.timer = setInterval(() => { void this.fetchGit(true) }, GIT_EVERY_MS)
    void this.fetchGit(false)
  }

  hide(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  update(ctx: Ctx, w: WorkspaceView): void {
    this.ctx = ctx
    this.w = w
    if (w.id !== this.workspaceId) {
      this.workspaceId = w.id
      this.sigs = { brief: '', team: '', notes: '', git: '', decisions: '' }
      if (this.timer) void this.fetchGit(false)
    }
    this.paintTeam(ctx, w)
    const bs = sig(w.brief, w.ticketKey, w.repos)
    if (bs !== this.sigs.brief) {
      this.sigs.brief = bs
      const head = el('div', 'so-section-head')
      head.append(el('span', 'so-section-title', w.ticketKey ? `Brief · ${w.ticketKey}` : 'Brief'),
        button('Edit brief…', 'so-small', () => ui.openTextPrompt({
          title: `Brief for ${w.name}`, label: 'What this workspace is for (markdown)', value: w.brief, multiline: true, allowEmpty: true,
        }, (brief) => ctx.host.send({ op: 'updateWorkspace', workspaceId: w.id, brief }))))
      this.brief.replaceChildren(head, w.brief ? renderMarkdown(w.brief, 'md so-brief') : el('p', 'so-empty-note', 'No brief yet. Write what the workspace is for, and agents read it with team_context.'))
    }
    const open = ctx.state.decisions.filter((d) => d.workspaceId === w.id).sort((a, b) => Number(b.status === 'open') - Number(a.status === 'open') || b.createdAt - a.createdAt).slice(0, 20)
    const ds = sig(open, Math.floor(ctx.now / 30_000))
    if (ds !== this.sigs.decisions && !typingIn(this.decisions)) {
      this.sigs.decisions = ds
      this.decisions.hidden = open.length === 0
      this.decisions.replaceChildren(el('div', 'so-section-title', 'Decisions'), ...open.map((d) => decisionEl(ctx, d)))
    }
    const notes = ctx.state.notes[w.id] ?? []
    const ns = sig(notes, Math.floor(ctx.now / 30_000))
    if (ns !== this.sigs.notes) {
      this.sigs.notes = ns
      const groups = notesByKind(notes)
      this.notesList.replaceChildren(...(groups.length ? groups.map((g) => {
        const box = el('div', 'so-note-group')
        box.append(el('div', 'so-note-kind', g.kind))
        for (const n of g.notes) {
          const item = el('div', 'so-note')
          const when = el('span', 'so-meta', `${actorLabel(n.by)} · ${relTime(n.at, ctx.now)}`)
          when.title = stamp(n.at)
          item.append(renderMarkdown(n.text, 'md so-note-text'), when)
          box.append(item)
        }
        return box
      }) : [el('p', 'so-empty-note', 'No notes yet. Agents add discoveries and handovers here; so can you.')]))
    }
    this.paintGit(w)
  }

  private paintGit(w: WorkspaceView): void {
    const r = this.results.get(w.id) ?? null
    const s = sig(w.id, r, this.loading === w.id)
    if (s === this.sigs.git) return
    this.sigs.git = s
    const head = el('div', 'so-section-head')
    head.append(el('span', 'so-section-title', 'Git'), el('span', 'so-meta', r ? `read ${relTime(r.at, Date.now())}` : ''),
      button('Refresh', 'so-small', () => { void this.fetchGit(false) }))
    const body: HTMLElement[] = []
    if (!r) body.push(el('p', 'so-empty-note', this.loading === w.id ? 'Reading git…' : 'Not read yet.'))
    else if (r.error) body.push(el('p', 'so-error', r.error))
    else if (r.data && r.data.repos.length === 0) body.push(el('p', 'so-empty-note', 'No repositories in this workspace yet.'))
    else if (r.data) for (const repo of r.data.repos) body.push(repoEl(repo))
    this.git.replaceChildren(head, ...body)
  }

  private async fetchGit(quiet: boolean): Promise<void> {
    const id = this.workspaceId
    if (!id || this.loading === id) return
    if (!quiet) this.loading = id
    if (this.w) this.paintGit(this.w)
    let result: GitResult
    try {
      const data = await api<WorkspaceGit>(`/api/team/workspaces/${encodeURIComponent(id)}/git`)
      result = { at: Date.now(), data: Array.isArray(data?.repos) ? data : { repos: [] }, error: null }
    } catch (err) {
      const m = (err as Error).message
      result = { at: Date.now(), data: null, error: /\(404\)/.test(m) ? 'Git details are not available for this workspace.' : `Could not read git: ${m}` }
    }
    if (this.loading === id) this.loading = null
    this.results.set(id, result)
    if (this.w && this.w.id === id) this.paintGit(this.w)
  }
}

function repoEl(r: WorkspaceGit['repos'][number]): HTMLElement {
  const box = el('div', 'so-repo')
  const head = el('div', 'so-repo-head')
  head.append(el('b', 'so-mono', r.repo), el('span', 'so-mono so-branch', r.branch ?? '(no branch)'))
  if (r.baseBranch) head.append(el('span', 'so-meta', `on ${r.baseBranch}`))
  if (r.ahead !== null || r.behind !== null) head.append(chip(`↑${r.ahead ?? '?'} ↓${r.behind ?? '?'}`, 'so-mono'))
  if (r.pr) {
    const href = safeHref(r.pr.url)
    if (href) {
      const a = el('a', 'so-link', `PR · ${r.pr.state}`)
      a.href = href
      a.target = '_blank'
      a.rel = 'noopener noreferrer'
      head.append(a)
    } else {
      head.append(chip(`PR · ${r.pr.state}`))
    }
  }
  box.append(head)
  if (r.worktree) box.append(el('div', 'so-meta so-mono', r.worktree))
  if (r.error) box.append(el('p', 'so-error', r.error))
  if (r.commits.length) {
    const list = el('ul', 'so-commits')
    for (const c of r.commits) {
      const li = el('li')
      const when = el('span', 'so-meta', relTime(c.at, Date.now()))
      when.title = stamp(c.at)
      li.append(el('span', 'so-mono so-sha', c.sha.slice(0, 7)), el('span', 'so-subject', c.subject), el('span', 'so-meta', c.author), when)
      list.append(li)
    }
    box.append(el('div', 'so-sub', 'Recent commits'), list)
  }
  if (r.uncommitted.length) {
    const files = el('ul', 'so-files')
    const row = (f: WorkspaceGit['repos'][number]['uncommitted'][number]): HTMLElement => {
      const li = el('li', 'so-mono')
      li.append(el('span', 'so-add', `+${f.added}`), el('span', 'so-del', `−${f.removed}`), el('span', undefined, f.path))
      return li
    }
    // A worktree full of untracked state must not bury the rest: the first few, then the others on request.
    // Kept open across the 15 s re-reads once asked for.
    const all = expandedRepos.has(r.root)
    for (const f of all ? r.uncommitted : r.uncommitted.slice(0, UNCOMMITTED_SHOWN)) files.append(row(f))
    const rest = all ? 0 : r.uncommitted.length - UNCOMMITTED_SHOWN
    if (rest > 0) {
      const more = button(`+${rest} more`, 'so-small so-more', () => {
        expandedRepos.add(r.root)
        more.parentElement?.replaceWith(...r.uncommitted.slice(UNCOMMITTED_SHOWN).map(row))
      })
      const li = el('li')
      li.append(more)
      files.append(li)
    }
    box.append(el('div', 'so-sub', `Uncommitted (${r.uncommitted.length})`), files)
  }
  return box
}
