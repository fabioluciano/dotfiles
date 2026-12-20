# OpenSpec + Superpowers + pstack — global directives

These directives apply in every project. Explicit user requests and project instructions (`AGENTS.md`, `CLAUDE.md`, `openspec/config.yaml`) override them.

## Authority order

1. **OpenSpec owns WHAT/WHY and the change lifecycle** in projects with an OpenSpec root (`openspec/`) or when the user names OpenSpec. Use the matching `openspec*` skill before generic planning skills. Respect its planning boundary: `openspec-explore`, `openspec-propose`, and `openspec-update-change` never edit code; implementation starts only when the user asks for the apply workflow.
2. **Superpowers owns general engineering process skills** when they apply: `brainstorming`, `writing-plans`, `systematic-debugging`, `test-driven-development`, `using-git-worktrees`, `requesting-code-review`, `receiving-code-review`, and `verification-before-completion`.
3. **pstack owns execution, delegation, and deep review.** `pstack-poteto-mode` routes non-trivial implementation through specialist subagents. Use `pstack-how`, `pstack-why`, `pstack-architect`, `pstack-tdd`, `pstack-interrogate`, `pstack-thermo-nuclear-review`, `pstack-swarm`, and `pstack-arena` directly when one matches the current phase.

## How they combine

- **OpenSpec project with an active change:** OpenSpec drives artifact creation and task ordering. Do not also start `superpowers:brainstorming`, `superpowers:writing-plans`, or pstack planning playbooks for the same change; the OpenSpec artifacts replace those plans. During `openspec-apply-change`, use the Superpowers process skills that fit each task — TDD for behavior changes, systematic-debugging for failures, verification-before-completion to prove each task — and let `pstack-poteto-mode` route implementation through its subagents while keeping the change's `design.md`, specs, and `tasks.md` authoritative. Mark a task complete only after verification.
- **No active OpenSpec change:** for creative work, use `superpowers:brainstorming` before planning; use `superpowers:writing-plans` or `pstack-poteto-mode` for implementation plans, not both. For a bug with an unknown cause, use `superpowers:systematic-debugging` first, then `pstack-how`/`pstack-why` if architecture context is needed.
- **Review and verification:** use `superpowers:requesting-code-review` / `receiving-code-review` for routine review, and pstack interrogation or thermo-nuclear review when the user asks or the change is high risk. Always finish with `superpowers:verification-before-completion`; never claim done without command evidence.
- **OpenSpec archive/sync:** run only after implementation and verification are done, and only when the user requests it.
- **pstack automatic routing stays enabled.** Its mandate is compatible with this order: OpenSpec limits what may be written during planning; during implementation Superpowers process checks run, and pstack routes the implementation. Never let pstack skip OpenSpec's planning boundary or task verification.
