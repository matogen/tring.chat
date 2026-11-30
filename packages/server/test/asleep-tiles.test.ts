import { describe, it, expect, afterEach } from 'vitest'
import { mkdtemp, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { ProjectInfo, SessionStatus } from '@tring/shared/protocol'
import { ProjectManager } from '../src/project-manager.ts'
import { OrchestratorTools, type AsleepTile, type ToolDeps, type ToolSession } from '../src/orchestrator-tools.ts'

const opened: ProjectManager[] = []
afterEach(async () => { for (const pm of opened.splice(0)) await pm.dispose() })

describe('a project restored but not opened since the restart', () => {
  it('reports its tiles as asleep without spawning them, and none once it has opened', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tring-asleep-'))
    const statePath = path.join(dir, 'projects.json')
    await writeFile(statePath, JSON.stringify({
      version: 1, activeProjectId: 'empty',
      projects: [
        { id: 'empty', name: 'EMPTY', root: dir, sessions: [] },
        { id: 'general', name: 'GENERAL', root: dir, sessions: [
          { slot: 4, name: 'TRING CARDS PERSIST', cwd: dir, command: null, claude: { id: 'c0b32700-a252-4b07-97ba-e80678689a86', cwd: dir } },
        ] },
      ],
    }), 'utf8')
    const pm = await ProjectManager.open({ url: 'http://127.0.0.1:0', scrollback: 50, idleMs: 200, statePath })
    opened.push(pm)
    expect(pm.list().find((p) => p.id === 'general')!.sessions).toEqual([])
    expect(pm.asleep('general')).toEqual([expect.objectContaining({ slot: 4, name: 'TRING CARDS PERSIST', claude: expect.objectContaining({ id: 'c0b32700-a252-4b07-97ba-e80678689a86' }) })])
    expect(pm.managerFor('general')).toBeNull()
    expect(pm.asleep('empty')).toEqual([])
  })
})

describe('the orchestrator and asleep tiles', () => {
  let asleep: AsleepTile[]
  let live: ToolSession[]
  let ensured: string[]
  const liveTile = (slot: number): ToolSession => ({
    id: `live${slot}`, projectId: 'general', slot, name: 'TRING CARDS PERSIST', title: null, cwd: '/repo', agentCwd: null,
    transcript: null, command: null, claude: { id: 'conv-4', cwd: '/repo' }, lastMessage: null, stoppedAt: 0, promptedAt: 0,
    tracker: { status: 'idle' as SessionStatus }, recentText: () => '> ', write: () => {}, prompted: () => {},
  })
  const projects = (): ProjectInfo[] => [{
    id: 'general', name: 'GENERAL', root: '/repo',
    sessions: live.map((s) => ({ id: s.id, projectId: 'general', slot: s.slot, name: s.name, title: null, cwd: s.cwd, command: null, color: null, status: 'idle', since: 0, exitCode: null })),
  }]
  const tools = (): OrchestratorTools => {
    asleep = [{ slot: 4, name: 'TRING CARDS PERSIST', cwd: '/repo', command: null, claude: { id: 'conv-4', cwd: '/repo' } }]
    live = []
    ensured = []
    const deps: ToolDeps = {
      pm: {
        list: projects, activeProjectId: null,
        findSession: (id) => live.find((s) => s.id === id),
        findProject: (ref) => projects().find((p) => p.id === ref || p.name.toLowerCase() === ref.toLowerCase()),
        create: () => null,
        asleep: () => (live.length ? [] : asleep),
        ensure: (id) => { ensured.push(id); live = asleep.map((a) => liveTile(a.slot)) },
      },
      inbox: { list: () => [] },
      git: {
        place: async () => null, rootOf: async () => null, worktrees: async () => [], branchExists: async () => false,
        checkBranch: async () => null, addWorktree: async () => null,
      },
      transcripts: {
        find: async (id) => (id === 'conv-4' ? '/t/conv-4.jsonl' : null),
        read: async () => ({ title: 'Persist orchestrator cards across restarts', turns: [{ role: 'user', text: 'make the cards survive a tring restart', at: null }] }) as never,
      },
    }
    return new OrchestratorTools(deps)
  }

  it('lists them, with what their conversation was, instead of an empty project', async () => {
    const out = JSON.parse(await tools().call('list_sessions', {})) as { projects: Array<{ sessions: Array<Record<string, unknown>> }> }
    expect(out.projects[0]!.sessions).toEqual([expect.objectContaining({ ref: 'GENERAL/4', slot: 4, status: expect.stringMatching(/^asleep/), agent: 'claude' })])
    expect(JSON.stringify(out)).toContain('Persist orchestrator cards')
    expect(ensured).toEqual([])
  })

  it('finds their work by topic, without starting them', async () => {
    const t = tools()
    expect(await t.call('find_work', { query: 'cards survive restart' })).toMatch(/GENERAL\/4 \(TRING CARDS PERSIST\) — asleep/)
    expect(ensured).toEqual([])
  })

  it('starts the project when one of its tiles is addressed, and reads the live tile', async () => {
    const t = tools()
    expect(t.resolve('GENERAL/4').id).toBe('live4')
    expect(ensured).toEqual(['general'])
  })
})
