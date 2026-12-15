import { readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import {
  NOTE_KINDS, TASK_COLUMNS,
  type ActivityEvent, type NoteKind, type TaskColumn, type TeamComment, type TeamDecision, type TeamTask, type Workspace, type WorkspaceNote,
} from '@tring/shared/team'
import { writeAtomic } from '../card-store.ts'
import { ACTIVITY_CAP, emptyBoard, type BoardState } from './board.ts'
import { withRosters } from './roster.ts'

/**
 * The board, kept in `<configDir>/team.json`, and each stored workspace's
 * memory rendered to `<configDir>/workspaces/<id>/CONTEXT.md` — outside every
 * repository, so an agent can read it as a file and nothing gets committed.
 *
 * Writes are chained and coalesced: a burst of changes writes the latest
 * state once more after the write in flight, never out of order.
 */

interface TeamFile extends BoardState {
  version: 1
}

export class TeamStore {
  private state: BoardState = emptyBoard()
  private last: string | null = null
  private contexts = new Map<string, string>()
  private dirty = false
  private writing: Promise<void> | null = null

  constructor(
    private readonly file: string,
    /** `<configDir>/workspaces`. */
    private readonly contextDir: string,
  ) {}

  /** What was saved, checked rather than trusted. Empty on a first run. */
  async load(): Promise<BoardState> {
    let parsed: Partial<TeamFile> | null = null
    let text: string | null = null
    try {
      text = await readFile(this.file, 'utf8')
    } catch {
      // No file yet: an empty board.
    }
    if (text !== null) {
      try {
        parsed = JSON.parse(text) as Partial<TeamFile>
      } catch {
        parsed = null
      }
      // A board tring cannot read is moved aside, not overwritten by the next save.
      if (parsed?.version !== 1) await this.keepUnreadable()
    }
    const arr = <T>(v: unknown): T[] => Array.isArray(v) ? v as T[] : []
    // A team workspace saved before rosters gets one, from the agents it has (roster.ts).
    this.state = withRosters(parsed?.version === 1 ? {
      workspaces: arr<Workspace>(parsed.workspaces).filter((w) => typeof w?.id === 'string' && typeof w.name === 'string'),
      tasks: arr<TeamTask>(parsed.tasks).filter((t) => typeof t?.id === 'string' && typeof t.workspaceId === 'string' && TASK_COLUMNS.includes(t.column)),
      comments: arr<TeamComment>(parsed.comments),
      decisions: arr<TeamDecision>(parsed.decisions).filter((x) => typeof x?.id === 'string'),
      notes: parsed.notes && typeof parsed.notes === 'object' && !Array.isArray(parsed.notes) ? parsed.notes : {},
      activity: arr<ActivityEvent>(parsed.activity).slice(0, ACTIVITY_CAP),
    } : emptyBoard())
    this.last = serialize(this.state)
    return this.state
  }

  get(): BoardState {
    return this.state
  }

  /** The new board; written soon, with every changed CONTEXT.md. */
  set(state: BoardState): void {
    this.state = { ...state, activity: state.activity.slice(0, ACTIVITY_CAP) }
    this.dirty = true
    this.writing ??= this.drain()
  }

  /** Resolves once everything set so far is on disk. */
  async flush(): Promise<void> {
    while (this.writing) await this.writing
  }

  private async keepUnreadable(): Promise<void> {
    const aside = `${this.file}.unreadable-${Date.now()}`
    await rename(this.file, aside).then(
      () => console.warn(`tring: ${this.file} could not be read; kept as ${aside}, starting an empty board`),
      (err: Error) => console.warn(`tring: ${this.file} could not be read or moved aside:`, err.message),
    )
  }

  private async drain(): Promise<void> {
    try {
      while (this.dirty) {
        this.dirty = false
        const state = this.state
        const text = serialize(state)
        if (text !== this.last) {
          this.last = text
          await writeAtomic(this.file, text).catch((err: Error) => console.warn('tring: saving the team board:', err.message))
        }
        await this.writeContexts(state).catch((err: Error) => console.warn('tring: writing workspace CONTEXT.md:', err.message))
      }
    } finally {
      this.writing = null
    }
  }

  private async writeContexts(state: BoardState): Promise<void> {
    const live = new Set<string>()
    for (const w of state.workspaces) {
      if (!safeId(w.id)) continue
      live.add(w.id)
      const md = renderContext(w, state.notes[w.id] ?? [], state.tasks.filter((t) => t.workspaceId === w.id), state.decisions.filter((x) => x.workspaceId === w.id))
      if (this.contexts.get(w.id) === md) continue
      await writeAtomic(path.join(this.contextDir, w.id, 'CONTEXT.md'), md)
      this.contexts.set(w.id, md)
    }
    for (const id of [...this.contexts.keys()]) {
      if (live.has(id)) continue
      this.contexts.delete(id)
      await rm(path.join(this.contextDir, id), { recursive: true, force: true })
    }
  }
}

function serialize(state: BoardState): string {
  return JSON.stringify({ version: 1, ...state } satisfies TeamFile, null, 2) + '\n'
}

/** A workspace id that is safe as one directory name. */
function safeId(id: string): boolean {
  return /^[A-Za-z0-9_-]{1,80}$/.test(id)
}

const NOTE_HEADINGS: Record<NoteKind, string> = {
  requirement: 'Requirements', plan: 'Plan', decision: 'Decisions', discovery: 'Discoveries', handover: 'Handovers', note: 'Notes',
}

const COLUMN_HEADINGS: Record<TaskColumn, string> = {
  backlog: 'Backlog', 'in-progress': 'In progress', review: 'Review', done: 'Done', blocked: 'Blocked',
}

/** A workspace's memory as markdown: brief, notes by kind, answered decisions, tasks by column. */
export function renderContext(w: Workspace, notes: WorkspaceNote[], tasks: TeamTask[], decisions: TeamDecision[] = []): string {
  const out: string[] = [`# ${w.name}`, '']
  const meta = [
    w.ticketKey ? `Ticket: ${w.ticketKey}` : null,
    `Phase: ${w.phase}`,
    ...w.repos.map((r) => `Repo: ${r.repo}${r.branch ? ` on ${r.branch}` : ''}${r.worktree ? ` (worktree ${r.worktree})` : ` (${r.root})`}`),
  ].filter((x): x is string => !!x)
  out.push(...meta.map((m) => `- ${m}`), '')
  out.push('## Brief', '', w.brief.trim() || '_No brief yet._', '')
  for (const kind of NOTE_KINDS) {
    const mine = notes.filter((n) => n.kind === kind)
    if (!mine.length) continue
    out.push(`## ${NOTE_HEADINGS[kind]}`, '')
    for (const n of mine) out.push(`- ${n.text.trim().replace(/\n/g, '\n  ')} — ${n.by.label}, ${new Date(n.at).toISOString()}`)
    out.push('')
  }
  const answered = decisions.filter((x) => x.status === 'answered')
  if (answered.length) {
    out.push('## Answered decisions', '')
    for (const x of answered) out.push(`- ${x.question.trim()} → ${x.answer ?? ''}`)
    out.push('')
  }
  out.push('## Tasks', '')
  for (const column of TASK_COLUMNS) {
    const mine = tasks.filter((t) => t.column === column).sort((a, b) => a.order - b.order)
    if (!mine.length) continue
    out.push(`### ${COLUMN_HEADINGS[column]}`, '')
    for (const t of mine) {
      const bits = [t.priority, t.role, t.assignee ? `assigned to ${t.assignee.name ?? `slot ${t.assignee.slot}`}` : null].filter(Boolean)
      out.push(`- **${t.key}** ${t.title} (${bits.join(', ')})${t.blockedReason ? ` — blocked: ${t.blockedReason}` : ''}`)
    }
    out.push('')
  }
  if (!tasks.length) out.push('_No tasks yet._', '')
  return out.join('\n')
}
