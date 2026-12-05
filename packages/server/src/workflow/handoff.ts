import type { StackPr, Ticket } from '@tring/shared/workflow'

/**
 * A PR's handoff: a short file tring keeps current (it is rendered on every
 * change to the ticket: each report, decision, finding and restack), so an
 * agent that is fresh, resumed, relaunched or just compacted reads where the
 * work is instead of re-reading its brief, the git log and the files.
 */

const key = (t: Pick<Ticket, 'localKey'>, n: number): string => `${t.localKey}-${n}`
const cut = (s: string, n: number): string => { const one = s.replace(/\s+/g, ' ').trim(); return one.length > n ? `${one.slice(0, n - 1)}…` : one }

/** What the PR's agent should do next, read off its state. */
export function nextStep(t: Ticket, pr: StackPr): string {
  const planned = t.plan?.prs.find((x) => x.index === pr.index)
  const tests = planned?.tests.run.join('; ') || 'your tests'
  const waiting = t.requests?.find((r) => r.from === pr.index && r.status === 'open')
  if (pr.status === 'merged') return 'Nothing: it is merged.'
  if (pr.paused) return 'Paused by the user: do nothing until it is resumed.'
  if (pr.flags.blocked) return `Blocked (${cut(pr.flags.blocked, 160)}): wait for the answer; it is typed to you.`
  if (waiting) return `Waiting on ${key(t, waiting.to)} to answer request ${waiting.id} (${cut(waiting.what, 100)}); carry on with the rest meanwhile.`
  if (pr.reviewing) return 'A fresh reviewer is reviewing it: change nothing until the review is in.'
  switch (pr.work) {
    case 'coding': return pr.changes?.length || pr.changing
      ? `Make the change the user asked for, commit, run ${tests}, and call report (tests_passing) with the sha.`
      : `Finish your scope, commit, run ${tests}, and call report (tests_passing) with the sha.`
    case 'fixing': return `Fix or decline each finding marked fix-requested below, commit, run ${tests}, call resolve_finding for each, then report.`
    case 'restacking': return `Finish the rebase tring sent you (from ${pr.restack?.from.slice(0, 8) || 'where your branch meets its base'}), run ${tests}, and call report (restacked) with the new HEAD.`
    case 'pushing': return 'tring is pushing your branch: nothing to do.'
    case 'merging': return 'tring is merging your PR into the lane below: nothing to do.'
  }
  switch (pr.status) {
    case 'planned': return 'Not started: tring starts it once what it waits on is ready.'
    case 'coding': return `Finish your scope, commit, run ${tests}, and call report (tests_passing) with the sha.`
    case 'tests-passing': return 'Waiting for a fresh review: nothing to do.'
    case 'in-review': return 'Review findings hold it: wait for the user to send them to you to fix.'
    case 'review-clean': return 'Nothing: it is reviewed. tring tests it together with its repo and pushes it.'
    case 'pushed': return `Nothing unless you are told: it is pushed${pr.prUrl ? ` (${pr.prUrl})` : ''}.`
  }
  return 'Nothing for now.'
}

export function renderHandoff(t: Ticket, pr: StackPr): string {
  const planned = t.plan?.prs.find((x) => x.index === pr.index)
  const repo = t.repos.find((r) => r.id === planned?.repo)
  const below = planned?.below != null ? key(t, planned.below) : repo?.baseBranch ?? '?'
  const findings = (pr.review?.findings ?? []).filter((f) => f.resolution === 'open' || f.resolution === 'fix-requested')
  const routed = t.prs.flatMap((p) => (p.review?.findings ?? []).filter((f) => f.routedTo === pr.index && f.resolution === 'fix-requested'))
  const decided = t.decisions.filter((d) => d.pr === pr.index)
  const quirks = (t.quirks ?? []).filter((q) => q.repo === planned?.repo)
  const done = t.log.filter((e) => e.pr === pr.index && e.who !== 'tring').slice(-8)
  const flags = [pr.flags.needsRestack && 'needs restack', pr.flags.failing && 'its tests fail', pr.flags.baseFailing && 'a lower PR is failing',
    pr.flags.interfaceReady && 'interface ready', pr.paused && 'paused'].filter(Boolean)
  return [
    `# Handoff: ${key(t, pr.index)} ${planned?.title ?? ''}`,
    '',
    'tring keeps this file current. After a restart, a fresh start or a compaction, read it first and carry on from',
    'here; do not re-explore what it already records. Your full brief is in `stack_brief`.',
    '',
    '## Now',
    '',
    `- Status: ${pr.status}${pr.work !== 'idle' ? ` (${pr.work})` : ''}${flags.length ? `; ${flags.join(', ')}` : ''}`,
    `- Branch: ${pr.branch}${pr.worktree ? ` in ${pr.worktree}` : ''}`,
    `- HEAD: ${pr.headSha ?? '(none yet)'}; sits on ${below}${pr.baseSha ? ` at ${pr.baseSha.slice(0, 12)}` : ''}`,
    ...(pr.prUrl ? [`- PR: ${pr.prUrl}`] : []),
    '',
    '## Next step',
    '',
    nextStep(t, pr),
    '',
    '## Done so far',
    '',
    ...(done.length ? done.map((e) => `- ${e.who}: ${cut(e.text, 300)}`) : ['- Nothing reported yet.']),
    '',
    '## Open findings',
    '',
    ...([...findings, ...routed].length
      ? [...findings, ...routed].map((f) => `- ${f.id} [${f.severity}${f.holds ? ', holds' : ''}]${f.file ? ` ${f.file}${f.line ? `:${f.line}` : ''}` : ''}: ${cut(f.summary, 300)} (${f.resolution})`)
      : ['- None.']),
    '',
    '## Decisions made',
    '',
    ...(decided.length ? decided.map((d) => `- ${d.decision} (${d.why})`) : ['- None beyond the plan.']),
    '',
    `## Environment quirks${repo ? ` (${repo.id})` : ''}`,
    '',
    ...(quirks.length ? quirks.map((q) => `- ${q.text}`) : ['- None known. Found one? Record it with `record_quirk`, for every agent after you.']),
    '',
  ].join('\n')
}

/**
 * What tring can tell about a worktree before an agent trips over it, from
 * facts the caller gathers: on Windows, npm scripts that set variables the
 * POSIX way, and a worktree without node_modules beside a checkout that has them.
 */
export function detectQuirks(o: {
  platform: NodeJS.Platform
  scripts: Record<string, string> | null
  worktreeHasModules: boolean
  root: string
  rootHasModules: boolean
}): string[] {
  const out: string[] = []
  const posixEnv = /(^|&&|;|\|\|)\s*[A-Za-z_][A-Za-z0-9_]*=\S*\s+\S/
  const named = Object.entries(o.scripts ?? {}).filter(([, cmd]) => posixEnv.test(cmd)).map(([n]) => n)
  if (o.platform === 'win32' && named.length) {
    out.push(`npm scripts ${named.slice(0, 4).join(', ')}${named.length > 4 ? '…' : ''} set variables POSIX-style (\`VAR=x cmd\`), which cmd.exe cannot run: ` +
      'run them with Git Bash as the script shell (`npm run <script> --script-shell "C:\\Program Files\\Git\\bin\\bash.exe"`, or `npm config set script-shell` to it).')
  }
  if (o.scripts && !o.worktreeHasModules && o.rootHasModules) {
    out.push(`This worktree has no node_modules; the main checkout (${o.root}) has. Run \`npm ci\` here, or set NODE_PATH=${o.root}${o.platform === 'win32' ? '\\' : '/'}node_modules for tools such as vitest.`)
  }
  return out
}
