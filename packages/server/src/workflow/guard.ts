import type { Ticket } from '@tring/shared/workflow'

/**
 * What tring itself may push and merge, checked in code before every push and
 * merge it makes, whatever a card, the orchestrator or an agent asked for.
 *
 * Only a branch the ticket created (a unit's branch, or its combined feature
 * branch) is ever pushed or merged into. Never a main line: develop, main,
 * master, release, release/*, production, the repo's base branch or its
 * default branch (origin/HEAD). Those stay the user's and their team's.
 */

const MAIN_LINES = /^(develop|development|main|master|trunk|production|prod|release|staging)$|^(release|releases|hotfix-release)\//i

/** Strips refs/heads/ and origin/ so a name is compared as the branch it is. */
function bare(branch: string): string {
  return branch.trim().replace(/^refs\/heads\//, '').replace(/^(refs\/remotes\/)?origin\//, '')
}

/** A main line nobody but the user merges into or pushes to. */
export function isMainLine(branch: string, also: Array<string | null | undefined> = []): boolean {
  const b = bare(branch)
  return !b || MAIN_LINES.test(b) || also.some((x) => !!x && bare(x).toLowerCase() === b.toLowerCase())
}

/** The branches this ticket made in a repo: each unit's, and its combined PR's. */
export function ticketBranches(t: Ticket, repo: string): Set<string> {
  const units = (t.plan?.prs ?? []).filter((p) => p.repo === repo).map((p) => p.index)
  const out = new Set(t.prs.filter((p) => units.includes(p.index)).map((p) => p.branch))
  const combined = t.combined[repo]?.branch
  if (combined) out.add(combined)
  return out
}

/** Why tring may not push `branch` of `repo`, or null. `defaultBranch`: origin's HEAD, when known. */
export function pushRefusal(t: Ticket, repo: string, branch: string, defaultBranch?: string | null): string | null {
  const base = t.repos.find((r) => r.id === repo)?.baseBranch
  if (isMainLine(branch, [base, defaultBranch])) return `${bare(branch) || '(no branch)'} is a main line: tring never pushes to it`
  if (!ticketBranches(t, repo).has(bare(branch))) return `${bare(branch)} is not a branch ${t.localKey} created: tring pushes only its own`
  return null
}

/** Why tring may not merge a PR into `target` of `repo`, or null: only into a branch the ticket created. */
export function mergeRefusal(t: Ticket, repo: string, target: string, defaultBranch?: string | null): string | null {
  const base = t.repos.find((r) => r.id === repo)?.baseBranch
  if (isMainLine(target, [base, defaultBranch])) return `${bare(target) || '(no branch)'} is a main line: merging into it is the user's`
  if (!ticketBranches(t, repo).has(bare(target))) return `${bare(target)} is not a branch ${t.localKey} created: tring merges only into its own`
  return null
}
