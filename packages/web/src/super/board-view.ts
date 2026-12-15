import {
  TASK_COLUMNS, TASK_PRIORITIES, TEAM_ROLES, type TaskColumn, type TeamDecision, type TeamTask, type WorkspaceView,
} from '@tring/shared/team'
import { renderMarkdown } from '../markdown.ts'
import * as ui from '../overlay.ts'
import {
  boardColumns, cardSignal, columnChips, COLUMN_LABEL, dropIndex, moveFor, moveOptions, reportedPercent, type BoardColumn,
} from './board-model.ts'
import { membersOf } from './agents-model.ts'
import { MentionBox } from './mention-box.ts'
import { mentionOptions } from './mention-model.ts'
import { assigneeLabel, seats } from './roster-model.ts'
import { actorLabel, agentFor, button, chip, dot, el, sig, tileName, typingIn } from './dom.ts'
import { relTime, stamp } from './time.ts'
import type { Ctx } from './types.ts'

/** How far a press travels before it becomes a drag (tile-drag.ts's threshold). */
const THRESHOLD = 6

/**
 * A workspace's Kanban board: five columns of compact cards, dragged with
 * pointer events (no library), and the task drawer. On a phone: one column
 * at a time behind chips, and Move to… instead of drag.
 */
export class BoardView {
  readonly el = el('div', 'so-board-wrap')
  private readonly chips = el('div', 'so-colswitch')
  private readonly board = el('div', 'so-board')
  /** The workspace's team: a chip per member, which a card can be dropped on to give it that task. */
  private readonly team = el('div', 'so-team-strip')
  private readonly drawer = new TaskDrawer((t, c) => this.move(t, c), (t) => this.moveMenu(t), () => this.openTask(null))
  private boardSig = ''
  private workspaceId: string | null = null
  private columns: BoardColumn[] = []
  private phoneColumn: TaskColumn = 'backlog'
  /** The open task per workspace: it stays open across a trip to Terminals and back. */
  private readonly openTasks = new Map<string, string>()
  private readonly scrolls = new Map<string, { left: number; cols: number[] }>()
  private dragging = false
  /** A drag just ended: the click that follows it is not a click on the card. */
  private swallowClick = false
  private ctx: Ctx | null = null

  constructor() {
    this.el.append(this.chips, this.team, this.board, this.drawer.el)
    this.bindDrag()
  }

  update(ctx: Ctx, w: WorkspaceView): void {
    this.ctx = ctx
    if (w.id !== this.workspaceId) {
      this.remember()
      this.workspaceId = w.id
      this.boardSig = ''
    }
    this.columns = boardColumns(ctx.state.tasks, w.id)
    const commentCount = new Map<string, number>()
    for (const c of ctx.state.comments) if (c.taskId) commentCount.set(c.taskId, (commentCount.get(c.taskId) ?? 0) + 1)
    const openDecisions = new Map<string, number>()
    for (const d of ctx.state.decisions) if (d.taskId && d.status === 'open') openDecisions.set(d.taskId, (openDecisions.get(d.taskId) ?? 0) + 1)
    const s = sig(
      w.id, ctx.phone, ctx.phone ? this.phoneColumn : null,
      this.columns.map((c) => c.tasks.map((t) => [
        t.id, t.key, t.title, t.priority, t.role, t.assignee, t.member ?? null, t.blockedReason, t.report, t.updatedAt,
        commentCount.get(t.id) ?? 0, openDecisions.get(t.id) ?? 0,
        cardSignal(t, ctx.state),
      ])),
      seats(ctx.state, w).map((x) => [x.member.id, x.member.name, x.member.role, x.state, x.tasks]),
    )
    // Never under a finger: a drag in progress keeps its cards (repaint.ts's rule).
    if (s !== this.boardSig && !this.dragging) {
      const keep = this.snapshotScroll()
      this.boardSig = s
      this.paint(ctx, w, commentCount, openDecisions)
      if (keep) this.applyScroll(keep)
    }
    const open = this.openTasks.get(w.id) ?? null
    const task = open ? ctx.state.tasks.find((t) => t.id === open) ?? null : null
    if (open && !task) this.openTasks.delete(w.id)
    this.drawer.update(ctx, w, task)
  }

  openTask(id: string | null): void {
    if (!this.workspaceId || !this.ctx) return
    if (id) this.openTasks.set(this.workspaceId, id)
    else this.openTasks.delete(this.workspaceId)
    const w = this.ctx.state.workspaces.find((x) => x.id === this.workspaceId)
    if (w) this.update(this.ctx, w)
  }

  /** Before the board leaves the screen: where it was scrolled to. */
  remember(): void {
    if (!this.workspaceId) return
    const s = this.snapshotScroll()
    if (s) this.scrolls.set(this.workspaceId, s)
  }

  /** After it is back: scrolled where it was. */
  restore(): void {
    const s = this.workspaceId ? this.scrolls.get(this.workspaceId) : undefined
    if (s) requestAnimationFrame(() => this.applyScroll(s))
  }

  private snapshotScroll(): { left: number; cols: number[] } | null {
    if (!this.board.isConnected) return null
    return { left: this.board.scrollLeft, cols: Array.from(this.board.querySelectorAll<HTMLElement>('.so-col-list')).map((c) => c.scrollTop) }
  }

  private applyScroll(s: { left: number; cols: number[] }): void {
    this.board.scrollLeft = s.left
    this.board.querySelectorAll<HTMLElement>('.so-col-list').forEach((c, i) => { c.scrollTop = s.cols[i] ?? 0 })
  }

  private paint(ctx: Ctx, w: WorkspaceView, comments: Map<string, number>, decisions: Map<string, number>): void {
    this.chips.hidden = !ctx.phone
    if (ctx.phone) {
      this.chips.replaceChildren(...columnChips(this.columns, this.phoneColumn).map((c) => {
        const b = button(`${c.label} ${c.count}`, `so-colchip${c.active ? ' active' : ''}`, () => {
          this.phoneColumn = c.column
          this.boardSig = ''
          this.update(ctx, w)
        })
        b.setAttribute('aria-pressed', String(c.active))
        return b
      }))
    }
    const team = seats(ctx.state, w)
    this.team.hidden = team.length === 0
    this.team.replaceChildren(...(team.length ? [el('span', 'so-team-label', 'Team')] : []), ...team.map((x) => {
      const chipEl = el('div', `so-seat st-${x.state === 'working' ? 'busy' : x.state === 'exited' ? 'exited' : x.state === 'waiting' ? 'wait' : 'idle'}`)
      chipEl.dataset['member'] = x.member.id
      chipEl.title = `${x.member.name}, ${x.member.role}: ${x.state}${x.tasks.length ? `, on ${x.tasks.join(', ')}` : ''}. Drop a card here to give it the task.`
      chipEl.append(el('b', undefined, x.member.name), el('span', 'so-meta', ` · ${x.member.role}${x.tasks.length ? ` · ${x.tasks.join(' ')}` : ''}`))
      return chipEl
    }))
    const shown = ctx.phone ? this.columns.filter((c) => c.column === this.phoneColumn) : this.columns
    this.board.classList.toggle('single', ctx.phone)
    this.board.replaceChildren(...shown.map((c) => {
      const col = el('section', `so-col so-col-${c.column}`)
      col.dataset['column'] = c.column
      const head = el('header', 'so-col-head')
      head.append(el('span', 'so-col-name', c.label), el('span', 'so-col-count', String(c.tasks.length)),
        button('+', 'so-icon', () => this.addTask(ctx, w, c.column), `Add a task to ${c.label}`))
      const list = el('div', 'so-col-list')
      list.dataset['column'] = c.column
      for (const t of c.tasks) list.append(this.card(ctx, w, t, comments.get(t.id) ?? 0, decisions.get(t.id) ?? 0))
      if (c.tasks.length === 0) list.append(el('p', 'so-col-empty', c.column === 'backlog' ? 'No tasks yet. Add one, or let the orchestrator propose a plan.' : 'Nothing here.'))
      col.append(head, list)
      return col
    }))
  }

  private card(ctx: Ctx, w: WorkspaceView, t: TeamTask, comments: number, decisions: number): HTMLElement {
    const card = el('article', `so-card prio-${t.priority}`)
    card.tabIndex = 0
    card.dataset['id'] = t.id
    card.title = [
      `Created ${stamp(t.createdAt)} by ${actorLabel(t.createdBy)}`, `Updated ${stamp(t.updatedAt)}`,
      ...(t.startedAt ? [`Started ${stamp(t.startedAt)}`] : []), ...(t.completedAt ? [`Done ${stamp(t.completedAt)}`] : []),
    ].join('\n')
    const top = el('div', 'so-card-top')
    top.append(el('span', 'so-key', t.key), chip(t.priority, `so-prio prio-${t.priority}`))
    if (t.role) top.append(chip(t.role, 'so-role'))
    if (decisions) top.append(chip(`${decisions} decision${decisions === 1 ? '' : 's'}`, 'so-chip-wait'))
    if (comments) top.append(el('span', 'so-count', `❝ ${comments}`))
    card.append(top, el('div', 'so-card-title', t.title))
    if (t.column === 'blocked' && t.blockedReason) card.append(el('div', 'so-blocked', t.blockedReason))
    const foot = el('div', 'so-card-foot')
    // The task's state, not its agent's: that is on the agent chips (cardSignal).
    const signal = cardSignal(t, ctx.state)
    if (t.assignee) {
      const a = agentFor(ctx.state, t.assignee.sessionId)
      const who = el('span', 'so-assignee')
      if (signal) who.append(dot(signal.cls, signal.label))
      who.append(el('span', undefined, (assigneeLabel(t, w, tileName) ?? '') + (a ? '' : ' (closed)')))
      foot.append(who)
      const sid = t.assignee.sessionId
      if (a && sid) foot.append(button('▣', 'so-icon', () => ctx.showTile(t.workspaceId, sid), 'Open its terminal'))
    } else {
      if (signal) foot.append(dot(signal.cls, signal.label))
      // A member holds it, its agent not started yet; or nobody does.
      const held = assigneeLabel(t, w, tileName)
      foot.append(held ? el('span', 'so-assignee', held) : el('span', 'so-unassigned', 'unassigned'))
    }
    if (ctx.phone) foot.append(button('Move to…', 'so-small', () => this.moveMenu(t)))
    card.append(foot)
    const pct = reportedPercent(t)
    if (t.report) {
      // Reported, never managed: what the agent said, apart from the column.
      const rep = el('div', 'so-report')
      rep.title = `Reported by ${actorLabel(t.report.by)} ${relTime(t.report.at, ctx.now)}: ${t.report.note}`
      rep.append(el('span', 'so-report-label', 'reported'))
      if (pct !== null) {
        const bar = el('span', 'so-bar')
        const fill = el('i')
        fill.style.width = `${pct}%`
        bar.append(fill)
        rep.append(bar, el('span', 'so-report-pct', `${pct}%`))
      } else {
        rep.append(el('span', 'so-report-note', t.report.note))
      }
      card.append(rep)
    }
    card.onclick = () => {
      if (this.swallowClick) { this.swallowClick = false; return }
      this.openTask(t.id)
    }
    card.onkeydown = (e) => {
      if (e.target !== card) return
      if (e.key === 'Enter') { e.preventDefault(); this.openTask(t.id) }
      if (e.key === 'm' || e.key === 'M') { e.preventDefault(); this.moveMenu(t) }
    }
    return card
  }

  private addTask(ctx: Ctx, w: WorkspaceView, column: TaskColumn): void {
    ui.openTextPrompt({ title: `Add a task to ${COLUMN_LABEL[column]}`, label: 'Title', ok: 'Add task', placeholder: 'What needs doing' }, (title) => {
      ctx.host.send({ op: 'createTask', workspaceId: w.id, title, column })
    })
  }

  /** Move to…: the phone's way, and M on a focused card. */
  moveMenu(t: TeamTask): void {
    ui.openMenu(`Move ${t.key} to…`, t.title, moveOptions(this.columns, t).map((o) => ({
      label: o.label, onPick: () => this.move(t, o.column, o.index),
    })))
  }

  /** Sends a move; into Blocked asks why first. `index` defaults to the column's bottom. */
  move(t: TeamTask, column: TaskColumn, index?: number): void {
    const ctx = this.ctx
    if (!ctx) return
    const at = index ?? (this.columns.find((c) => c.column === column)?.tasks.filter((x) => x.id !== t.id).length ?? 0)
    const m = moveFor(this.columns, t.id, column, at)
    if (!m) return
    if (column === 'blocked' && t.column !== 'blocked') {
      ui.openTextPrompt({ title: `Block ${t.key}`, hint: t.title, label: 'Why is it blocked?', ok: 'Block' }, (reason) => {
        ctx.host.send({ op: 'moveTask', taskId: t.id, column: m.column, index: m.index, blockedReason: reason })
      })
      return
    }
    ctx.host.send({ op: 'moveTask', taskId: t.id, column: m.column, index: m.index })
  }

  /**
   * Pointer-event drag and drop, as tile-drag.ts: a press on a card becomes a
   * drag past the threshold; a line shows where it lands; the index comes
   * from the cards' middles (board-model.ts dropIndex).
   */
  private bindDrag(): void {
    interface Drag { id: string; card: HTMLElement; pointer: number; x: number; y: number; active: boolean; ghost: HTMLElement | null; dx: number; dy: number }
    let d: Drag | null = null
    const line = el('div', 'so-drop-line')
    let target: { column: TaskColumn; index: number } | null = null
    let seatTarget: HTMLElement | null = null
    const seatAt = (x: number, y: number): HTMLElement | null => {
      for (const c of Array.from(this.team.querySelectorAll<HTMLElement>('.so-seat'))) {
        const r = c.getBoundingClientRect()
        if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return c
      }
      return null
    }
    const hover = (c: HTMLElement | null): void => {
      if (c === seatTarget) return
      seatTarget?.classList.remove('drop')
      seatTarget = c
      c?.classList.add('drop')
    }

    const listAt = (x: number, y: number): HTMLElement | null => {
      for (const list of Array.from(this.board.querySelectorAll<HTMLElement>('.so-col'))) {
        const r = list.getBoundingClientRect()
        if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return list.querySelector<HTMLElement>('.so-col-list')
      }
      return null
    }

    this.board.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || this.ctx?.phone) return
      const card = (e.target as HTMLElement).closest<HTMLElement>('.so-card')
      if (!card || (e.target as HTMLElement).closest('button')) return
      const r = card.getBoundingClientRect()
      d = { id: card.dataset['id'] ?? '', card, pointer: e.pointerId, x: e.clientX, y: e.clientY, active: false, ghost: null, dx: e.clientX - r.left, dy: e.clientY - r.top }
    })
    this.board.addEventListener('pointermove', (e) => {
      if (!d || e.pointerId !== d.pointer) return
      if (!d.active) {
        if (Math.hypot(e.clientX - d.x, e.clientY - d.y) < THRESHOLD) return
        d.active = true
        this.dragging = true
        this.board.setPointerCapture(e.pointerId)
        const ghost = d.card.cloneNode(true) as HTMLElement
        ghost.classList.add('so-ghost')
        ghost.style.width = `${d.card.offsetWidth}px`
        document.body.append(ghost)
        d.ghost = ghost
        d.card.classList.add('dragging')
      }
      e.preventDefault()
      if (d.ghost) d.ghost.style.transform = `translate(${e.clientX - d.dx}px, ${e.clientY - d.dy}px)`
      const seat = seatAt(e.clientX, e.clientY)
      hover(seat)
      if (seat) { line.remove(); target = null; return }
      const list = listAt(e.clientX, e.clientY)
      if (!list) { line.remove(); target = null; return }
      const cards = Array.from(list.querySelectorAll<HTMLElement>('.so-card')).filter((c) => c !== d!.card)
      const index = dropIndex(cards.map((c) => { const r = c.getBoundingClientRect(); return r.top + r.height / 2 }), e.clientY)
      target = { column: list.dataset['column'] as TaskColumn, index }
      list.insertBefore(line, cards[index] ?? null)
      // Near the list's edge it scrolls, so a long column can be dropped into anywhere.
      const r = list.getBoundingClientRect()
      if (e.clientY < r.top + 30) list.scrollTop -= 12
      else if (e.clientY > r.bottom - 30) list.scrollTop += 12
    })
    const end = (e: PointerEvent, drop: boolean): void => {
      if (!d || e.pointerId !== d.pointer) return
      const was = d
      d = null
      line.remove()
      if (!was.active) return
      if (this.board.hasPointerCapture(e.pointerId)) this.board.releasePointerCapture(e.pointerId)
      was.ghost?.remove()
      was.card.classList.remove('dragging')
      this.dragging = false
      this.swallowClick = true
      setTimeout(() => { this.swallowClick = false }, 0)
      const t = this.ctx?.state.tasks.find((x) => x.id === was.id)
      const member = seatTarget?.dataset['member']
      if (drop && t && member) this.ctx?.host.send({ op: 'assignMember', taskId: t.id, memberId: member })
      else if (drop && t && target) this.move(t, target.column, target.index)
      target = null
      hover(null)
      // Whatever arrived meanwhile is drawn now.
      this.boardSig = ''
      const w = this.ctx?.state.workspaces.find((x) => x.id === this.workspaceId)
      if (this.ctx && w) this.update(this.ctx, w)
    }
    this.board.addEventListener('pointerup', (e) => end(e, true))
    this.board.addEventListener('pointercancel', (e) => end(e, false))
  }
}

/** One decision, answerable inline: its options as buttons, or words. */
export function decisionEl(ctx: Ctx, d: TeamDecision): HTMLElement {
  const box = el('div', `so-decision ${d.status}`)
  const head = el('div', 'so-decision-head')
  head.append(chip(d.status === 'open' ? 'decision needed' : d.status, d.status === 'open' ? 'so-chip-wait' : ''),
    el('span', 'so-meta', `${actorLabel(d.askedBy)} · ${relTime(d.createdAt, ctx.now)}`))
  box.append(head, el('div', 'so-decision-q', d.question))
  if (d.context) box.append(renderMarkdown(d.context, 'md so-decision-ctx'))
  if (d.status === 'open') {
    const send = (answer: string): void => { if (answer.trim()) ctx.host.send({ op: 'answerDecision', decisionId: d.id, answer: answer.trim() }) }
    const opts = el('div', 'so-decision-opts')
    for (const o of d.options) opts.append(button(o, 'so-small', () => send(o)))
    const input = el('input', 'so-input')
    input.placeholder = 'Answer in words… (Enter sends)'
    input.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); send(input.value) } }
    opts.append(input, button('Answer', 'so-small primary', () => send(input.value)))
    box.append(opts)
  } else if (d.answer !== null) {
    const a = el('div', 'so-decision-answer')
    a.append(el('b', undefined, 'Answer: '), el('span', undefined, d.answer))
    a.append(el('span', 'so-meta', d.deliveredAt ? ` · delivered ${relTime(d.deliveredAt, ctx.now)}` : ' · pending delivery'))
    box.append(a)
  }
  return box
}

/** The task drawer: edit, assign, move, block, finish, delete; its decisions, report and comments. */
class TaskDrawer {
  readonly el = el('aside', 'so-drawer')
  private readonly head = el('header', 'so-drawer-head')
  private readonly form = el('div', 'so-drawer-form')
  private readonly thread = el('div', 'so-drawer-thread')
  private readonly composer = el('div', 'so-composer')
  private readonly box = el('textarea', 'so-input so-comment-box')
  private taskId: string | null = null
  private formSig = ''
  private threadSig = ''
  private send: (() => void) | null = null
  /** Whom the box's @ list offers: the open task's workspace's members. */
  private mentionables: () => ReturnType<typeof mentionOptions> = () => []
  private readonly mentions = new MentionBox(this.box, () => this.mentionables())

  constructor(
    private readonly move: (t: TeamTask, c: TaskColumn) => void,
    private readonly moveMenu: (t: TeamTask) => void,
    private readonly close: () => void,
  ) {
    this.el.hidden = true
    this.el.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !typingIn(this.el)) { e.preventDefault(); this.close() }
    })
    this.box.placeholder = 'Comment… type @ to notify a member, @slot-N or @orchestrator (Ctrl+Enter sends)'
    this.box.rows = 3
    this.box.onkeydown = (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); this.send?.() } }
    this.composer.append(this.mentions.list, this.box, button('Comment', 'so-small primary', () => this.send?.()))
    this.el.append(this.head, this.form, this.thread, this.composer)
  }

  update(ctx: Ctx, w: WorkspaceView, task: TeamTask | null): void {
    this.el.hidden = !task
    this.el.parentElement?.classList.toggle('drawer-open', !!task)
    if (!task) { this.taskId = null; return }
    if (task.id !== this.taskId) {
      this.taskId = task.id
      this.formSig = ''
      this.threadSig = ''
      this.box.value = ''
    }
    this.mentionables = () => mentionOptions(ctx.state, w)
    this.send = () => {
      const text = this.box.value.trim()
      if (!text) return
      ctx.host.send({ op: 'comment', workspaceId: w.id, taskId: task.id, text })
      this.box.value = ''
    }
    const fs = sig(task, ctx.phone, w.sessionIds, ctx.state.agents.map((a) => [a.sessionId, a.name, a.slot, a.status]))
    if (fs !== this.formSig && !typingIn(this.form)) {
      this.formSig = fs
      this.paintHead(task)
      this.paintForm(ctx, w, task)
    }
    const comments = ctx.state.comments.filter((c) => c.taskId === task.id)
    const decisions = ctx.state.decisions.filter((d) => d.taskId === task.id)
    const ts = sig(comments, decisions, task.report, Math.floor(ctx.now / 30_000))
    if (ts !== this.threadSig && !typingIn(this.thread)) {
      this.threadSig = ts
      this.paintThread(ctx, task, comments, decisions)
    }
  }

  private paintHead(t: TeamTask): void {
    this.head.replaceChildren(
      el('span', 'so-key', t.key), chip(COLUMN_LABEL[t.column], `so-colname col-${t.column}`),
      el('span', 'so-spacer'),
      button('×', 'so-icon', () => this.close(), 'Close (Esc)'),
    )
  }

  private paintForm(ctx: Ctx, w: WorkspaceView, t: TeamTask): void {
    const send = ctx.host.send
    const title = el('input', 'so-input so-title-input')
    title.value = t.title
    title.setAttribute('aria-label', 'Title')
    title.onchange = () => { const v = title.value.trim(); if (v && v !== t.title) send({ op: 'updateTask', taskId: t.id, title: v }) }
    const desc = el('textarea', 'so-input')
    desc.value = t.description
    desc.rows = 4
    desc.placeholder = 'Description'
    desc.setAttribute('aria-label', 'Description')
    desc.onchange = () => { if (desc.value !== t.description) send({ op: 'updateTask', taskId: t.id, description: desc.value }) }

    const row = el('div', 'so-form-row')
    const prio = el('select', 'so-input')
    prio.setAttribute('aria-label', 'Priority')
    for (const p of TASK_PRIORITIES) {
      const o = el('option', undefined, p)
      o.value = p
      o.selected = p === t.priority
      prio.append(o)
    }
    prio.onchange = () => send({ op: 'updateTask', taskId: t.id, priority: prio.value as TeamTask['priority'] })
    const role = el('input', 'so-input')
    role.value = t.role ?? ''
    role.placeholder = 'role'
    role.setAttribute('aria-label', 'Role')
    const listId = `so-roles-${t.id}`
    role.setAttribute('list', listId)
    const roles = el('datalist')
    roles.id = listId
    for (const r of TEAM_ROLES) { const o = el('option'); o.value = r; roles.append(o) }
    role.onchange = () => { const v = role.value.trim() || null; if (v !== t.role) send({ op: 'updateTask', taskId: t.id, role: v }) }
    const col = el('select', 'so-input')
    col.setAttribute('aria-label', 'Column')
    for (const c of TASK_COLUMNS) {
      const o = el('option', undefined, COLUMN_LABEL[c])
      o.value = c
      o.selected = c === t.column
      col.append(o)
    }
    col.onchange = () => {
      const to = col.value as TaskColumn
      col.value = t.column
      this.move(t, to)
    }
    row.append(labelled('Priority', prio), labelled('Role', role, roles), labelled('Column', col))

    const assign = el('div', 'so-form-row')
    const who = el('span', 'so-assignee')
    if (t.assignee) {
      const a = agentFor(ctx.state, t.assignee.sessionId)
      const signal = cardSignal(t, ctx.state)
      if (signal) who.append(dot(signal.cls, signal.label))
      who.append(el('span', undefined, (assigneeLabel(t, w, tileName) ?? '') + (a ? ` · ${a.projectName}` : ' (closed)')))
    } else {
      const held = assigneeLabel(t, w, tileName)
      who.append(held ? el('span', undefined, held) : el('span', 'so-unassigned', 'unassigned'))
    }
    assign.append(labelled('Assignee', who), button('Assign…', 'so-small', () => this.assignMenu(ctx, w, t)))
    if (t.assignee || t.member) assign.append(button('Unassign', 'so-small', () => send(t.member ? { op: 'assignMember', taskId: t.id, memberId: null } : { op: 'assignTask', taskId: t.id, sessionId: null })))

    const actions = el('div', 'so-drawer-actions')
    if (t.column !== 'done') actions.append(button('Mark done', 'so-small primary', () => this.move(t, 'done')))
    if (t.column !== 'blocked') actions.append(button('Block…', 'so-small', () => this.move(t, 'blocked')))
    else actions.append(button('Edit reason…', 'so-small', () => {
      ui.openTextPrompt({ title: `Why is ${t.key} blocked?`, label: 'Reason', value: t.blockedReason ?? '' }, (reason) => {
        send({ op: 'updateTask', taskId: t.id, blockedReason: reason })
      })
    }), button('Unblock', 'so-small', () => this.move(t, 'backlog')))
    actions.append(button('Move to…', 'so-small', () => this.moveMenu(t)), button('Delete', 'so-small danger', () => {
      ui.openConfirm(`Delete ${t.key}?`, `"${t.title}" and its place on the board go. Its comments stay in the activity feed.`, () => {
        send({ op: 'deleteTask', taskId: t.id })
      }, 'Delete')
    }))
    const parts: HTMLElement[] = [title, desc, row, assign, actions]
    if (t.column === 'blocked' && t.blockedReason) {
      const b = el('div', 'so-blocked')
      b.append(el('b', undefined, 'Blocked: '), el('span', undefined, t.blockedReason))
      parts.push(b)
    }
    const meta = el('div', 'so-meta so-drawer-meta')
    meta.textContent = [
      `created by ${actorLabel(t.createdBy)} ${relTime(t.createdAt, ctx.now)}`,
      `updated ${relTime(t.updatedAt, ctx.now)}`,
      ...(t.startedAt ? [`started ${relTime(t.startedAt, ctx.now)}`] : []),
      ...(t.completedAt ? [`done ${relTime(t.completedAt, ctx.now)}`] : []),
    ].join(' · ')
    meta.title = `Created ${stamp(t.createdAt)}\nUpdated ${stamp(t.updatedAt)}`
    parts.push(meta)
    this.form.replaceChildren(...parts)
  }

  /**
   * The team's members first (a seat with no agent yet is started by the
   * orchestrator), then this workspace's other agents (membersOf): another
   * workspace's are never offered.
   */
  private assignMenu(ctx: Ctx, w: WorkspaceView, t: TeamTask): void {
    const team = seats(ctx.state, w)
    const seated = new Set(team.map((x) => x.agent?.sessionId).filter(Boolean))
    const agents = membersOf(ctx.state, w).filter((a) => !seated.has(a.sessionId))
    const members = team.map((x) => ({
      label: `${x.member.name} · ${x.member.role}`,
      tag: x.tasks.length ? `${x.state}, on ${x.tasks.join(', ')}` : x.state === 'no agent' ? 'free, started on assignment' : `${x.state}, free`,
      disabled: x.member.id === t.member,
      onPick: () => ctx.host.send({ op: 'assignMember', taskId: t.id, memberId: x.member.id }),
    }))
    ui.openMenu(`Assign ${t.key}`, team.length || agents.length
      ? 'Its assignee is told when it is next idle; a member with no agent yet is started by the orchestrator.'
      : `${w.name} has no team or agents yet: add a member in Context, or attach a tile (Terminals → Attach a tile…).`, [...members, ...agents.map((a) => ({
      label: `${tileName(a)}${a.role ? ` · ${a.role}` : ''}`,
      // An exited tile could not take the brief: restart it first.
      tag: a.status === 'exited' ? 'exited: restart it first' : a.role ?? '',
      disabled: a.sessionId === t.assignee?.sessionId || a.status === 'exited',
      onPick: () => ctx.host.send({ op: 'assignTask', taskId: t.id, sessionId: a.sessionId }),
    }))])
  }

  private paintThread(ctx: Ctx, t: TeamTask, comments: Ctx['state']['comments'], decisions: TeamDecision[]): void {
    const parts: HTMLElement[] = []
    if (t.report) {
      const r = el('div', 'so-report-box')
      const pct = reportedPercent(t)
      r.append(el('div', 'so-section-title', 'Reported by the agent (does not move the task)'))
      const line = el('div', 'so-report')
      line.append(el('span', 'so-report-label', 'reported'))
      if (pct !== null) {
        const bar = el('span', 'so-bar')
        const fill = el('i')
        fill.style.width = `${pct}%`
        bar.append(fill)
        line.append(bar, el('span', 'so-report-pct', `${pct}%`))
      }
      r.append(line, el('div', 'so-report-note', t.report.note), el('div', 'so-meta', `${actorLabel(t.report.by)} · ${relTime(t.report.at, ctx.now)}`))
      parts.push(r)
    }
    if (decisions.length) {
      parts.push(el('div', 'so-section-title', 'Decisions'))
      for (const d of [...decisions].sort((a, b) => Number(b.status === 'open') - Number(a.status === 'open') || b.createdAt - a.createdAt)) parts.push(decisionEl(ctx, d))
    }
    parts.push(el('div', 'so-section-title', `Comments (${comments.length})`))
    if (comments.length === 0) parts.push(el('p', 'so-empty-note', 'No comments yet. Agents and you talk here; an @mention is typed into that tile when it is idle.'))
    for (const c of [...comments].sort((a, b) => a.at - b.at)) {
      const item = el('div', `so-comment by-${c.author.kind}`)
      const head = el('div', 'so-comment-head')
      const when = el('span', 'so-meta', relTime(c.at, ctx.now))
      when.title = stamp(c.at)
      head.append(el('b', undefined, actorLabel(c.author)), when)
      for (const m of c.mentions) head.append(chip(`@${m}`, 'so-mention'))
      item.append(head, renderMarkdown(c.text, 'md so-comment-body'))
      parts.push(item)
    }
    this.thread.replaceChildren(...parts)
  }
}

function labelled(label: string, ...control: HTMLElement[]): HTMLElement {
  const l = el('label', 'so-field')
  l.append(el('span', undefined, label), ...control)
  return l
}
