import type { InboxItem, ProjectInfo } from '@tring/shared/protocol'
import {
  AGENT_ROLES, EFFORTS, MAX_AGENTS, MIN_AGENTS, MAX_ACTIVE, MIN_ACTIVE, MAX_CHECKS, MIN_CHECKS, MAX_PARK_MINUTES, MAX_WAKE, MIN_WAKE, STRATEGY_NAMES, type AgentRole, type PrStatus, type RoleModel, type TicketView, type WorkflowSettings,
} from '@tring/shared/workflow'

/** What Settings → Workflow shows: pure, so it is tested without a page (workflow-settings.ts draws it). */

type Key = keyof WorkflowSettings

export interface WorkflowControl {
  key: Key
  kind: 'toggle' | 'choice' | 'slider' | 'model' | 'text'
  label: string
  hint: string
  value: boolean | string | number | RoleModel | null
  options?: Array<{ value: string; label: string }>
  /** kind 'model': the role, and the efforts offered beside the models. */
  role?: AgentRole
  efforts?: Array<{ value: string; label: string }>
  min?: number
  max?: number
  /** Designed for, not built yet: shown greyed so the shape of the feature is visible. */
  later: boolean
  disabled: boolean
}

/** What the section shows for `s`. Off, only the switch: nothing else of the workflow is in sight. */
export function workflowControls(s: WorkflowSettings): WorkflowControl[] {
  const now = (c: Omit<WorkflowControl, 'later' | 'disabled'>): WorkflowControl => ({ ...c, later: false, disabled: false })
  const later = (c: Omit<WorkflowControl, 'later' | 'disabled'>): WorkflowControl => ({ ...c, later: true, disabled: true })
  const out: WorkflowControl[] = [now({
    key: 'multiPr', kind: 'toggle', value: s.multiPr, label: 'Multi-PR workflow',
    hint: '"Work on ticket X" opens a tab of agents that plan the ticket as small stacked PRs, ' +
      'build and test each in its own worktree, and have a fresh agent review each before it may push.',
  })]
  out.push(now({
    key: 'superOrchestrator', kind: 'toggle', value: s.superOrchestrator, label: 'Super-Orchestrator',
    hint: 'The Orchestrator becomes a command centre: every project and feature workspace, each with a Kanban board, ' +
      'its terminals, activity and context, and a team of agents that works the tasks and asks you for decisions. Off, nothing changes.',
  }))
  if (s.superOrchestrator) {
    out.push(now({
      key: 'notifyTeamFinished', kind: 'toggle', value: s.notifyTeamFinished, label: 'Notify me when team agents finish',
      hint: 'Off, a workspace agent finishing a turn tells the orchestrator, which assigns the next task or hands it to review; ' +
        'you get a card only for permission prompts, questions and decisions. On, you also get its "finished" card.',
    }), now({
      key: 'teamRoster', kind: 'text', value: s.teamRoster, label: 'A new team\'s members',
      hint: 'The roles a workspace the orchestrator starts is staffed with, one per member, comma-separated. Each gets a made-up name; ' +
        'none runs until it is given a task, so idle members cost nothing. Change a team in its workspace\'s Context.',
    }))
  }
  // Any tile, workflow or not.
  out.push(now({
    key: 'parkIdleMinutes', kind: 'slider', value: s.parkIdleMinutes, min: 0, max: MAX_PARK_MINUTES, label: 'Park idle Claude tiles after (minutes)',
    hint: 'An idle Claude Code tile nobody is looking at is ended after this long to free memory (about half a gigabyte each). ' +
      'Looking at it, typing into it, or the orchestrator sending it a prompt brings it back in the same conversation. ' +
      'A tile still at work, or waiting on its own background work (a build, a wakeup, a dev server it left running), is never parked. 0 never parks.',
  }))
  out.push(now({
    key: 'parkAwayMinutes', kind: 'slider', value: s.parkAwayMinutes, min: 0, max: MAX_PARK_MINUTES, label: 'Park idle Claude tiles on other tabs after (minutes)',
    hint: 'Only the tab you have open keeps its Claude Code running. An idle one on another tab is ended after this long, ' +
      'and comes back when you open its tab again. 0 never parks them.',
  }))
  out.push(now({
    key: 'autoTrustTiles', kind: 'toggle', value: s.autoTrustTiles, label: 'Auto-trust folders for tiles tring starts',
    hint: 'Before Claude Code starts in a tile tring opens (a new session, a team agent, a resume, a worktree tring made), ' +
      'its folder is marked trusted in ~/.claude.json, so Claude Code\'s "Is this a project you created or one you trust?" prompt never stops it. ' +
      'Off, only a worktree of a repository you already trust is; the rest ask in the tile.',
  }))
  out.push(now({
    key: 'wakeAtOnce', kind: 'slider', value: s.wakeAtOnce, min: MIN_WAKE, max: MAX_WAKE, label: 'Claude tiles started at once',
    hint: 'After a restart, or on opening a tab, its tiles\' Claude Code comes back this many at a time, the next once one is up, ' +
      'and none while the machine has under 4 GB free.',
  }))
  if (!s.multiPr) return out
  out.push(
    now({
      key: 'defaultStrategy', kind: 'choice', value: s.defaultStrategy, label: 'Default strategy',
      hint: 'Which strategy the plan card pre-selects. You still choose on every plan.',
      options: [
        { value: 'auto', label: 'Auto (planner decides)' }, { value: 'independent', label: 'Independent' },
        { value: 'stacked', label: 'Stacked' }, { value: 'single', label: 'Single PR' },
      ],
    }),
    now({
      key: 'combinedPr', kind: 'toggle', value: s.combinedPr, label: 'Final combined PR for independent PRs',
      hint: 'Independent PRs merge into a feature branch, and one final PR takes it into the base.',
    }),
    now({
      key: 'requireFreshReview', kind: 'toggle', value: s.requireFreshReview, label: 'Require a fresh review',
      hint: 'A new reviewer tile with a clean context reviews every PR before it may push.',
    }),
    now({
      key: 'autoRestack', kind: 'choice', value: s.autoRestack, label: 'When a lower PR changes',
      hint: 'The PRs above it need rebasing onto it, one at a time, bottom up.',
      options: [{ value: 'offer', label: 'Offer to restack' }, { value: 'auto', label: 'Restack automatically' }],
    }),
    now({
      key: 'maxAgents', kind: 'slider', value: s.maxAgents, min: MIN_AGENTS, max: MAX_AGENTS,
      label: 'Agents per ticket',
      hint: 'How many agents a new ticket may run at once. Each ticket can change its own on its cards.',
    }),
    now({
      key: 'integrationCheck', kind: 'toggle', value: s.integrationCheck, label: 'Integration check',
      hint: 'Each repo\'s units merged onto its base and tested together before anything is pushed.',
    }),
    now({
      key: 'maxActiveAgents', kind: 'slider', value: s.maxActiveAgents, min: MIN_ACTIVE, max: MAX_ACTIVE, label: 'Agents at once, all tickets',
      hint: 'Coders, reviewers and integration checks at work at the same time across every ticket. The rest wait, shown as queued.',
    }),
    now({
      key: 'maxChecks', kind: 'slider', value: s.maxChecks, min: MIN_CHECKS, max: MAX_CHECKS, label: 'Integration checks at once',
      hint: 'Full test runs at the same time across every ticket. One at a time while memory is low.',
    }),
    now({
      key: 'closeIdleAgents', kind: 'toggle', value: s.closeIdleAgents, label: 'Close idle agents',
      hint: 'A PR\'s agent idle for 5 minutes once its PR is reviewed is closed to free memory, and resumed in its own conversation when it has work.',
    }),
    now({
      key: 'reapOrphans', kind: 'toggle', value: s.reapOrphans, label: 'End leftover processes',
      hint: 'Test runners and workers a ticket\'s tile left running after its agent or shell exited are ended. Only processes tring saw start under its own tiles.',
    }),
    now({
      key: 'autoMerge', kind: 'toggle', value: s.autoMerge, label: 'Merge stacked PRs into their lane',
      hint: 'Once a repo is pushed and tested together, tring merges each stacked PR into the one below it (or a lane into the ticket\'s feature branch). ' +
        'Never into develop, main or release: those PRs stay yours.',
    }),
    ...AGENT_ROLES.map((role) => now({
      key: 'models', kind: 'model', role, value: s.models[role], label: ROLE_LABEL[role],
      hint: ROLE_HINT[role], options: MODEL_OPTIONS, efforts: EFFORT_OPTIONS,
    })),
    later({ key: 'maxPrLines', kind: 'slider', value: s.maxPrLines, label: 'Max PR size', hint: 'Coming later.' }),
    later({ key: 'testFirst', kind: 'toggle', value: s.testFirst, label: 'Test-first', hint: 'Coming later.' }),
  )
  return out
}

const ROLE_LABEL: Record<AgentRole, string> = {
  planner: 'Planner', coder: 'Coders', reviewer: 'Reviewers', integrator: 'Integration checks',
}
const ROLE_HINT: Record<AgentRole, string> = {
  planner: 'Splits the ticket and recommends a strategy. Worth the strongest model.',
  coder: 'Writes each unit and its tests.',
  reviewer: 'Reviews each unit fresh. A different model from the coders catches different things.',
  integrator: 'Runs the tests of a repo\'s units together. A lighter model does.',
}
/** '' is Claude Code's own default; the rest are `claude --model` aliases. */
const MODEL_OPTIONS = [
  { value: '', label: 'Default' }, { value: 'fable', label: 'Fable' }, { value: 'opus', label: 'Opus' },
  { value: 'sonnet', label: 'Sonnet' }, { value: 'haiku', label: 'Haiku' },
]
const EFFORT_OPTIONS = [{ value: '', label: 'Default effort' }, ...EFFORTS.map((e) => ({ value: e, label: e }))]


/* ---------- the multi-PR workflow's cards ---------- */

export interface WorkflowButton {
  id: string
  label: string
  primary: boolean
  /** What it asks for before it is sent: nothing, words, a number, or the confirming word typed under a warning. */
  input: 'none' | 'text' | 'value' | 'confirm'
  /** For input 'confirm': what happens, and the word that confirms it. */
  confirm?: { word: string; warning: string }
  /**
   * Whether a digit key presses it (1-9, in order, on a focused card). Not for
   * what starts, ends or publishes something (UNKEYED): approving the plan,
   * cancelling the ticket, pushing, opening the final PR, cleaning up. The
   * panel moves the focus to a card by itself (when the one you were on goes
   * away), and a digit meant for somewhere else must not answer for you.
   */
  keyed: boolean
  /** An override of what tring does by itself: in the card's Manual menu, never on a digit key. */
  manual: boolean
  min?: number
  max?: number
  value?: number
}

export interface WorkflowCardView {
  /** The ticket's own status card: kept at the top. */
  pinned: boolean
  heading: string
  /** Markdown. */
  body: string
  /** A choice made above the buttons and sent with one of them: the plan card's strategy picker. */
  picker: PickerView | null
  buttons: WorkflowButton[]
}

export interface PickerView {
  /** The button the pick goes with. */
  action: string
  choices: Array<{ value: string; label: string; note: string; misfit: string | null; name: string }>
  selected: string
  option: { id: string; label: string; for: string; checked: boolean } | null
}

/** What the picker's button says: Approve plan, or Re-plan as … for a pick the plan does not fit. */
export function pickerLabel(p: PickerView, selected: string): string {
  const c = p.choices.find((x) => x.value === selected)
  return c?.misfit ? `Re-plan as ${c.name}` : 'Approve plan'
}

/** What is sent with the button: the pick, and `:<option>` when its checkbox is ticked and goes with that pick. */
export function pickerValue(p: PickerView, selected: string, optionChecked: boolean): string {
  return p.option && optionChecked && p.option.for === selected ? `${selected}:${p.option.id}` : selected
}

const phrase = (label: string): string => label === 'Single PR' ? 'a single PR' : label.replace(/^\w/, (c) => c.toLowerCase())

/** The actions that take a click or a tap, never a digit key (WorkflowButton.keyed). */
const UNKEYED = new Set(['approve', 'cancel', 'push', 'push-all', 'push-stack', 'push-single', 'open-final', 'cleanup', 'enough'])

export function workflowCard(item: InboxItem): WorkflowCardView {
  const pick = (item.actions ?? []).find((a) => a.choices?.length)
  return {
    pinned: item.kind === 'feature',
    heading: item.title ?? (item.kind === 'decision' ? 'Decision' : item.kind === 'team' ? 'Workspace' : 'Ticket'),
    body: item.message ?? '',
    picker: pick ? {
      action: pick.id,
      choices: pick.choices!.map((c) => ({
        value: c.value, note: c.note ?? '', misfit: c.misfit ?? null, name: phrase(c.label),
        label: `${c.label}${c.recommended ? ' ★ recommended' : ''}${c.misfit ? ' (re-plans)' : ''}`,
      })),
      selected: pick.selected ?? pick.choices![0]!.value,
      option: pick.option ?? null,
    } : null,
    buttons: (item.actions ?? []).map((a): WorkflowButton => a.needsValue
      ? { id: a.id, label: a.label, primary: !!a.primary, input: 'value', keyed: false, manual: !!a.manual, min: a.needsValue.min, max: a.needsValue.max, value: a.needsValue.value }
      : {
          id: a.id, label: a.label, primary: !!a.primary, input: a.confirm ? 'confirm' : a.needsText ? 'text' : 'none',
          ...(a.confirm ? { confirm: a.confirm } : {}),
          // By its verb: push-stack:3 and push-single:api are pushes too.
          // A Super-Orchestrator plan card starts a team: a click, never a digit.
          keyed: item.kind !== 'team' && !a.needsText && !a.confirm && !a.manual && a !== pick && !UNKEYED.has(a.id.split(':')[0]!),
          manual: !!a.manual,
        }),
  }
}

/** Feature cards first, each ticket's progress at a glance; everything else in its own order. */
export function orderCards(items: InboxItem[]): InboxItem[] {
  return [...items.filter((i) => i.kind === 'feature'), ...items.filter((i) => i.kind !== 'feature')]
}

/** What a card shows; a card whose signature changed is drawn again. */
export function cardSignature(item: InboxItem): string {
  return JSON.stringify([item.kind, item.title ?? null, item.message ?? null, item.actions ?? null])
}

/* ---------- the stack rail and tab badges ---------- */

/** "2/5" on a ticket's tab: PRs reviewed or further, of all; its phase until it has a plan. */
export function tabBadges(tickets: TicketView[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const t of tickets) if (t.projectId) out[t.projectId] = t.total ? `${t.done}/${t.total}` : t.phase.replace('-', ' ')
  return out
}

export interface RailChip {
  key: string
  title: string
  /** What the user reads on the chip: its status, or what it is doing. */
  label: string
  status: PrStatus
  /** What holds it, in words. */
  marks: string[]
  /** What it sits on. */
  on: string
  /** The tile a tap opens: its reviewer's while it is being reviewed, else its coder's; null when neither is open. */
  slot: number | null
  prUrl: string | null
  /** It sits on the chip before it (a stack): drawn joined to it. */
  joined: boolean
  /** In a single PR: its commit is exactly what was reviewed and tested; null before it is assembled. */
  verified: boolean | null
}

/**
 * A repo's row of the work view: a stack (units joined bottom up), units
 * side by side on the base (independent), or one PR of a commit per unit
 * (single), then its integration check and any final or single PR.
 */
export interface WorkRow {
  repo: string
  base: string
  shape: 'stack' | 'side' | 'single'
  chips: RailChip[]
  /** `slot`: its integration check's tile, while it runs. */
  integration: { state: 'waiting' | 'running' | 'passing' | 'failing' | 'conflict'; label: string; slot: number | null } | null
  combined: { branch: string; label: string; prUrl: string | null } | null
}

const INTEGRATION_LABEL = {
  waiting: 'to test together', running: 'testing together', passing: 'tested together', failing: 'fails together', conflict: 'units conflict',
} as const

const COMBINED_LABEL = { local: 'not pushed yet', pushed: 'open', merged: 'merged' } as const

/** The work view's heading: the ticket, how it lands, and where it is. */
export function workTitle(t: TicketView): string {
  const name = t.strategy ? STRATEGY_NAMES[t.strategy].replace(/^\w/, (c) => c.toLowerCase()) : null
  return [t.localKey, ...(name ? [name] : []), t.ready ? 'ready to push' : t.phase.replace('-', ' ')].join(' · ')
}

const STATUS_LABEL: Record<PrStatus, string> = {
  planned: 'planned', coding: 'coding', 'tests-passing': 'tests passing', 'in-review': 'in review',
  'review-clean': 'review clean', pushed: 'pushed', merged: 'merged',
}

/** One row per repo that has units, each a chip, bottom up as the plan has them. */
export function workRows(t: TicketView): WorkRow[] {
  return t.repos.filter((r) => r.prs.length).map((r) => ({
    repo: r.id,
    base: r.baseBranch,
    shape: t.strategy === 'single' ? 'single' : t.strategy === 'independent' ? 'side' : 'stack',
    integration: r.integration ? {
      state: r.integration.status, slot: r.integration.slot ?? null,
      label: r.integration.queued && r.integration.status !== 'running' ? 'queued to test together' : INTEGRATION_LABEL[r.integration.status],
    } : null,
    combined: r.combined ? {
      branch: r.combined.branch, prUrl: r.combined.prUrl,
      label: t.strategy === 'single' ? COMBINED_LABEL[r.combined.status] === 'open' ? 'PR open' : COMBINED_LABEL[r.combined.status]
        : `final PR ${COMBINED_LABEL[r.combined.status]}`,
    } : null,
    chips: r.prs.map((p, n): RailChip => ({
      key: p.key, title: p.title, status: p.status, on: p.on, prUrl: p.prUrl,
      slot: (p.reviewing ? p.reviewSlot : null) ?? p.slot ?? p.reviewSlot ?? null,
      joined: t.strategy !== 'independent' && n > 0 && r.prs[n - 1]!.key === p.on,
      verified: r.combined?.commits.find((c) => c.unit === p.index)?.verified ?? null,
      // Waiting on a peer's answer is the PR's own business, not a card for the user.
      label: p.reviewing ? 'being reviewed' : p.queued ? 'queued'
        : p.waitingOn ? `waiting on ${p.waitingOn}`
        : p.work === 'restacking' ? 'restacking'
        : p.work === 'pushing' ? 'pushing' : p.work === 'fixing' ? 'fixing'
        // Not held: there is nowhere to push it until its repo has a remote.
        : p.localOnly ? 'local only (no remote)' : STATUS_LABEL[p.status],
      marks: [
        ...(p.needsRestack ? ['needs restack'] : []),
        ...(p.blocked ? [`stuck: ${p.blocked}`] : []),
        ...(p.paused ? ['paused'] : []),
        ...(p.followUp ? ['follow-up'] : []),
        ...(p.comments ? [p.comments] : []),
      ],
    })),
  }))
}

/**
 * What the tile picker calls a ticket's tiles, by slot: each PR's number and
 * title, for its coder and its reviewer, and each repo's integration check.
 * A slot not here (the planner, a tile of the user's) keeps its own name.
 */
export function ticketTileLabels(t: TicketView): Map<number, string> {
  const out = new Map<number, string>()
  for (const r of t.repos) {
    for (const p of r.prs) {
      const n = p.key.replace(`${t.localKey}-`, '')
      if (p.slot != null) out.set(p.slot, `${n} ${p.title}`)
      if (p.reviewSlot != null) out.set(p.reviewSlot, `${n} review: ${p.title}`)
    }
    if (r.integration?.slot != null) out.set(r.integration.slot, `${r.id}: testing together`)
  }
  return out
}

/**
 * The projects in `next` that were not there before: a tab the orchestrator
 * opened for a ticket, in the background, at the end of a bar that may scroll.
 * None on the first state, which is every tab there is rather than new ones.
 */
export function arrivedTabs(known: ReadonlySet<string> | null, next: ProjectInfo[]): string[] {
  return known ? next.map((p) => p.id).filter((id) => !known.has(id)) : []
}
