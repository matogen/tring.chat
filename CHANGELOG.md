# Changelog

## 1.0.1 — 2026-12-16

### Fixed

- **The Orchestrator agent's terminal could come back black.** The command centre's
  terminal pane showed only a cursor in the top-left corner, with the scrollbar stuck at
  the top, until you switched to another tab and back. The one real terminal moves
  between the ring, the agent pane and a workspace's Terminals tab, and any of them can
  be hidden while output keeps arriving: the ring under the command centre, the command
  centre under Usage. xterm does not draw while its screen cannot be seen, and it sets
  its scrollbar position into an element with no layout, where the browser drops it.
  Nothing told it to redraw when the pane appeared again. The terminal now watches its
  box with a ResizeObserver and an IntersectionObserver. When it is shown again or
  resized, it is refitted, the PTY is told the new size, and the whole screen and
  scrollbar are redrawn from the buffer, without waiting for more output. The same
  redraw runs when the window comes back to the front, when the terminal is re-hosted
  (even into the pane it was already in), and after a lost WebGL context is replaced.

### Added

- **Workspace Orchestrator**: a tab in each workspace, next to Context, with an
  orchestrator conversation scoped to that one workspace. Use it to add or change small
  tasks, comment, @mention agents, reassign work and ask how the team is doing. Its tools
  are that workspace's only. It is started the first time the tab opens, resumes after a
  restart of tring, and ends when the workspace is deleted. It is a separate
  conversation from the team lead, and the board keeps the two from double-assigning.
  Desktop only for now. See the README's Super-Orchestrator section.

## 1.0.0 — 2026-12-15

- The Super-Orchestrator: team workspaces, their board, plan approval, the background
  team lead and workspace deletion.
