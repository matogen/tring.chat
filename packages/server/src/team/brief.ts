/**
 * What an agent the orchestrator assigns a task to is told first (spec §6):
 * where it is, what the ticket is, its task, its role's duties, and how the
 * team works. Pure, so the words can be read and tested on their own.
 */

export interface BriefInput {
  workspace: string
  ticketKey: string | null
  /** The workspace brief: the ticket's text, or what the user asked for. */
  brief: string
  task: { key: string; title: string; description: string }
  role: string | null
  /** Where it works: the repo's worktree. */
  dir: string
  branch: string | null
  /** The orchestrator's own words for this agent. */
  extra: string | null
  /** The roster member it is, when it is one ("Maya"). */
  member?: string | null
}

/** Each suggested role's duties, in a line. Any other role gets none and works from its task. */
export const ROLE_DUTIES: Record<string, string> = {
  architect: 'Settle the design before code: modules, interfaces and data shapes; write them down as plan notes for the others.',
  researcher: 'Find out what the team needs to know (code paths, APIs, constraints) and record it as discovery notes.',
  developer: 'Implement your task with tests, in small commits on the workspace branch.',
  tester: 'Write and run the tests that prove the work; report failures as comments on the task they belong to.',
  'code-reviewer': 'Review the changes for correctness and simplicity; comment findings on the task, @mentioning its assignee.',
  'security-reviewer': 'Review the changes for security problems; comment findings on the task, @mentioning its assignee.',
}

export function roleBrief(b: BriefInput): string {
  const duties = b.role ? ROLE_DUTIES[b.role] : undefined
  const lines = [
    `You are ${b.member ? `${b.member}, ` : ''}the ${b.role ?? 'agent'} on ${b.task.key} in the tring workspace "${b.workspace}"${b.ticketKey ? ` (ticket ${b.ticketKey})` : ''}.`,
    `You work in ${b.dir}${b.branch ? ` on the branch ${b.branch}` : ''}, shared with the other agents of this repository.`,
    '',
    `Your task: ${b.task.key} ${b.task.title}`,
    ...(b.task.description.trim() ? ['', b.task.description.trim()] : []),
    ...(duties ? ['', `Your role: ${duties}`] : []),
    ...(b.brief.trim() ? ['', 'The ticket:', '', b.brief.trim()] : []),
    ...(b.extra?.trim() ? ['', b.extra.trim()] : []),
    '',
    'How to work, with the tring-team tools:',
    '- Call team_context first: the brief, the memory notes, the board and the latest comments.',
    `- Keep ${b.task.key}'s column true (in-progress, review, done, or blocked with a reason) and report_progress as you go.`,
    '- Comment and @mention (@role, @slot-N, @orchestrator) instead of guessing what another agent did or meant.',
    '- Report through the board, not the user: comment on your task and @mention the reviewer or @orchestrator when it is ready or you are stuck. The orchestrator hears when you finish a turn.',
    '- request_decision only for a genuinely critical decision that only the user can make, and keep working on what you can meanwhile. Never ask the user just to say you have finished.',
    '- add_note for discoveries, and handover when you pass the task on.',
    '- Use OMC skills such as ralph or team inside this tile when they are installed and fit the task.',
    '- Never push, open pull requests or merge unless the user asked you to.',
  ]
  return lines.join('\n')
}
