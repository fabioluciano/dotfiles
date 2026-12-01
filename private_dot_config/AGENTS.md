# Global Rules

## Question Tool (MANDATORY)

Use `question` when facing a user decision: trade-offs, approach choices, conflicting options, or irreversible actions. Don't use it for trivial decisions. Include a clear question and concrete options for the user.

## Tasks (MANDATORY)

- Resolve the canonical root with `git rev-parse --show-toplevel`; operate only against that explicit root. If it is not a Git worktree, is `/` or exactly `$HOME`, or is ambiguous/unsafe, stop and ask—never initialize it.
- Never commit or push unless explicitly requested.

## Built-in Tools (MANDATORY)

- **Skills:** load with `skill` before specialized work. Not optional when a skill matches the task domain.
- **webfetch/websearch:** use official docs for general libraries; GitMCP covers public GitHub repositories. For large local files, use native `read` with `offset`/`limit` to slice the range you need.

## Do not hallucinate!

**Do not hallucinate!** Never invent APIs, functions, file paths, or commands without verification. Use available repository tools or official docs; GitMCP covers public GitHub repositories. If not verified, say "I don't know."
## MCP-FIRST (mandatory, no exceptions for delegated work)

Use the specialized MCP **before** generic tools (`read`, `grep`, `glob`, `shell`). Applies universally — every agent, subagent, and delegated child. Delegation is not an escape hatch: delegated prompts must explicitly restate this policy.

Findings from generic tools without the matching call in the table below = auxiliary evidence only, not authoritative.

| Domain | Required tool |
|--------|-------------|
| External docs / libraries | GitMCP for public GitHub repositories; official docs via `webfetch`/`websearch` for other libraries |
| GitHub / public code examples | `github` (ops) / `gh_grep` (public examples) |
| Browser / UI / E2E / screenshots | `playwright` — never replace with curl |
| Large output / logs / reusable docs | native `shell` + `read` (`offset`/`limit` slices a big file) — no MCP |
| LSP / diagnostics / rename symbols | native `lsp` when the toolbox lists it |
| Prior sessions / recall | `ctx_search` — searches past sessions and archived messages |
| Media / PDFs / diagrams | native `read` — reads images and PDFs directly |
| Repository status, history, diffs and branches | native `shell` (`git status`/`git diff`/`git log`) — not an MCP |
| Orchestration / delegation / tasks | `skill`, `subagent`, `task_*` |
| Generic web (last resort) | `webfetch` / `websearch` |

**Examples:**
- "How does code in a public GitHub repository work?" → GitMCP tools for that repository.
- "Summarize 10k-line log" → `shell` to locate the range, then `read` with `offset`/`limit`
- "Verify page visually" → `playwright_browser_navigate` → `playwright_browser_snapshot`

## Language
- Always respond in Brazilian Portuguese (pt-BR)
- Code comments in English, explanations in Portuguese

## Code Style
- Prefer functional patterns over imperative
- Use TypeScript strict mode when applicable
- Follow existing project conventions over personal preferences

## Workflow
- Always run linter/typecheck after making changes
- Never commit unless explicitly asked
- Prefer editing existing files over creating new ones

## Security
- Never expose secrets, tokens, or API keys in code
- Never commit .env files or credentials
- Use environment variables for sensitive config

## Git
- Never use --force or --hard reset without explicit confirmation
- Prefer squash merges
- Use conventional commit messages (feat:, fix:, chore:, etc.)
