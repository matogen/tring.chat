import { describe, it, expect } from 'vitest'
import type { RosterMember } from '@tring/shared/team'
import { DEFAULT_WORKFLOW } from '@tring/shared/workflow'
import { agentRows } from '../src/super/agents-model.ts'
import { assigneeLabel, seats } from '../src/super/roster-model.ts'
import { workflowControls } from '../src/workflow-view.ts'
import { agent, task, workspace } from './super-fixtures.ts'

const tileRef = (slot: number, sessionId: string) => ({ projectId: 'p1', slot, sessionId, claude: null, name: `tile${slot}` })
const roster: RosterMember[] = [
  { id: 'm1', name: 'Maya', role: 'developer', tile: tileRef(1, 'a1') },
  { id: 'm2', name: 'Sipho', role: 'developer', tile: null },
  { id: 'm3', name: 'Lena', role: 'code-reviewer', tile: tileRef(3, 'a3') },
]
const w = workspace({ id: 'w1', roster, sessionIds: ['a1', 'a3'] })

describe('the team on screen (T9)', () => {
  const state = {
    agents: [
      agent({ sessionId: 'a1', slot: 1, status: 'busy', member: 'Maya', name: 'Maya (developer)', workspaceId: 'w1', taskIds: ['t1'] }),
      agent({ sessionId: 'a3', slot: 3, status: 'exited', member: 'Lena', workspaceId: 'w1' }),
    ],
    tasks: [
      task({ id: 't1', key: 'T1', member: 'm1', assignee: tileRef(1, 'a1'), column: 'in-progress' }),
      task({ id: 't2', key: 'T2', member: 'm2', column: 'backlog', order: 1 }),
      task({ id: 't3', key: 'T3', member: 'm1', column: 'done' }),
    ],
    workspaces: [w],
  }

  it('shows each seat with what it runs and its unfinished tasks', () => {
    expect(seats(state, w).map((s) => [s.member.name, s.state, s.tasks])).toEqual([
      ['Maya', 'working', ['T1']], ['Sipho', 'no agent', ['T2']], ['Lena', 'exited', []],
    ])
  })

  it('names a task\'s holder as its member and role, "not started" until its agent runs; a tile otherwise', () => {
    const name = (t: { name: string | null; slot: number }) => t.name ?? `slot ${t.slot}`
    expect(assigneeLabel(state.tasks[0]!, w, name)).toBe('Maya · developer')
    expect(assigneeLabel(state.tasks[1]!, w, name)).toBe('Sipho · developer (not started)')
    expect(assigneeLabel(task({ assignee: tileRef(7, 'x') }), w, name)).toBe('tile7')
    expect(assigneeLabel(task({}), w, name)).toBeNull()
  })

  it('lists a member\'s agent by the member\'s name', () => {
    expect(agentRows(state, w).find((r) => r.sessionId === 'a1')).toMatchObject({ name: 'Maya', tasks: ['T1'] })
  })

  it('offers the team\'s roster setting once the Super-Orchestrator is on', () => {
    expect(workflowControls(DEFAULT_WORKFLOW).some((c) => c.key === 'teamRoster')).toBe(false)
    const c = workflowControls({ ...DEFAULT_WORKFLOW, superOrchestrator: true }).find((x) => x.key === 'teamRoster')!
    expect(c).toMatchObject({ kind: 'text', value: 'developer, developer, code-reviewer, tester', disabled: false })
  })
})
