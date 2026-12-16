import {
  NOTE_KINDS, TASK_COLUMNS, TASK_PRIORITIES,
  type Actor, type AgentView, type RosterMember, type TaskColumn, type TeamState, type TeamTask, type WorkspaceView,
} from '@tring/shared/team'
import { ToolError, type ToolDef } from '../orchestrator-tools.ts'
import { findTask, type BoardOp } from './board.ts'
import { findMember, memberLabel } from './roster.ts'
import { slug, TEAM_OFF, type Team } from './team.ts'

/**
 * The board tools (spec §6): what a tile's agent calls through `tring-team`
 * (`tring-mcp --api team`), and what the orchestrator agent calls with a
 * `workspace` argument. One implementation, two callers: a tile acts in the
 * workspace it is in, as itself; the orchestrator names the workspace.
 */

const TASK_REF = { type: 'string', description: 'A task key such as "T3", or a task id.' }
const obj = (properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> =>
  ({ type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false })

const PRIORITY = { type: 'string', enum: [...TASK_PRIORITIES] }
const COLUMN = { type: 'string', enum: [...TASK_COLUMNS] }

/** A tile agent's tools. */
export const TILE_TOOLS: ToolDef[] = [
  { name: 'team_context', description: 'Your workspace in tring\'s Super-Orchestrator: your role, the brief, the team\'s memory notes, the board with task keys, open decisions, the latest comments, and how to work with the team. Call this first, before you start working.', inputSchema: obj({}) },
  { name: 'list_tasks', description: 'The workspace\'s tasks, optionally one column.', inputSchema: obj({ column: COLUMN }) },
  { name: 'get_task', description: 'One task with its description, report, decisions and comment thread.', inputSchema: obj({ task: TASK_REF }, ['task']) },
  { name: 'create_task', description: 'Add a backlog task to the workspace.', inputSchema: obj({ title: { type: 'string' }, description: { type: 'string' }, priority: PRIORITY, role: { type: 'string', description: 'A role label such as developer, tester, code-reviewer.' } }, ['title']) },
  { name: 'update_task', description: 'Move, edit or reassign a task. Keep your task\'s column true: in-progress while you work on it, review when it is ready to be checked, done when finished. Moving to blocked needs blocked_reason.', inputSchema: obj({ task: TASK_REF, column: COLUMN, title: { type: 'string' }, description: { type: 'string' }, priority: PRIORITY, blocked_reason: { type: 'string' }, assignee: { type: 'string', description: 'Reassign it, within this workspace: a team member\'s name ("Maya"), slot-N, an agent\'s tile name, or "nobody".' } }, ['task']) },
  { name: 'claim_task', description: 'Take a task: it is assigned to you and moves from backlog to in-progress. A task whose assignee has exited can be taken over.', inputSchema: obj({ task: TASK_REF }, ['task']) },
  { name: 'report_progress', description: 'Say how far you are with a task. Shown on the board as reported progress; it does not move the task.', inputSchema: obj({ task: TASK_REF, note: { type: 'string' }, percent: { type: 'number', minimum: 0, maximum: 100 } }, ['task', 'note']) },
  { name: 'comment', description: 'Write in a task\'s thread (or the workspace\'s, with no task). @role, @slot-N, @<tile name> and @orchestrator reach those agents when they are next idle; @user is the person.', inputSchema: obj({ task: TASK_REF, text: { type: 'string' } }, ['text']) },
  { name: 'request_decision', description: 'Ask the user for a decision only they can make. It becomes a card in their approval queue (and a phone notification); you may keep working on something else. The answer arrives later as a prompt and as a comment. Returns the decision id.', inputSchema: obj({ question: { type: 'string' }, options: { type: 'array', items: { type: 'string' }, maxItems: 8 }, context: { type: 'string', description: 'Why it matters, markdown.' }, task: TASK_REF }, ['question']) },
  { name: 'add_note', description: 'Add to the workspace\'s memory so nobody has to find it out again: a requirement, plan, decision, discovery, handover or note.', inputSchema: obj({ kind: { type: 'string', enum: [...NOTE_KINDS] }, text: { type: 'string' }, task: TASK_REF }, ['kind', 'text']) },
  { name: 'handover', description: 'Hand a task on: writes a handover note, unassigns you and puts the task back in the backlog (for to_role when given).', inputSchema: obj({ task: TASK_REF, summary: { type: 'string' }, to_role: { type: 'string' } }, ['task', 'summary']) },
]

export const WORKSPACE = { type: 'string', description: 'A workspace id or name from list_workspaces.' }
const withWorkspace = (t: ToolDef, name = t.name): ToolDef => {
  const schema = t.inputSchema as { properties: Record<string, unknown>; required?: string[] }
  return {
    name,
    description: t.description,
    inputSchema: obj({ workspace: WORKSPACE, ...schema.properties }, ['workspace', ...(schema.required ?? [])]),
  }
}

/** The board tools the orchestrator agent gets, each naming its workspace. */
export const ORCHESTRATOR_BOARD_TOOLS: ToolDef[] = [
  withWorkspace({ ...TILE_TOOLS[0]!, description: 'A workspace\'s brief, notes, board, open decisions, latest comments and agents.' }, 'workspace_context'),
  ...TILE_TOOLS.filter((t) => ['list_tasks', 'get_task', 'create_task', 'update_task', 'comment', 'request_decision', 'add_note'].includes(t.name)).map((t) => withWorkspace(t)),
  { name: 'answer_comment', description: 'Reply in the thread of a comment (by its id from get_task or workspace_context), mentioning its author.', inputSchema: obj({ comment: { type: 'string' }, text: { type: 'string' } }, ['comment', 'text']) },
]

/** How the team works, for every tile's team_context. */
export const TEAM_RULES = `## How to work in this team
- Keep your task's column true: move it to in-progress when you start, review when it is ready to be checked, done when finished, blocked (with the reason) when you cannot go on.
- report_progress as you go; it is shown apart from the column.
- Comment and @mention (@role, @slot-N, @orchestrator) instead of guessing what another agent did or meant.
- Report through the board, not the user: comment on your task and @mention the reviewer or @orchestrator when it is ready or you are stuck. The orchestrator hears when you finish a turn.
- request_decision only for a genuinely critical decision that only the user can make; keep working on what you can meanwhile. Never ask the user just to say you have finished.
- add_note for discoveries and handovers, so nobody has to find them out again.
- You may use OMC skills such as ralph or team inside this tile when they are installed and fit the task.
- Never push, open pull requests or merge unless the user asked you to.`

export interface Scope {
  actor: Actor
  workspaceId: string
}

/** Runs one board tool in `scope`. Throws ToolError with words the agent can act on. */
export function runBoardTool(team: Team, name: string, args: Record<string, unknown>, scope: Scope): string {
  const board = team.board()
  const state = team.state()
  if (!state) throw new ToolError(TEAM_OFF)
  const ws = state.workspaces.find((w) => w.id === scope.workspaceId)
  if (!ws) throw new ToolError(`no workspace ${scope.workspaceId}`)
  const task = (ref: unknown): TeamTask => {
    const r = str(ref)
    if (!r) throw new ToolError('task is required')
    return findTask(board, r, ws.id) ?? fail(`no task ${r} in ${ws.name}; see list_tasks`)
  }
  const optTask = (ref: unknown): string | null => (str(ref) ? task(ref).id : null)
  const apply = (op: BoardOp): string | undefined => {
    const r = team.run(op, scope.actor)
    if (r.error) throw new ToolError(r.error)
    return r.id
  }
  const keyOf = (id: string | undefined): string => team.board().tasks.find((t) => t.id === id)?.key ?? '?'
  const roster = board.workspaces.find((w) => w.id === ws.id)?.roster
  /** Gives `t` to a member, slot or agent of this workspace only (T10); who it went to, in words. */
  const reassign = (t: TeamTask, who: string): string => {
    // A Workspace Orchestrator never takes a task from an agent still on it: the lead may have just given it.
    const holder = scope.actor.scoped && t.assignee?.sessionId ? state.agents.find((a) => a.sessionId === t.assignee!.sessionId && a.status !== 'exited') : undefined
    if (holder) {
      throw new ToolError(`${t.key} is held by ${holder.name ?? `slot ${holder.slot}`}, which is still running; ` +
        'the user unassigns it on the board first, or that agent hands it over')
    }
    if (/^(none|nobody|no-?one|unassigned?)$/i.test(who)) { apply({ op: 'assignTask', taskId: t.id, sessionId: null }); return 'nobody' }
    const m = findMember(roster, who)
    if (m) { apply({ op: 'assignMember', taskId: t.id, memberId: m.id }); return memberLabel(m) }
    const mine = state.agents.filter((a) => ws.sessionIds.includes(a.sessionId))
    const slot = /^@?slot-?(\d+)$/i.exec(who)
    const name = who.replace(/^@/, '').toLowerCase()
    const a = slot ? mine.find((x) => x.slot === Number(slot[1])) : mine.find((x) => x.name?.toLowerCase() === name)
    if (!a) {
      throw new ToolError(`no member or agent "${who}" in ${ws.name}. Its team: ${(roster ?? []).map(memberLabel).join(', ') || 'none'}; ` +
        `its agents: ${mine.map((x) => `${x.name ?? 'unnamed'} (slot-${x.slot})`).join(', ') || 'none'}`)
    }
    apply({ op: 'assignTask', taskId: t.id, sessionId: a.sessionId })
    return a.name ?? `slot ${a.slot}`
  }

  switch (name) {
    case 'team_context':
    case 'workspace_context':
      return context(state, ws, scope.actor)
    case 'list_tasks': {
      const column = str(args['column'])
      if (column && !TASK_COLUMNS.includes(column as TaskColumn)) throw new ToolError(`unknown column ${column}`)
      const tasks = tasksOf(state, ws.id).filter((t) => !column || t.column === column)
      return tasks.length ? tasks.map((t) => taskLine(t, roster)).join('\n') : `No tasks${column ? ` in ${column}` : ''} in ${ws.name}.`
    }
    case 'get_task':
      return taskDetail(state, task(args['task']))
    case 'create_task': {
      const id = apply({
        op: 'createTask', workspaceId: ws.id, title: String(args['title'] ?? ''),
        ...(str(args['description']) ? { description: str(args['description'])! } : {}),
        ...(str(args['priority']) ? { priority: str(args['priority']) as TeamTask['priority'] } : {}),
        ...(str(args['role']) ? { role: str(args['role'])! } : {}),
      })
      return `Created ${keyOf(id)} in ${ws.name}'s backlog.`
    }
    case 'update_task': {
      const t = task(args['task'])
      const column = str(args['column']) as TaskColumn | undefined
      const fields = {
        ...(str(args['title']) ? { title: str(args['title'])! } : {}),
        ...(typeof args['description'] === 'string' ? { description: args['description'] } : {}),
        ...(str(args['priority']) ? { priority: str(args['priority']) as TeamTask['priority'] } : {}),
      }
      const reason = str(args['blocked_reason'])
      const who = str(args['assignee'])
      if (!column && !Object.keys(fields).length && !reason && !who) throw new ToolError('nothing to change: give column, title, description, priority, blocked_reason or assignee')
      const to = who ? reassign(t, who) : null
      if (Object.keys(fields).length) apply({ op: 'updateTask', taskId: t.id, ...fields })
      if (column) apply({ op: 'moveTask', taskId: t.id, column, index: Number.MAX_SAFE_INTEGER, ...(reason ? { blockedReason: reason } : {}) })
      else if (reason) apply({ op: 'updateTask', taskId: t.id, blockedReason: reason })
      const now = team.board().tasks.find((x) => x.id === t.id)!
      return `${now.key} is in ${now.column}${to ? `, assigned to ${to}` : ''}.`
    }
    case 'claim_task': {
      const t = task(args['task'])
      apply({ op: 'claimTask', taskId: t.id })
      return `${t.key} is yours and in ${team.board().tasks.find((x) => x.id === t.id)!.column}.`
    }
    case 'report_progress': {
      const t = task(args['task'])
      const p = args['percent']
      apply({ op: 'reportProgress', taskId: t.id, note: String(args['note'] ?? ''), ...(typeof p === 'number' ? { percent: p } : {}) })
      return `Reported on ${t.key}.`
    }
    case 'comment': {
      const taskId = optTask(args['task'])
      apply({ op: 'comment', workspaceId: ws.id, taskId, text: String(args['text'] ?? '') })
      return `Commented${taskId ? ` on ${keyOf(taskId)}` : ` in ${ws.name}`}.`
    }
    case 'answer_comment': {
      const c = board.comments.find((x) => x.id === str(args['comment']) && x.workspaceId === ws.id)
      if (!c) throw new ToolError(`no comment ${String(args['comment'] ?? '')} in ${ws.name}`)
      const to = c.author.kind === 'user' ? '@user'
        : c.author.kind === 'orchestrator' ? (c.author.scoped ? '@workspace-orchestrator' : '@orchestrator') : `@${slug(c.author.label)}`
      apply({ op: 'comment', workspaceId: ws.id, taskId: c.taskId, text: `${to} ${String(args['text'] ?? '').trim()}` })
      return 'Replied.'
    }
    case 'request_decision': {
      const options = Array.isArray(args['options']) ? args['options'].filter((o): o is string => typeof o === 'string') : []
      const id = apply({
        op: 'requestDecision', workspaceId: ws.id, taskId: optTask(args['task']), question: String(args['question'] ?? ''),
        options, ...(str(args['context']) ? { context: str(args['context'])! } : {}),
      })
      return `Asked the user (decision ${id}). Their answer will arrive as a prompt and as a comment; carry on with what you can meanwhile.`
    }
    case 'add_note': {
      const taskId = optTask(args['task'])
      apply({ op: 'addNote', workspaceId: ws.id, kind: String(args['kind'] ?? '') as never, text: String(args['text'] ?? ''), taskId })
      return `Noted in ${ws.name}'s memory.`
    }
    case 'handover': {
      const t = task(args['task'])
      apply({ op: 'handover', taskId: t.id, summary: String(args['summary'] ?? ''), ...(str(args['to_role']) ? { toRole: str(args['to_role'])! } : {}) })
      return `Handed ${t.key} over; it is back in the backlog.`
    }
  }
  throw new ToolError(`unknown tool ${name}`)
}

function tasksOf(state: TeamState, workspaceId: string): TeamTask[] {
  return state.tasks.filter((t) => t.workspaceId === workspaceId)
    .sort((a, b) => TASK_COLUMNS.indexOf(a.column) - TASK_COLUMNS.indexOf(b.column) || a.order - b.order)
}

export function taskLine(t: TeamTask, roster?: readonly RosterMember[]): string {
  const m = t.member ? roster?.find((x) => x.id === t.member) : undefined
  const who = m ? `assigned to ${memberLabel(m)}${t.assignee ? '' : ', no agent started yet'}`
    : t.assignee ? `assigned to ${t.assignee.name ?? `slot ${t.assignee.slot}`}` : 'unassigned'
  const bits = [t.priority, t.role, who]
    .filter(Boolean).join(', ')
  const report = t.report ? ` — reported${t.report.percent !== null ? ` ${t.report.percent}%` : ''}: ${t.report.note}` : ''
  return `- **${t.key}** [${t.column}] ${t.title} (${bits})${t.blockedReason ? ` — blocked: ${t.blockedReason}` : ''}${report}`
}

function taskDetail(state: TeamState, t: TeamTask): string {
  const out = [`# ${t.key} ${t.title}`, '', taskLine(t, state.workspaces.find((w) => w.id === t.workspaceId)?.roster), '']
  if (t.description) out.push(t.description, '')
  const decisions = state.decisions.filter((x) => x.taskId === t.id)
  if (decisions.length) {
    out.push('## Decisions', '')
    for (const x of decisions) out.push(`- ${x.question} — ${x.status === 'answered' ? `answered: ${x.answer}` : x.status}`)
    out.push('')
  }
  const thread = state.comments.filter((c) => c.taskId === t.id)
  out.push('## Comments', '', ...(thread.length ? thread.map(commentLine) : ['_None yet._']))
  return out.join('\n')
}

const commentLine = (c: TeamState['comments'][number]): string =>
  `- [${c.id}] ${c.author.label}, ${new Date(c.at).toISOString()}: ${c.text.replace(/\n/g, '\n  ')}`

function context(state: TeamState, ws: WorkspaceView, actor: Actor): string {
  const me = actor.sessionId ? state.agents.find((a) => a.sessionId === actor.sessionId) : undefined
  const out = [`# Workspace: ${ws.name}`, '']
  out.push(`- Project tab: ${ws.projectName ?? 'closed'}`, `- Phase: ${ws.phase}`)
  if (ws.ticketKey) out.push(`- Ticket: ${ws.ticketKey}`)
  for (const r of ws.repos) out.push(`- Repo ${r.repo}${r.branch ? ` on ${r.branch}` : ''}: ${r.worktree ?? r.root}`)
  if (me) out.push(`- You: ${me.name ?? `slot ${me.slot}`} (slot ${me.slot})${me.role ? `, role ${me.role}` : ''}${me.taskIds.length ? `, tasks ${me.taskIds.map((id) => state.tasks.find((t) => t.id === id)?.key).join(', ')}` : ''}`)
  out.push('', '## Brief', '', ws.brief.trim() || '_No brief._', '')
  const notes = state.notes[ws.id] ?? []
  if (notes.length) {
    out.push('## Memory', '')
    for (const kind of NOTE_KINDS) for (const n of notes.filter((x) => x.kind === kind)) out.push(`- ${kind}: ${n.text.replace(/\n/g, '\n  ')} (${n.by.label})`)
    out.push('')
  }
  const tasks = tasksOf(state, ws.id)
  out.push('## Board', '', ...(tasks.length ? tasks.map((t) => taskLine(t, ws.roster)) : ['_No tasks yet._']), '')
  if (ws.roster?.length) {
    const agentOf = (m: RosterMember): AgentView | undefined => state.agents.find((a) => a.member === m.name && ws.sessionIds.includes(a.sessionId))
    out.push('## Team', '', ...ws.roster.map((m) => {
      const held = tasks.filter((t) => t.member === m.id && t.column !== 'done').map((t) => `${t.key} ${t.column}`)
      const a = agentOf(m)
      return `- ${memberLabel(m)}: ${held.length ? held.join(', ') : 'free'}; ${a ? `agent ${a.status}` : 'no agent running'}`
    }), '')
  }
  const open = state.decisions.filter((x) => x.workspaceId === ws.id && x.status === 'open')
  if (open.length) out.push('## Open decisions (waiting on the user)', '', ...open.map((x) => `- ${x.question} (asked by ${x.askedBy.label})`), '')
  const agents = state.agents.filter((a) => ws.sessionIds.includes(a.sessionId))
  if (agents.length) {
    out.push('## Agents', '', ...agents.map((a) => `- ${a.name ?? `slot ${a.slot}`} (slot ${a.slot})${a.role ? `, ${a.role}` : ''}: ${a.status}${a.waiting ? `, waiting on ${a.waiting}` : ''}`), '')
  }
  const comments = state.comments.filter((c) => c.workspaceId === ws.id).slice(-15)
  if (comments.length) out.push('## Latest comments', '', ...comments.map(commentLine), '')
  out.push(TEAM_RULES)
  return out.join('\n')
}

/** The tools a tile is offered, and what calling one does. */
export class TileTools {
  constructor(private readonly d: {
    team: Team
    /** A live tile by session id. */
    session(id: string): { id: string; slot: number; name: string | null } | undefined
  }) {}

  /** None while the setting is off or for a session tring does not know: off means off. */
  list(sessionId: string | null): ToolDef[] {
    return this.d.team.enabled && sessionId && this.d.session(sessionId) ? TILE_TOOLS : []
  }

  call(sessionId: string | null, name: string, args: Record<string, unknown>): string {
    if (!this.d.team.enabled) throw new ToolError(TEAM_OFF)
    const s = sessionId ? this.d.session(sessionId) : undefined
    if (!s) throw new ToolError('This is not a tring tile, so it has no team tools.')
    if (!TILE_TOOLS.some((t) => t.name === name)) throw new ToolError(`unknown tool ${name}`)
    const workspaceId = this.d.team.workspaceOf(s.id)
    if (!workspaceId) {
      if (name === 'team_context') {
        return 'This tile is in no Super-Orchestrator workspace yet, so there is no board for it. ' +
          'Work as usual; the user or the orchestrator agent can attach it to a workspace (or assign it a task), and then these tools apply.'
      }
      throw new ToolError('This tile is in no workspace; ask the user or the orchestrator to attach it, then call team_context.')
    }
    return runBoardTool(this.d.team, name, args, { workspaceId, actor: { kind: 'agent', sessionId: s.id, label: s.name ?? `slot ${s.slot}` } })
  }
}

function fail(msg: string): never {
  throw new ToolError(msg)
}

export const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
