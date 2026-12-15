import type { ProjectInfo, UpdateInfo } from '@tring/shared/protocol'
import type { TicketView } from '@tring/shared/workflow'
import { describeSession, type SwitcherState } from './switcher.ts'
import { workRows, workTitle } from './workflow-view.ts'

/*
 * What the tab bar, a ticket's overview and the phone's switcher show, as a
 * string each, so they are rebuilt only when that changes.
 *
 * A `status` message arrives for every terminal title change, in any project,
 * and Claude Code animates its title while it works: with a few agents busy
 * that is several a second. Each one used to rebuild the bar, and a button
 * replaced between finger-down and finger-up is a lost tap. On a phone the
 * Orchestrator tab, a project tab, a PR chip or the session picker then "did
 * not open". A mouse click is quick enough to slip between two rebuilds; a
 * finger is not.
 */

export interface BarInputs {
  projects: ProjectInfo[]
  viewedId: string | null
  update: UpdateInfo | null | undefined
  usageActive: boolean
  inbox: { open: boolean; count: number }
  tickets: Record<string, string>
  fresh: ReadonlySet<string>
  /** The bell's state and whether the Usage tab is on: both drawn in the bar. */
  sound: boolean
  usage: boolean
  /** The workspace tab group (tab-groups.ts): its tabs, whether it is on, and unfolded. */
  group?: { ids: string[]; grouped: boolean; open: boolean }
}

/** Everything renderBar draws. A session's status or title is not in it, only each project's finished count. */
export function barSignature(i: BarInputs): string {
  return JSON.stringify([
    i.projects.map((p) => [p.id, p.name, p.root, p.sessions.filter((s) => s.status === 'done').length]),
    i.viewedId, i.update ? [i.update.current, i.update.latest] : null, i.usageActive,
    i.inbox.open, i.inbox.count, Object.entries(i.tickets).sort(), [...i.fresh].sort(), i.sound, i.usage,
    i.group ? [[...i.group.ids].sort(), i.group.grouped, i.group.open] : null,
  ])
}

/**
 * Whether a ticket's overview takes the phone's whole screen, hiding the
 * centre (style.css, #stack.open): only an overview that is there (a ticket's
 * tab), while it is open, and never while the orchestrator has the centre.
 * It used to be "open" in every tab, the hidden overview of a tab with no
 * ticket too, until a tile was picked: after a reload, tapping Orchestrator on
 * a phone opened it behind an overview nobody could see, a blank screen.
 */
export function overviewCovers(s: { shown: boolean; open: boolean; orchestrator: boolean }): boolean {
  return s.shown && s.open && !s.orchestrator
}

/** Everything a ticket's overview draws: its rows and chips, its heading, and whether it is open. */
export function stackSignature(t: TicketView, open: boolean): string {
  return JSON.stringify([t.localKey, t.done, t.total, workTitle(t), workRows(t), open])
}

/**
 * The switcher in two parts. `shape` is its buttons, and which are enabled:
 * a change there rebuilds it. `label` is the session's name and status, which
 * follow the window title: a change there only rewrites that text, in place.
 */
export function switcherSignature(state: SwitcherState): { shape: string; label: string } {
  const label = state.override ?? describeSession(state.focused)
  const focused = state.focused !== null || !!state.override
  const inbox = state.inbox ?? { open: false, count: 0 }
  return {
    shape: JSON.stringify([label.key, focused, state.done, state.listening, inbox.open, inbox.count]),
    label: JSON.stringify([label.name, label.status]),
  }
}
