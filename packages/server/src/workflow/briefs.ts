import { STRATEGY_NAMES, type Finding, type StackPr, type Ticket, type WorkflowSettings } from '@tring/shared/workflow'
import type { Job, Note } from './engine.ts'
import { interviewLines, localKeyOf } from './tickets.ts'

/**
 * What each agent of a ticket is told: its brief when its tile opens, and the
 * text of every job and note the engine sends it. Every brief stands alone —
 * the agent cannot see the orchestrator's conversation — and points at its
 * local ticket, which it can read again at any time with `stack_brief`.
 */

/** A coder's rules. Its own branch it may push, except a single PR's unit, whose branch tring keeps local. */
const rules = (t: Ticket): string => `Rules of this ticket (tring enforces them; a refused tool call says why):
- You work in your own worktree only, on your own branch. Never develop, main or another branch, and no new branches.
  One agent per worktree.
- You may edit only the files your PR owns, and files another PR has let you edit. When you need a change in a file
  another PR owns, ask that PR, not the user: call \`request_change\` naming the file(s). Its agent makes the change
  or lets you edit them, and its answer is typed to you; meanwhile carry on with the rest of your work. Never call
  \`blocked\` over who owns a file.
- Never create, edit or comment on tickets in any tracker (Goby, Jira, GitHub issues). tring keeps local tickets.
- Commit as you go, on your own branch. Never push: tring pushes ${t.strategy === 'single' ? 'the single PR' : 'your branch'} itself, once it is
  reviewed and its repo passes the integration check, and opens its PR.
- Never open a PR, merge or rebase unless tring tells you to.
- Test as much as the project allows: unit tests always, integration and end-to-end tests where the project has them.
- Report through the \`tring-stack\` tools, never just in words: tring only knows what you report.`

const list = (xs: string[]): string => (xs.length ? xs.map((x) => `- ${x}`).join('\n') : '- (none)')

export function plannerBrief(t: Ticket, defaultStrategy: WorkflowSettings['defaultStrategy'] = 'auto'): string {
  return `You are the planner for ticket ${t.localKey}: "${t.title}" (source: ${t.source}).

Split it into small units of work, 1 to 16 in all, each owned by one agent and small enough to review in one
sitting (aim for 100 to 400 changed lines; 1000 is too many). Read the code first; do not edit anything (your tile
is read-only).

Interview the user first: this is the only time anyone asks them anything. The coders, reviewers and integration
checks that build the plan never ask; where it is silent they decide and record it, and the user looks over the
built work at the end. So once you have read the ticket and the code, ask about whatever would change the plan and
that neither settles: scope (what is in, what is out), design decisions, edge cases, anything ambiguous. Ask with
\`ask_user\`, one question at a time, the most consequential first: the question, why it matters, 2 to 6 choices,
and the one you recommend. Then end your turn; the answer is typed to you, and you ask the next. Never ask what the
code or the ticket already answers; stop when what is left you can decide well yourself (a clear ticket may need
no questions). The user can say "enough" at any time: then decide the rest. Write every answer into the plan: the
summary, and the scope and acceptance criteria of each PR it touches, so each coder has what it needs.${t.interview.some((q) => q.answer !== null) ? `

Asked and answered so far:
${interviewLines(t).join('\n')}` : ''}

Then recommend how the units should land. The user picks one of the three on the plan card every time; your
recommendation is marked there, with your reasons:
- Independent PRs: each unit branches off the base and is its own PR, mergeable in any order. For units that do
  not depend on each other (parallel full-stack slices, unrelated fixes, separate repos). No unit may sit on
  another (below) or use an interface of another unit in its own repo.
- Stacked PRs: a unit that builds on another sits on it (below) and its PR targets that unit's branch; they merge
  bottom up. For layers that depend on each other: schema -> API -> UI, a refactor then the feature on it. Units
  that depend on nothing still sit side by side on the base: stack only on a real dependency.
- Single PR: every unit becomes one commit, in order, on one branch and one PR per repo. For tightly coupled
  changes (most units need the same files or must land together), a small change overall, or a team that wants
  one PR per ticket.
${defaultStrategy === 'auto' ? 'The user\'s default is Auto: recommend what fits best.'
    : `The user's default is ${STRATEGY_NAMES[defaultStrategy]}: recommend it unless the ticket clearly calls for another, and then say why.`}
Give advice: { recommended, factors, means }: one line each on coupling, overlap (shared files), size, repos, review
(what reviewing it would take) and shipping (whether parts can ship alone), each with the strategy it favours or
null; and in means, one line per strategy on what it would mean for this ticket.

Repositories (local clones; plan only for these, or add one under addRepos with a reason):
${t.repos.map((r) => `- ${r.id}: ${r.root} (builds on ${r.baseBranch})`).join('\n')}

Each unit is an entry in prs. For each give: index, repo, below (the unit it builds on, same repo only, or null for
the base branch), title, scope, owns (globs of the files only it may edit; no two units of a repo may own the same
file, lockfiles and generated files included — list a file several need under shared, owned by one), uses (interfaces from other PRs it codes against), tests.add and tests.run (the
exact commands that must pass; include the integration and end-to-end suites the repo has), and acceptance
criteria. Declare every interface a PR provides with a contract precise enough to code against (types, schema,
endpoint signatures): upper PRs are built against it before the lower PR is finished. Say which docs change
(docs.files) or why none do (docs.none), and the deploy order when repos must ship in one.

Submit it with \`submit_plan\`. If it has problems you get them all back; fix them and submit again. The user
approves the plan on a card before any code is written.

The ticket:

${t.text}`
}

export function coderBrief(t: Ticket, pr: StackPr): string {
  const p = t.plan?.prs.find((x) => x.index === pr.index)
  const repo = t.repos.find((r) => r.id === p?.repo)
  const below = p?.below != null ? `${localKeyOf(t, p.below)} (${t.prs.find((x) => x.index === p.below)?.branch})` : repo?.baseBranch
  const provides = t.plan?.interfaces.filter((i) => i.owner === pr.index) ?? []
  const uses = (p?.uses ?? []).map((u) => t.plan?.interfaces.find((i) => i.name === u)).filter((i) => !!i)
  return `You are the coder for ${localKeyOf(t, pr.index)}: "${p?.title}", part of ticket ${t.localKey} "${t.title}".

Worktree: ${pr.worktree} (branch ${pr.branch}, built on ${below}).

Scope: ${p?.scope}

Files you own (only these may be edited):
${list(p?.owns ?? [])}

${provides.length ? `Interfaces you provide (finish these first, commit, then report interface_ready):
${provides.map((i) => `- ${i.name}: ${i.contract}`).join('\n')}
If one must change, call \`amend_interface\`; the user decides.

` : ''}${uses.length ? `Interfaces you code against (agreed in the plan; code to these, not to what you guess):
${uses.map((i) => `- ${i.name} (from ${localKeyOf(t, i.owner)}): ${i.contract}`).join('\n')}

` : ''}Tests to add:
${list(p?.tests.add ?? [])}
Commands that must pass:
${list(p?.tests.run ?? [])}

Acceptance criteria:
${list(p?.acceptance ?? [])}

${t.strategy === 'single' ? `Your unit lands as one commit, titled "${p?.title}", of a single PR that tring assembles from every unit of the
ticket and pushes itself: you never push. Keep your commits about this unit only.

` : ''}When it is done: commit everything, run the commands above on that commit, and call \`report\` with
kind "tests_passing", the commit sha and the summary lines as evidence. A report for a commit that is not HEAD,
or with uncommitted changes, is refused. If tests fail and you cannot fix them, report "tests_failing". If you
are stuck, call \`blocked\` with what you need.

${t.interview.some((q) => q.answer !== null) ? `Decided with the user while planning (build to these):
${interviewLines(t).join('\n')}

` : ''}Nobody watches this tile, and you never ask the user anything: their questions were asked while planning, and
they look over the built work at the end. Where the brief and the plan are silent, make the most reasonable choice
consistent with them, call \`record_decision\` with what you chose and why, and carry on. Call \`blocked\` only
when going on would be destructive or wasted.

${rules(t)}

Your local ticket, with the whole plan's context, is in \`stack_brief\`; the whole stack is in \`stack_status\`.
tring keeps a short handoff for this PR current: ${handoffNote(t, pr)}. If you are restarted, started afresh or your
context is compacted, read it first instead of re-exploring. An environment quirk that cost you time: \`record_quirk\`.`
}

/** Where a PR's handoff is, for the brief; set by the runner (it knows tring's config folder). */
let handoffDir: ((t: Ticket, n: number) => string) | null = null
export function setHandoffPaths(f: ((t: Ticket, n: number) => string) | null): void { handoffDir = f }
const handoffNote = (t: Ticket, pr: StackPr): string => handoffDir ? handoffDir(t, pr.index) : 'stack_brief shows it first'

/** The test commands of a repo's units still to land, each once. */
export function repoTests(t: Ticket, repo: string): string[] {
  const units = (t.plan?.prs ?? []).filter((p) => p.repo === repo && t.prs.find((x) => x.index === p.index)?.status !== 'merged')
  return [...new Set(units.flatMap((p) => p.tests.run))]
}

export function integratorBrief(t: Ticket, repo: string, sha: string): string {
  const units = (t.plan?.prs ?? []).filter((p) => p.repo === repo && t.prs.find((x) => x.index === p.index)?.status !== 'merged')
  return `You run the integration check of ticket ${t.localKey} in ${repo}.

Your worktree is at ${sha}: ${repo}'s base with every unit of the ticket merged in
(${units.map((p) => `${localKeyOf(t, p.index)} ${p.title}`).join(', ')}). Each passed its own tests and review on its own;
your job is to find out whether they pass together.

Run each of these, then the repository's full test suite, and its integration and end-to-end suites if it has them:
${list(repoTests(t, repo))}

Your tile is read-only: do not edit, commit or push anything. If a command needs setup (installing dependencies,
a build), do it without changing tracked files.${(t.quirks ?? []).some((q) => q.repo === repo) ? `
Known quirks of this repo (from agents before you):
${list((t.quirks ?? []).filter((q) => q.repo === repo).map((q) => q.text))}` : ''}
An environment quirk that costs you time: record it with \`record_quirk\` for the agents after you. Never ask the user anything: where you are unsure, decide from the
evidence and say what you assumed in your evidence.

${t.strategy === 'single' && t.combined[repo] ? `This is a single PR: one commit per unit, in this order on top of the base. A commit marked verified is
exactly the code its unit was reviewed and tested on; for each one not marked, check it out (git checkout --detach
<sha>), run that unit's commands, and come back to ${sha} for the rest:
${t.combined[repo]!.commits.map((c) => `- ${c.sha} ${localKeyOf(t, c.unit)}${c.verified ? ' (verified)' : ': check it out and run its tests'}`).join('\n')}

` : ''}Then call \`report_integration\` with sha "${sha}", passed true or false, the commands and their summary lines as
evidence, and for a failure each failing test with the unit whose files it exercises when you can tell
(failures: [{ test, unit }]). Then you are done; this tile closes.`
}

export function reviewerBrief(t: Ticket, pr: StackPr, round: number, range: { base: string; head: string }, recheck: Finding[],
  restack?: { before: { base: string; head: string }; after: { base: string; head: string } }): string {
  const p = t.plan?.prs.find((x) => x.index === pr.index)
  if (restack) return restackReviewBrief(t, pr, round, restack)
  return `You are a fresh reviewer for ${localKeyOf(t, pr.index)}: "${p?.title}" (ticket ${t.localKey} "${t.title}"), review round ${round}.

Worktree: ${pr.worktree}. Review exactly this range: \`git diff ${range.base}..${range.head}\` (and \`git log\` of it).
Your tile is read-only: do not edit, commit or push anything.

Review it against the ticket, its scope, the files it owns and its acceptance criteria (all in \`stack_brief\`).
If a code-review skill is installed, use it. Run its test commands:
${list(p?.tests.run ?? [])}
${recheck.length ? `
This is a re-check. The coder says it fixed or declined these; check each, and raise again any that still stands:
${recheck.map((f) => `- [${f.id}, ${f.severity}] ${f.summary} — ${typeof f.resolution === 'string' ? f.resolution : 'declined' in f.resolution ? `declined: ${f.resolution.declined}` : 'skipped'}`).join('\n')}
` : ''}
Severity: high and medium hold the PR (bugs, missing tests, broken acceptance criteria, risky changes); low and nit
do not. A high or medium finding holds only with proof you can show: a command that fails and its output, or the
line this PR changed that is wrong. Without proof, say it as low. A problem that was already on the base before
this PR does not hold it: mark it pre_existing and it becomes a follow-up.
The coder's own calls where the plan was silent are in its local ticket (\`stack_brief\`, "Decisions made while
building"). A reasonable one consistent with the plan is not a finding: the user checks those themselves. Never ask
the user anything; where you are unsure, judge against the plan and say what you assumed in your evidence.
Submit with \`submit_review\`: every finding with severity, file, line, a summary the coder can act on and its
proof, whether the tests passed, and their summary lines as evidence. If you could not run them at all (your
read-only tile, the environment), say tests_ran false and why: that is not a failure. Then you are done; this tile closes.`
}

/**
 * A reviewed PR that was rebased and whose own change came out different: the
 * reviewer looks only at what the rebase changed, not the whole PR again.
 */
function restackReviewBrief(t: Ticket, pr: StackPr, round: number,
  r: { before: { base: string; head: string }; after: { base: string; head: string } }): string {
  const p = t.plan?.prs.find((x) => x.index === pr.index)
  return `You are a fresh reviewer for ${localKeyOf(t, pr.index)}: "${p?.title}" (ticket ${t.localKey} "${t.title}"), review round ${round}.

This PR was already reviewed and found clean at ${r.before.head.slice(0, 12)} (on ${r.before.base.slice(0, 12)}). It has since
been rebased onto ${r.after.base.slice(0, 12)}, and its own change came out different, most likely where a conflict was
resolved. Review only what the rebase changed, not the whole PR again:

  git range-diff ${r.before.base}..${r.before.head} ${r.after.base}..${r.after.head}

Worktree: ${pr.worktree}. Your tile is read-only: do not edit, commit or push anything.
Check that each difference keeps the PR's behaviour and its acceptance criteria (in \`stack_brief\`), and run its test
commands on HEAD:
${list(p?.tests.run ?? [])}

A high or medium finding holds only with proof: a command that fails and its output, or the changed line that is
wrong. Raise nothing about code the rebase did not change. Never ask the user anything.
Submit with \`submit_review\`: your findings (often none), whether the tests passed, and their summary lines as
evidence; tests_ran false, saying why, if you could not run them at all (not a failure). Then you are done; this tile closes.`
}

/** A piece of work for a coder whose tile is already open (or the second half of a new tile's brief). */
export function jobText(t: Ticket, pr: StackPr, job: Job): string {
  switch (job.kind) {
    case 'code':
      return 'Start now: interface first, then the rest, then the tests.'
    case 'fix':
      return `The user asked you to look into these review findings. For each: fix it, or if it is not really an issue,
decline it with your reason. Commit, run the tests, then call \`resolve_finding\` for each (outcome "fixed" or
"declined"):
${job.findings.map((f) => `- ${f.id} [${f.severity}]${f.file ? ` ${f.file}${f.line ? `:${f.line}` : ''}` : ''}: ${f.summary}`).join('\n')}`
    case 'restack':
      return `Restack now: the branch you build on moved. Run \`git rebase --onto ${job.onto} ${job.from}\` in your worktree.
Resolve conflicts in files you own; if one is in a file you do not own, run \`git rebase --abort\` and call
\`blocked\` naming the file. Then run your tests and call \`report\` with kind "restacked", the new HEAD sha and
the evidence.${pr.prUrl ? ` Your PR (${pr.prUrl}) is already open: do not push the rebased branch until tring tells you to${job.retarget ? `; tring then points it at ${job.retarget}` : ''}.` : ''}`
    case 'push':
      return pr.prUrl
        ? `The user says push. Push your rebased branch with \`git push --force-with-lease origin HEAD\`, then call \`open_pr\`
(any title and body; your PR ${pr.prUrl} keeps its own): tring points it at \`${job.base}\`.`
        : `The user says push. Push your branch (\`git push -u origin HEAD\`), then call \`open_pr\` with a title and body:
tring opens the draft PR against \`${job.base}\`. Write the body with the pr skill if it is installed, and say it is
part of a stack and what it sits on. Never open or edit the PR yourself.`
    case 'followUp': {
      const run = t.plan?.prs.find((x) => x.index === pr.index)?.tests.run ?? []
      return `${t.localKey} was done (${job.of !== null ? `${localKeyOf(t, job.of)} is merged` : 'its PRs are merged'}), and the user asks for a follow-up:

${job.text}

This is ${localKeyOf(t, pr.index)}, a follow-up PR. Its branch is ${pr.branch}, made from origin/${job.base} (which has the merged
work), in its own worktree: ${pr.worktree}. Work only there; any earlier worktree and branch of this ticket are finished,
never commit to them. Any file of this repo may be edited for it.

Make the change, commit, run the tests${run.length ? ` (${run.join('; ')})` : ''} on that commit, and call \`report\` with kind
"tests_passing", the sha and the evidence. It is reviewed and tested, then tring pushes it and opens its PR into
${job.base}; merging it is the user's. If after looking nothing needs to change, report "tests_passing" on the unchanged
HEAD and say why in the evidence: the follow-up then closes without a PR. Never push.`
    }
    case 'change':
      return `The user looked over the built work and asks for this change to ${localKeyOf(t, pr.index)}:

${job.text}

Make it in the files you own (a change another PR's files need: \`request_change\`). Then commit, run your tests on
that commit and call \`report\` with kind "tests_passing", the sha and the evidence; it is reviewed again after,
and the PRs on yours are restacked. Where the request is open to reading, take the reading closest to the user's
words and call \`record_decision\`.`
  }
}

/**
 * For an agent that is idle while tring still waits on it: what it was doing,
 * and the tool that tells tring it is done. After a restart its conversation
 * was reopened but nothing was typed into it, so it is told that too, and to
 * read its brief again with stack_brief.
 */
export function reminderText(what: string, tool: string, restarted: boolean, handoff?: string): string {
  return restarted
    ? `tring restarted, and reopened this conversation. You were ${what}. ` +
      (handoff ? `Read your handoff first (${handoff}): where the work is, what is done and what is next. ` : 'Call `stack_brief` to read your brief and where the stack is now. ') +
      `If you had already finished, call ${tool} now. Otherwise carry on where you left off, ` +
      `and call ${tool} when you are done.`
    : `You stopped, but tring has had no report from you: you are ${what}. If you are done, call ${tool} now. ` +
      'Nobody will answer a question here: if something is unclear, make the most reasonable call consistent with the ' +
      'plan (a coder records it with `record_decision`) and carry on. Only if going on would be destructive or wasted, ' +
      'call `blocked` with the reason.'
}

export function noteText(t: Ticket, note: Note): string {
  switch (note.kind) {
    case 'revise':
      return `The user wants changes to the plan: ${note.text}\nRevise it and call submit_plan again.`
    case 'rejected':
      return `tring did not accept your report: ${note.why}`
    case 'lowerMoved':
      return `FYI: ${localKeyOf(t, note.lower)}, which you build on, moved (${note.from.slice(0, 8)} -> ${note.to.slice(0, 8)}). ` +
        'A restack is pending; keep working, tring will tell you when to rebase.'
    case 'nudge':
      return 'tring has not heard from you in a while. Summarise in a few lines where you are and what, if anything, is blocking you, then carry on or call `blocked`.'
    case 'tell':
      return `The user says: ${note.text}`
    case 'reviewComments':
      return `${note.comments.length === 1 ? 'A reviewer commented' : `Reviewers left ${note.comments.length} comments`} on ${localKeyOf(t, note.on)}'s PR ` +
        `(${note.url})${note.merged ? ', after it merged: fixes go on your follow-up branch' : ''}. Some come from an AI reviewer. Triage each one ` +
        `critically; do not apply them blindly:
${note.comments.map((c) => `- #${c.id} by ${c.author}${c.file ? ` on ${c.file}${c.line ? `:${c.line}` : ''}` : ''}:\n${c.text.split('\n').map((l) => `    ${l}`).join('\n')}`).join('\n')}

For each, check it against the code and the plan:
- A real issue: fix it as a normal change (commit, run your tests, report "tests_passing" on that commit), then call
  \`reply_review_comment\` with its id, outcome "fixed", the commit sha and what changed. tring reviews and pushes it.
- A false positive, or out of this PR's scope: change nothing; call \`reply_review_comment\` with outcome "replied" and
  the reason, briefly.
- Unsure, or a design decision that is the user's: change nothing; call \`reply_review_comment\` with outcome
  "ask_user" and the question. The user decides on a card; their answer is typed to you.
Answer every one. tring posts the replies on the PR, marked as written by tring; never post on the forge yourself.`
    case 'changeRequest': {
      const files = note.files?.length ? ` (${note.files.join(', ')})` : ''
      if (!note.id) return `${localKeyOf(t, note.from)} asks for a change in files you own${files}: ${note.what}\nIf it fits your scope, make it, commit and test.`
      return `${localKeyOf(t, note.from)} asks (${note.id}) for a change in files you own${files}: ${note.what}\n` +
        `Answer it with \`answer_request\` (id "${note.id}") soon: it waits on you. Either make the change yourself, commit ` +
        'and test, then answer "done"; or, when the change belongs in its PR (it needs code only its branch has), answer ' +
        '"lease" to let it edit the files too. Answer "decline", saying why, only when it goes against the plan: then the user decides.'
    }
    case 'peerAnswer': {
      const who = `${localKeyOf(t, note.from)} ${note.by === 'tring' ? 'was not at work, so tring answered' : 'answered'} your request`
      const said = note.note ? ` ("${note.note}")` : ''
      if (note.outcome === 'leased') return `${who}: you may edit ${note.files.join(', ')} now${said}. Make your change there, keeping clear of its lines, and carry on.`
      if (note.outcome === 'done') return `${who}: it made the change${said}. It reaches your branch when you are restacked onto it; carry on.`
      return `${who}: declined${said}. The user decides now; wait for their answer.`
    }
    case 'leased':
      return `The user lets you edit ${note.files.join(', ')}, which another PR owns. Make your change there, keeping clear of its lines, and carry on.`
    case 'interfaceChanged':
      return `The plan changed: the interface ${note.name} is now: ${note.contract}\nCode against the new contract.`
    case 'amendRejected':
      return `The user kept the interface ${note.name} as planned. Implement it as agreed.`
    case 'answer':
      return note.closed
        ? 'The user wants no more questions. Decide what is still open yourself, list those calls in the plan\'s summary ' +
          'so the user can check them, and call `submit_plan`.'
        : `The user answered question ${note.n} ("${note.question}"): ${note.answer}\n` +
          'Ask your next question with `ask_user`, or call `submit_plan` once nothing that would change the plan is left open.'
  }
}
