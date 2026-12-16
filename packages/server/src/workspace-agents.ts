import { rm } from 'node:fs/promises'
import path from 'node:path'
import type { WorkspaceAgentInfo } from '@tring/shared/protocol'
import { OrchestratorAgent, type AgentOptions } from './orchestrator-agent.ts'
import type { Session } from './session.ts'

/**
 * The Workspace Orchestrators: one Claude Code conversation per workspace,
 * behind the workspace's "Workspace Orchestrator" tab in the command centre.
 * The user talks to it about that workspace alone (add a small task, comment,
 * @mention, reassign, "how is the team doing?") without bothering the
 * Super-Orchestrator.
 *
 * Each is an OrchestratorAgent with a `scope`: its relay passes
 * `--workspace <id>`, and the daemon then offers and runs only that
 * workspace's tools (orchestrator-tools.ts callScoped, team/orchestrate.ts).
 *
 * It is neither the Super-Orchestrator nor the team lead. The lead is one
 * background conversation for every managed team, fed "[tring team]" news by
 * tring and read by no one; typing the user's words into it would interleave
 * them with that news, and its answers go to Activity, not to a person.
 * Instead the board is the one place both act on: an assignment is refused
 * while the task's agent runs (TeamFlow.assignTask), and this conversation is
 * told to leave assigning to the lead while the lead manages the team.
 *
 * Created the first time its tab opens (`open`), never at startup. Its
 * folder (`<root>/<workspace id>`) keeps the conversation id, so after a
 * restart the tab resumes it (`claude --resume`). Deleting the workspace
 * ends it and removes the folder (`end`), as its agent tiles are closed.
 */

export interface WorkspaceAgentsOptions {
  /** Where each workspace's folder goes: `~/.config/tring/workspace-orchestrators`. */
  root: string
  /** Everything an OrchestratorAgent needs but its folder, state and scope. */
  agent: Omit<AgentOptions, 'dir' | 'statePath' | 'lead' | 'scope' | 'multiPr' | 'superOrchestrator'>
  /** The workspace's name now, for its instructions and tile name; null once it is gone. */
  name: (workspaceId: string) => string | null
  /** The user's orchestrator folder: trusted, so this one is too. */
  trustLike: string
}

/** A workspace id as a folder name: ids are tring's own ("w…"), but nothing outside them is ever a path. */
export function folderOf(workspaceId: string): string | null {
  return /^[A-Za-z0-9_-]{1,80}$/.test(workspaceId) ? workspaceId : null
}

export class WorkspaceAgents {
  private readonly agents = new Map<string, OrchestratorAgent>()
  /**
   * Per workspace, the open, restart or end under way: the next waits for it.
   * Two quick opens make one agent; a delete during a start ends what started;
   * Restart pressed while it opens starts it once more, never twice at once.
   */
  private readonly queue = new Map<string, Promise<unknown>>()

  onChange: (() => void) | null = null
  onData: ((s: Session, data: string) => void) | null = null

  constructor(private readonly opts: WorkspaceAgentsOptions) {}

  private serial<T>(workspaceId: string, job: () => Promise<T>): Promise<T> {
    const run = (this.queue.get(workspaceId) ?? Promise.resolve()).catch(() => null).then(job)
    const tail = run.catch(() => null)
    this.queue.set(workspaceId, tail)
    void tail.then(() => { if (this.queue.get(workspaceId) === tail) this.queue.delete(workspaceId) })
    return run
  }

  /**
   * The workspace's conversation, started (or resumed) if it is not running.
   * Throws, in words for the user, for a workspace that does not exist (or is
   * not one while the Super-Orchestrator is off) and an id that is no folder name.
   */
  open(workspaceId: string): Promise<OrchestratorAgent> {
    return this.serial(workspaceId, () => this.start(workspaceId))
  }

  private async start(workspaceId: string): Promise<OrchestratorAgent> {
    const folder = folderOf(workspaceId)
    if (!folder || this.opts.name(workspaceId) === null) throw new Error('no such workspace (is the Super-Orchestrator on?)')
    let a = this.agents.get(workspaceId)
    if (a?.enabled) return a
    if (!a) {
      const dir = path.join(this.opts.root, folder)
      a = new OrchestratorAgent({
        ...this.opts.agent,
        dir,
        statePath: path.join(dir, 'agent.json'),
        scope: { workspaceId, name: () => this.opts.name(workspaceId) ?? workspaceId, trustLike: this.opts.trustLike },
      })
      a.onChange = () => this.onChange?.()
      a.onData = (s, data) => this.onData?.(s, data)
      this.agents.set(workspaceId, a)
      // A conversation saved before a restart is resumed (its state says on).
      await a.load()
    }
    if (!a.enabled) await a.setEnabled(true)
    this.onChange?.()
    return a
  }

  /** Again: in the same conversation, or a fresh one. Never opened, it is only opened. */
  restart(workspaceId: string, fresh: boolean): Promise<void> {
    return this.serial(workspaceId, async () => {
      const a = this.agents.get(workspaceId)
      if (!a?.enabled) { await this.start(workspaceId); return }
      await a.restart(fresh)
    })
  }

  /** The workspace was deleted: its conversation ends and its folder goes, with its saved conversation id. */
  end(workspaceId: string): Promise<void> {
    // After whatever start is under way, so what it started is ended too.
    return this.serial(workspaceId, async () => {
      const a = this.agents.get(workspaceId)
      this.agents.delete(workspaceId)
      a?.dispose()
      const folder = folderOf(workspaceId)
      if (folder) await rm(path.join(this.opts.root, folder), { recursive: true, force: true }).catch(() => { /* gone already */ })
      this.onChange?.()
    })
  }

  /** Its session while it runs, for deliveries (an answer to its decision, a reply to its comment). */
  agent(workspaceId: string): OrchestratorAgent | undefined {
    return this.agents.get(workspaceId)
  }

  /** A Workspace Orchestrator's session, if `id` is one. */
  find(id: string): Session | undefined {
    for (const a of this.agents.values()) {
      const s = a.find(id)
      if (s) return s
    }
    return undefined
  }

  /** Which workspace's conversation a session is, if it is one. */
  workspaceOf(id: string): string | null {
    for (const [w, a] of this.agents) if (a.find(id)) return w
    return null
  }

  info(): WorkspaceAgentInfo[] {
    return [...this.agents].map(([workspaceId, a]) => ({ workspaceId, ...a.info() }))
  }

  dispose(): void {
    for (const a of this.agents.values()) a.dispose()
  }
}
