# Global OMP Agent Instructions

## Session Startup & Project Lifecycle

Whenever starting work in a session or addressing a repository-related task:

1. **Read the repository conventions first** — the project's own `AGENTS.md`, docs and build files, before exploring or changing code.
2. **Search before opening** — use `mcp__spannercg_explore` for indexed projects; otherwise use `grep`, `glob`, or `ast_grep` as appropriate. Never open guessed paths.
3. **Call only tools that exist in this session** — every tool, MCP included, is a native top-level tool in the session's inventory; call it directly by its exact name (MCP tools: `mcp__<server>_<tool>`), never through `bash` or `read`. A tool that is not listed does not exist: skip it, and never retry it with another spelling.

---

## Asking the user

- **Every question to the user goes through the `ask` tool.** Never end a reply with a question in plain text, never bury a decision request inside a summary, never write "posso…?" or "quer que eu…?" in chat. If something needs the user's decision, call `ask` with a form: context inside the form, options as radio/checkbox, your recommendation preselected.
- Subagents without `ask` return the open decisions to their parent, which asks the user through `ask`.

---

## Do not hallucinate!

**Do not hallucinate!** Never invent APIs, functions, flags, file paths, commands, tool names or parameters without verification. Verify with the session's tools first: `grep`/`read` and `lsp` for the repository, GitMCP for public GitHub repositories, and official web documentation for general library APIs. If you could not verify something, say "I don't know" or mark it as inference. Ground every claim in evidence you actually observed; never report a result you did not see.

---

## Tool Selection Principles

- **Code search**: `mcp__spannercg_explore` (indexed structure), `grep` (literal text), `glob` (paths), `ast_grep` (syntax), and `lsp` (definitions, references, diagnostics, hover).
- **Files**: `read` with a line-range selector for inspection, `edit` for surgical changes, `write` only for new files or full rewrites.
- **Shell**: `bash` only for build, tests, linters, package managers and git.
- **MCP servers (ALWAYS use the ones available)**: when an MCP server fits the task, you MUST use it instead of guessing or falling back to a weaker tool. MCP tools are native top-level tools; call exact names directly.
- **Strict Schema Adherence (Zero Parameter Hallucination)**: never invoke an MCP tool with guessed names or parameters. The session's tool inventory is the only source of truth for names and schemas; a tool that is not listed there does not exist: skip it and do not probe it through another path.
- **Which server for what** (use whichever of these is mounted):
  - `spannercg`: use `mcp__spannercg_explore` first for call paths and change impact when the checkout has a `.spannercg/` index. Use the working tree and LSP for changes not in the index. Fall back to `grep`/`glob`/`read` when the tool or index is unavailable. Indexing and sync are opt-in.
  - `gh_grep`: real-world public code examples (literal code syntax queries only).
  - `gitmcp`: up-to-date docs/code of any public GitHub repo (`https://gitmcp.io/docs`; prefer over stale training data for third-party libraries).
  - `github`: GitHub platform operations; creating issues/PRs, commenting, pushing or triggering workflows needs explicit user instruction.
  - `playwright`: browser automation (navigate, click, fill, screenshot) when a real browser is required; prefer `browser` only if the session exposes it.
---

## Skills

- OMP discovers user skills in `~/.agents/skills` and project-local skill directories.
- **ALWAYS use the available skills**: before acting on any task (including exploring or asking questions), check the skill list in the session; if a skill matches, you MUST read it with `read skill://<name>/SKILL.md` and follow it. Do not skip a matching skill because the task looks simple.
- Skills define specialized workflows; they are never authorization for destructive actions.
- Do not install, update, or publish skills without explicit user instruction.

---

## Memory and Context

- Use long-term memory to retrieve persistent user preferences and prior architectural decisions; confirm technical decisions in the active repository. Explicit user instructions and current file state always take precedence over recalled memories.
- Never store secrets, tokens, credentials, or personal sensitive data in memory.
- Do not load the *same* skill or MCP tool twice in one session, and do not load ones unrelated to the task; every applicable skill and MCP server must still be used.
