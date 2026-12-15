import { open, stat } from 'node:fs/promises'
import type { InboxItem, SessionInfo } from '@tring/shared/protocol'
import type { AgentView, TeamDecision, TeamTask, Workspace } from '@tring/shared/team'
import { memberOfTile } from './roster.ts'

/**
 * What the running system says about each tile (spec §4): reported, never
 * managed. Built from the session, its open cards and decisions, its exit
 * code or last tool failure, its transcript's model, and the board's word on
 * its role and tasks. Nothing is guessed: an unknown model is null.
 */

export interface AgentInput {
  info: SessionInfo
  projectName: string
  /** A Claude Code conversation runs in it (SessionStart seen). */
  claude: boolean
  /** That conversation's id. */
  claudeId: string | null
  promptedAt: number
  stoppedAt: number
  /** The last PostToolUseFailure's error text, cleared on the next good tool call or prompt. */
  lastError: string | null
  /** Where the agent works: its hook cwd, else the shell's. */
  cwd: string
  repo: string | null
  branch: string | null
  /** From its transcript; null when unknown. */
  model: string | null
}

export interface BoardFacts {
  /** The workspace each live tile is in, by session id. */
  workspaceOf: Map<string, Workspace>
  tasks: TeamTask[]
  decisions: TeamDecision[]
}

/** The cards that say a tile waits on you; a ticket's or a plan's belong to no tile. */
const WAITING = new Set(['permission', 'question', 'reply'])

export function agentViews(sessions: AgentInput[], cards: InboxItem[], board: BoardFacts): AgentView[] {
  return sessions.map((s) => {
    const { info } = s
    const waits: Array<{ kind: AgentView['waiting']; at: number }> = [
      ...cards.filter((c) => c.sessionId === info.id && WAITING.has(c.kind)).map((c) => ({ kind: c.kind as AgentView['waiting'], at: c.createdAt })),
      ...board.decisions.filter((x) => x.status === 'open' && x.askedBy.sessionId === info.id).map((x) => ({ kind: 'decision' as const, at: x.createdAt })),
    ].sort((a, b) => a.at - b.at)
    const w = board.workspaceOf.get(info.id) ?? null
    // The same tab and slot is not enough: a new tile there is not the one the task was given to.
    const mine = board.tasks.filter((t) => t.assignee && t.assignee.projectId === info.projectId && t.assignee.slot === info.slot &&
      (t.assignee.sessionId === info.id || (!!t.assignee.claude && t.assignee.claude === s.claudeId)))
    const role = w?.roles[`${info.projectId}:${info.slot}`] ?? mine.find((t) => t.role)?.role ?? null
    // Only a real exit is an error: a failed tool call leaves the agent alive at its prompt.
    const error = info.status === 'exited' && info.exitCode !== null && info.exitCode !== 0 ? `exited with code ${info.exitCode}` : null
    return {
      sessionId: info.id,
      projectId: info.projectId,
      projectName: s.projectName,
      slot: info.slot,
      name: info.name,
      claude: s.claude,
      status: info.status,
      parked: info.parked === true,
      exitCode: info.exitCode,
      model: s.model,
      role,
      workspaceId: w?.id ?? null,
      taskIds: mine.map((t) => t.id),
      repo: s.repo,
      branch: s.branch,
      cwd: s.cwd,
      lastActivityAt: Math.max(s.promptedAt, s.stoppedAt, info.since),
      waiting: waits[0]?.kind ?? null,
      openCards: waits.length,
      error,
      note: info.status === 'exited' ? null : s.lastError,
      member: (w ? memberOfTile(w.roster, { projectId: info.projectId, slot: info.slot, sessionId: info.id, claude: s.claudeId }) : undefined)?.name ?? null,
    }
  })
}

/** How much of a transcript's end is read for its model: a few turns. */
const TAIL_BYTES = 256 * 1024

const models = new Map<string, { key: string; model: string | null }>()

/**
 * The model of a transcript's last assistant message (`message.model`), read
 * once per change of the file. Null when there is none or it cannot be read;
 * Claude Code's own `<synthetic>` messages say nothing about the model.
 */
export async function transcriptModel(file: string): Promise<string | null> {
  let info
  try { info = await stat(file) } catch { return null }
  const key = `${info.size}:${info.mtimeMs}`
  const hit = models.get(file)
  if (hit?.key === key) return hit.model
  let model: string | null = null
  try {
    const fh = await open(file, 'r')
    try {
      const len = Math.min(TAIL_BYTES, info.size)
      const buf = Buffer.alloc(len)
      await fh.read(buf, 0, len, info.size - len)
      model = lastModel(buf.toString('utf8').split('\n'))
    } finally {
      await fh.close()
    }
  } catch {
    return null
  }
  models.set(file, { key, model })
  if (models.size > 64) models.delete(models.keys().next().value!)
  return model
}

/** The newest assistant line's model among transcript lines; unparseable lines are skipped. */
export function lastModel(lines: string[]): string | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim()
    if (!line.includes('"assistant"')) continue
    try {
      const v = JSON.parse(line) as { type?: unknown; message?: { model?: unknown } }
      const m = v.message?.model
      if (v.type === 'assistant' && typeof m === 'string' && m && !m.startsWith('<')) return m
    } catch {
      // The line the read started in the middle of.
    }
  }
  return null
}
