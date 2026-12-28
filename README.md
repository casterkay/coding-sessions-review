# coding-sessions-review

Check that your repository matches what you told your coding agents.

When you steer a project through many agent sessions, decisions get lost: a request nobody finished, an old term that
survived a rename, a choice an agent made for you. This is an agent skill with one script. The script
exports your sessions to JSON and queries them; the skill has your agent trace each thing you said to the code and docs
at HEAD, and report the mismatches.

It reads Claude Code, Codex, Antigravity, T3 Code and OpenCode sessions from your own disk. The script makes no network calls.

## Install

As a Claude Code plugin:

```bash
claude plugin marketplace add casterkay/coding-sessions-review
claude plugin install coding-sessions-review@coding-sessions-review
```

For another agent, copy `skills/coding-sessions-review` into its skills directory. The script needs Node 24 or later and
has no dependencies.

Then ask your agent: *"Audit the repo against my session logs from the last 3 days."*

## Use the script yourself

```bash
S=skills/coding-sessions-review/session-logs.ts

# From inside a repository: its sessions of the last 72 hours, and any that mention the project's old name
node $S export --out /tmp/logs --since 72 --match 'oldname'

node $S list /tmp/logs
node $S query /tmp/logs --sender user                 # only what you said; long messages lose their middle
node $S query /tmp/logs --id 7c1e4a90#12              # one message in full; #10-14 for a range
node $S query /tmp/logs --search 'pricing' --json     # text search (a regular expression), as JSON lines
```

Each session becomes one file:

```json
{
  "id": "7c1e4a90",
  "harness": "claude",
  "title": "Checkout redesign",
  "directories": ["/home/me/shop"],
  "messages": [
    {"id": 1, "sender": "user", "at": "2026-12-25T11:54:26.000Z", "message": "Drop the coupon field."},
    {"id": 2, "sender": "agent", "at": "2026-12-25T11:58:22.000Z", "message": "Removed it from the form and the API."}
  ]
}
```

- **`directories`** lists every directory the session worked in, starting with the one it was opened in.
- **User messages** are the prompts you typed or queued, slash commands that carry an instruction, and your answers to
  an agent's questions. Tool output, notifications, injected context and client commands such as `/compact` are left out.
- **Agent messages** are each turn's final response, without the narration between tool calls. An interrupted turn has
  none.
- Sessions are exported whole, so a message keeps its id, such as `7c1e4a90#12`, when you export again.
- Subagents and headless runs are left out.

**Exports contain your private conversations.** Keep them out of git.

## Where sessions are read from

- **Claude Code:** `~/.claude/projects`
- **Codex:** `~/.codex/sessions` and `archived_sessions`. Transcripts from before Codex labelled the parts of a user
  message (seen up to September 2025) yield no messages.
- **Antigravity:** `~/.gemini/antigravity-cli` and `~/.gemini/antigravity`. Conversations without a saved transcript are
  skipped.
- **T3 Code:** `~/.t3/userdata/statev2.sqlite`. A thread whose session another harness above exported is not repeated.
  It records no answers to agents' questions, and in imported history an interrupted turn keeps its last reply.
- **OpenCode:** `~/.local/share/opencode/opencode.db`, version 2, only with `--harness opencode`, because that database
  also holds credentials. Written from OpenCode's source and tested on synthetic data, not yet on a real database.

These are the tools' internal formats and can change with any release.

## Develop

```bash
node --test
```

MIT license.
