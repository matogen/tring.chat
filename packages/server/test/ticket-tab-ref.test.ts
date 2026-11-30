import { describe, it, expect } from 'vitest'
import type { ProjectInfo, SessionStatus } from '@tring/shared/protocol'
import { OrchestratorTools, TAB_NAME_MAX, type ToolDeps, type ToolSession } from '../src/orchestrator-tools.ts'
import { ticketTabName } from '../src/workflow/runner.ts'

const TITLE = 'Implement Device Driver Monitoring (System Health and Alerting)'

describe('a ticket tab\'s name', () => {
  it('is cut at a word, within the limit, with nothing dangling', () => {
    const name = ticketTabName('CHV-2864', TITLE, [])
    expect(name).toBe('CHV-2864 Implement Device Driver Monitoring')
    expect(name.length).toBeLessThanOrEqual(TAB_NAME_MAX)
    expect(ticketTabName('CHV-1', 'Fix it', [])).toBe('CHV-1 Fix it')
  })

  it('has no "/", which splits a tile ref, and no run of spaces', () => {
    expect(ticketTabName('CHV-7', 'Move  reports/exports to the API', [])).toBe('CHV-7 Move reports-exports to the API')
  })

  it('never splits a character, and keeps the key when the title is one long word', () => {
    const name = ticketTabName('CHV-8', 'x'.repeat(30) + '😀'.repeat(20), [])
    expect(name.length).toBeLessThanOrEqual(TAB_NAME_MAX)
    expect(name).toMatch(/^CHV-8 /)
    expect(name).not.toMatch(/[\uD800-\uDBFF]$/)
  })

  it('is told apart from a tab that already has it', () => {
    const first = ticketTabName('CHV-2864', TITLE, [])
    expect(ticketTabName('CHV-2864', TITLE, ['GENERAL', first.toUpperCase()])).toBe(`${first} 2`)
    expect(ticketTabName('CHV-2864', TITLE, [first, `${first} 2`])).toBe(`${first} 3`)
  })
})

describe('a ticket tab\'s tiles, to the orchestrator', () => {
  const tab = ticketTabName('CHV-2864', TITLE, [])
  const planner: ToolSession = {
    id: 'planner', projectId: 'tab', slot: 1, name: 'CHV-2864 planner', title: null, cwd: '/repo', agentCwd: null,
    transcript: null, command: null, claude: null, lastMessage: null, stoppedAt: 0, promptedAt: 0,
    tracker: { status: 'busy' as SessionStatus }, recentText: () => 'planning', write: () => {}, prompted: () => {},
  }
  const projects: ProjectInfo[] = [
    { id: 'general', name: 'GENERAL', root: '/home', sessions: [] },
    {
      id: 'tab', name: tab, root: '/repo',
      sessions: [{ id: 'planner', projectId: 'tab', slot: 1, name: planner.name, title: null, cwd: '/repo', command: null, color: null, status: 'busy', since: 0, exitCode: null }],
    },
  ]
  const deps: ToolDeps = {
    pm: {
      list: () => projects,
      activeProjectId: 'general',
      findSession: (id) => (id === 'planner' ? planner : undefined),
      findProject: (ref) => projects.find((p) => p.id === ref || p.name.toLowerCase() === ref.trim().toLowerCase()),
      create: () => null,
    },
    inbox: { list: () => [] },
    git: {
      place: async () => null, rootOf: async () => null, worktrees: async () => [], branchExists: async () => false,
      checkBranch: async () => null, addWorktree: async () => null,
    },
    transcripts: { read: async () => null, find: async () => null },
    workflow: {
      enabled: () => true, ticketOf: () => 'CHV-2864',
      projectOf: (ref) => (['chv-2864', 'chv-2864-1'].includes(ref.toLowerCase()) ? 'tab' : null),
      startTicket: async () => '', listTickets: () => '', ticketStatus: () => '', ticketAction: async () => '',
    },
  }
  const tools = new OrchestratorTools(deps)

  it('lists the tab, and its refs read back', async () => {
    const listed = JSON.parse(await tools.call('list_sessions', {})) as { projects: Array<{ project: string; sessions: Array<{ ref: string }> }> }
    const ref = listed.projects.find((p) => p.project === tab)!.sessions[0]!.ref
    expect(ref).toBe(`${tab}/1`)
    expect(tools.resolve(ref)).toBe(planner)
  })

  it('reads the tab by the ticket key, the untruncated title, a cut one, or another case', () => {
    for (const ref of ['CHV-2864/1', 'chv-2864-1/1', `CHV-2864 ${TITLE}/1`, 'CHV-2864 Implement Device Driver Monitoring (Syst/1',
      'CHV-2864 Implement Device Driver/1', ` ${tab.toUpperCase()} /1`]) {
      expect(tools.resolve(ref), ref).toBe(planner)
    }
  })

  it('does not guess between projects, or from a scrap of a name', () => {
    expect(() => tools.resolve('CHV/1')).toThrow(/no project CHV/)
    expect(() => tools.resolve('GENERAL and more/1')).toThrow(/no project/)
  })
})
