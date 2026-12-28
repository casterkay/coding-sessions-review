---
name: coding-sessions-review
description: Audit whether the repository at HEAD matches what the user said across their coding-agent sessions (Claude Code, Codex, Antigravity, T3 Code, OpenCode), tracing each decision and request to the code and docs. Also use to recover what the user said or an agent concluded in past sessions. Read-only.
---

# Coding sessions review

The user steers a project by talking to agents, often several at once. The audit answers one question: **does HEAD say
and do what the user said?** It ends in a report and leaves the repository as it found it.

`session-logs.ts`, in this skill's directory, exports sessions to JSON and queries the export (Node >= 24). Its header
documents every option. To recover something said in the past, do step 1, query for it, and answer with its reference.

## 1. Export

Take the window from the user ("since Monday", "the last 3 days"); without one, start at the last audit, else 3 days back.

```bash
S=<this skill's directory>/session-logs.ts
L=.agents/scratch/session-logs                 # any git-ignored directory: sessions hold private text
node $S export --out $L --since 72 --match 'newname|oldname'
```

Sessions that worked in this repository are found by themselves. `--match` adds those that ran elsewhere: give it the
product's names, **old names included**, since a renamed repository leaves its sessions under the old path.

Read the printed list. Delete the files of sessions about something else, and name in the report any harness the user
works in that was not read. OpenCode is read only with `--harness opencode`; ask the user first, because its database
also holds credentials. If a guard blocks it, report that and go on.

## 2. Collect what the user said

Read **every user message** in the export, in time order:

```bash
node $S query $L --sender user
```

In a list, read the head and tail of a long message, which is what `query` prints by itself: the middle is usually
pasted material. So read lists through `query`, not from the raw JSON. Open the full message by its id when the user's
own words may lie in the middle (replies typed between pasted passages) or a statement depends on it.

Read an agent's response only when a user message needs it, by its id. Ids run through the whole session, so what the
user was replying to in `7c1e4a90#12` is usually `#11`:

```bash
node $S query $L --id 7c1e4a90#11
```

Look one up when the user's words depend on it ("yes", "1. the first", "drop that"), or to see whether a question was
answered. Look up each session's last message too, whose id is the session's message count in `list`: it may be an
agent's question still waiting for the user. To find who else spoke of a topic, use `--search 'invoice|billing'`.

Turn the messages into a list of **statements**, each with its reference (`7c1e4a90#12`):

- **Decision, request, constraint or correction:** what must now be true of the repository.
- **Question:** what the user asked, and whether an agent answered it.

A statement is the user's own words, or an agent's proposal the user accepted. The latest word wins: when the user
changed course, keep the later statement and note what it replaced, since leftovers of the old one are findings.

This step is done when every user message has yielded statements or been judged to hold none.

## 3. Trace each statement to HEAD

Look in the code, docs, decision records and configuration at HEAD, and give each statement one verdict:

- **Aligned:** HEAD does or says it. Cite `path:line` or the commit.
- **Missing:** nothing at HEAD reflects it.
- **Partial:** some of it, or some of the places it applies to.
- **Contradicted:** HEAD does or says otherwise.
- **Leftover:** the new decision is in, and traces of the one it replaced remain. Search for the old term everywhere.
- **In flight:** only in the working tree, a branch or an open pull request.

An agent's report that something is done is a claim: check it at HEAD. A document that states a decision does not show
that the code follows it, so check both where both exist.

## 4. Trace HEAD back to the user

Go through the window's commits (`git log --since`, then the diffs). For each choice a user would notice, find the
statement behind it. One without a statement is **unasked**: an agent's assumption the user has not seen as such.

## 5. Report

In this order, in plain language, as lists:

1. **Verdict:** in one or two sentences, how well HEAD matches and what matters most.
2. **Scope:** the window, HEAD's commit, sessions and messages read per harness, and what was not read.
3. **Mismatches,** most consequential first: the user's words with their reference, what HEAD has with `path:line`, and
   the fix you recommend.
4. **Unasked choices** for the user to confirm or reverse.
5. **Unanswered:** the user's questions no agent answered, and agents' questions still waiting for the user.
6. **Aligned:** a count, and one line per area.

Then stop. The user picks which mismatches to fix.
