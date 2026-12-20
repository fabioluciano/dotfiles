# MCP tool selection

When an MCP server below fits the task and its tool is available, use it before a shell or web workaround. Call the exact tool name from the session inventory and follow its schema. If the tool is missing, fails, or cannot answer, use the appropriate fallback. Repeat calls when they answer distinct questions. Do not call tools to meet a quota.

| Server | When to use it |
| --- | --- |
| `codegraph` | In an indexed repository, start with `mcp__codegraph_explore` for code structure, call paths, and change impact. Use a narrower graph tool for a specific follow-up. Use `grep`, `glob`, or `read` for literal text, unindexed files, or gaps in the graph. |
| `git` | Inspect local repository status, diffs, history, and commits. Verify that the server targets the intended checkout. Use the Git CLI if the server lacks the operation or targets a different checkout. |
| `github` | Read GitHub issues, pull requests, reviews, and workflow runs. Create or update GitHub resources only when the user explicitly requests it. |
| `gitmcp` | Fetch documentation or inspect source from a known public GitHub repository. Prefer it over general web search for repository-specific questions. |
| `gh_grep` | Find real usage examples across public GitHub repositories. Search for literal code or API syntax, not natural-language questions. Never send private code or secrets as search terms. |
| `playwright` | Use a real browser when the task requires interaction, rendered state, or screenshots. Use a fetch tool for static text. |
