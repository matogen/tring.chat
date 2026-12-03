import type { ToolDef } from '../orchestrator-tools.ts'

/**
 * The `tring-stack` MCP tools a multi-PR workflow tile gets: what its role
 * may do, and nothing else. Which ticket, role and PR a call is for comes
 * from the tile's own token, never from the arguments.
 */

export type Role = 'planner' | 'coder' | 'reviewer' | 'integrator'

/** Coders, reviewers and integrators: what they learn about the environment outlives them. */
const QUIRK: ToolDef = {
  name: 'record_quirk',
  description: 'Record something about this repo\'s environment that cost you time and that every agent after you should know, e.g. "npm scripts with VAR=x prefixes need Git Bash as the script shell on Windows" or "vitest here needs NODE_PATH set to the main checkout\'s node_modules". It goes into every handoff for this repo. Not for code findings.',
  inputSchema: {
    type: 'object',
    properties: { quirk: { type: 'string', description: 'The quirk and what to do about it, in a sentence or two.' } },
    required: ['quirk'], additionalProperties: false,
  },
}

const COMMON: ToolDef[] = [
  {
    name: 'stack_brief',
    description: 'Your brief and your local ticket: the ticket, your part of the plan, the files you own, the interfaces, your tests and acceptance criteria, and the work log. Read it again whenever you are unsure.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'stack_status',
    description: 'The whole stack: every PR, its repo, branch, status and who owns which files.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
]

const PLANNER: ToolDef[] = [{
  name: 'ask_user',
  description: 'Ask the user one question before you plan: something that would change the plan and that the ticket and the code do not settle (scope, a design decision, an edge case, an ambiguity). It goes on the ticket\'s card as lettered choices with yours recommended. One at a time: after asking, end your turn; the answer is typed to you.',
  inputSchema: {
    type: 'object',
    properties: {
      question: { type: 'string', description: 'One question, plainly put.' },
      why: { type: 'string', description: 'What in the plan turns on it, in a sentence.' },
      choices: {
        type: 'array', minItems: 2, maxItems: 6,
        items: {
          type: 'object',
          properties: { label: { type: 'string' }, note: { type: 'string', description: 'What choosing it means.' } },
          required: ['label'], additionalProperties: false,
        },
      },
      recommended: { type: 'integer', minimum: 0, description: 'The index (from 0) of the choice you recommend.' },
    },
    required: ['question', 'why', 'choices', 'recommended'],
    additionalProperties: false,
  },
}, {
  name: 'submit_plan',
  description: 'Submit the plan. All its problems come back at once if it has any; otherwise it goes to the user to approve.',
  inputSchema: {
    type: 'object',
    properties: {
      plan: {
        type: 'object',
        description: '{ summary, prs: [{ index, repo, below, title, scope, owns, uses, tests: { add, run }, acceptance }], interfaces: [{ name, owner, contract }], shared: [{ repo, path, owner, why }], deployOrder: [repo…] | null, addRepos: [{ path, base, why }], docs: { files: [{ repo, path }] } | { none: "why" }, advice: { recommended: "independent" | "stacked" | "single", factors: [{ factor: "coupling" | "overlap" | "size" | "repos" | "review" | "shipping", note, favours: strategy | null }], means: { independent, stacked, single } } }',
      },
    },
    required: ['plan'],
    additionalProperties: false,
  },
}]

const CODER: ToolDef[] = [
  {
    name: 'report',
    description: 'Tell tring where your PR is. interface_ready: the interfaces you provide are committed. tests_passing / restacked: give the commit sha you ran the tests on and their summary lines (tring checks it is HEAD and nothing is uncommitted). tests_failing: what failed.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['interface_ready', 'tests_passing', 'tests_failing', 'restacked'] },
        sha: { type: 'string', description: 'The commit the tests ran on.' },
        evidence: { type: 'string', description: 'The test commands and their summary lines.' },
      },
      required: ['kind'],
      additionalProperties: false,
    },
  },
  {
    name: 'open_pr',
    description: 'Once you have pushed your branch (only when tring tells you to push): tring opens your draft PR against the branch below, or, after a restack, points the PR you already have at it. You never open or edit PRs yourself.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'The PR title.' },
        body: { type: 'string', description: 'The PR description (Markdown). Say it is part of a stack and what it sits on.' },
      },
      required: ['title', 'body'],
      additionalProperties: false,
    },
  },
  {
    name: 'resolve_finding',
    description: 'After looking into a review finding you were sent: "fixed" (committed), or "declined" with why it is not really an issue.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        outcome: { type: 'string', enum: ['fixed', 'declined'] },
        note: { type: 'string', description: 'What you changed, or why you declined.' },
      },
      required: ['id', 'outcome', 'note'],
      additionalProperties: false,
    },
  },
  {
    name: 'request_change',
    description: 'Ask the PR that owns a file for a change you need there, instead of the user. Its agent makes the change or lets you edit the files (a lease), and its answer is typed to you; when it is not at work, tring lets you edit them at once. Name the files.',
    inputSchema: {
      type: 'object',
      properties: {
        to_pr: { type: 'integer', minimum: 1, description: 'The PR that owns the file(s): the n in <KEY>-n.' },
        what: { type: 'string', description: 'The change you need, and why your PR needs it.' },
        files: { type: 'array', items: { type: 'string' }, description: 'The files, relative to the repo root (e.g. "app.ts").' },
      },
      required: ['to_pr', 'what'],
      additionalProperties: false,
    },
  },
  {
    name: 'answer_request',
    description: 'Answer another PR\'s request_change to you: "done" (you made the change), "lease" (it may edit the files itself, when the change needs code only its branch has), or "decline" (it goes against the plan; the user then decides).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The request id, e.g. "r1".' },
        outcome: { type: 'string', enum: ['done', 'lease', 'decline'] },
        note: { type: 'string', description: 'What you changed, what it may change, or why you decline.' },
      },
      required: ['id', 'outcome', 'note'],
      additionalProperties: false,
    },
  },
  {
    name: 'amend_interface',
    description: 'Ask to change an interface your PR provides. The user decides; every PR that uses it is told.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string' }, contract: { type: 'string' }, why: { type: 'string' } },
      required: ['name', 'contract', 'why'],
      additionalProperties: false,
    },
  },
  {
    name: 'use_worktree',
    description: 'Only when tring could not make your worktree and you made one yourself (git worktree add, on your PR\'s branch): tell tring its path. ' +
      'tring checks it is a worktree of your PR\'s repo on your branch, and from then on lets you edit there. Never use it for another checkout.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'The worktree\'s folder, e.g. C:\\code\\api.worktrees\\CHV-12-3.' } },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'record_decision',
    description: 'Where your brief and the plan are silent, make the most reasonable choice consistent with them, record it here, and carry on. The user checks these when they look over the built work, and asks for a change if they want another.',
    inputSchema: {
      type: 'object',
      properties: {
        decision: { type: 'string', description: 'What you chose, e.g. "Unknown statuses show as Unknown, not hidden".' },
        why: { type: 'string', description: 'Why, in a sentence: what in the plan or the code it follows.' },
      },
      required: ['decision', 'why'],
      additionalProperties: false,
    },
  },
  {
    name: 'reply_review_comment',
    description: 'Answer a reviewer\'s comment on your PR after triaging it (tring sent it to you with its id). fixed: you changed the code (commit and report tests_passing first); give the commit. replied: no change, because it is a false positive or out of scope; say why. ask_user: you cannot call it (a design decision, or you are unsure); ask the user, who decides on a card. tring posts fixed and replied on the PR, marked as written by tring.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'integer', description: 'The comment\'s id, as sent to you (#123 is 123).' },
        outcome: { type: 'string', enum: ['fixed', 'replied', 'ask_user'] },
        text: { type: 'string', description: 'fixed: what changed; replied: why nothing changes, briefly; ask_user: the question for the user.' },
        commit: { type: 'string', description: 'fixed: the commit sha that fixes it.' },
      },
      required: ['id', 'outcome', 'text'],
      additionalProperties: false,
    },
  },
  {
    name: 'blocked',
    description: 'Only when going on would be destructive or wasted: a conflict in a file you do not own, something broken outside your PR, a plan that cannot work as written. It stops your PR and goes to the user on the ticket\'s card; their answer is typed back to you. A question the brief leaves open is not this: decide it and call record_decision. Nor is a file another PR owns: ask that PR with request_change.',
    inputSchema: {
      type: 'object',
      properties: { reason: { type: 'string', description: 'What stops you, and what you need to go on.' } },
      required: ['reason'],
      additionalProperties: false,
    },
  },
]

const REVIEWER: ToolDef[] = [{
  name: 'submit_review',
  description: 'Your review: every finding (high and medium hold the PR; low and nit do not), whether the PR\'s tests passed when you ran them, and their summary lines.',
  inputSchema: {
    type: 'object',
    properties: {
      findings: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            severity: { type: 'string', enum: ['high', 'medium', 'low', 'nit'] },
            file: { type: 'string' },
            line: { type: 'integer' },
            summary: { type: 'string' },
            proof: { type: 'string', description: 'How you showed it: the failing command and its output, or the changed line. High and medium findings hold the PR only with proof.' },
            pre_existing: { type: 'boolean', description: 'The problem was already on the base before this PR: it never holds the PR, and is listed as a follow-up.' },
          },
          required: ['severity', 'summary'],
          additionalProperties: false,
        },
      },
      tests_passed: { type: 'boolean' },
      tests_ran: { type: 'boolean', description: 'false when you could not run the tests at all (your read-only tile, the environment): say why in evidence. Not a failure; it holds nothing.' },
      evidence: { type: 'string' },
    },
    required: ['findings', 'tests_passed', 'evidence'],
    additionalProperties: false,
  },
}]

const INTEGRATOR: ToolDef[] = [{
  name: 'report_integration',
  description: 'The integration check\'s result: the sha you tested (the merge your worktree is at), whether everything passed, the commands and their summary lines as evidence, and each failing test with the unit whose files it exercises when you can tell.',
  inputSchema: {
    type: 'object',
    properties: {
      sha: { type: 'string' },
      passed: { type: 'boolean' },
      evidence: { type: 'string' },
      failures: {
        type: 'array',
        items: {
          type: 'object',
          properties: { test: { type: 'string' }, unit: { type: 'integer', minimum: 1 } },
          required: ['test'],
          additionalProperties: false,
        },
      },
    },
    required: ['sha', 'passed', 'evidence'],
    additionalProperties: false,
  },
}]

export function toolsFor(role: Role): ToolDef[] {
  return [...COMMON, ...(role === 'planner' ? PLANNER : role === 'coder' ? CODER : role === 'integrator' ? INTEGRATOR : REVIEWER), ...(role === 'planner' ? [] : [QUIRK])]
}
