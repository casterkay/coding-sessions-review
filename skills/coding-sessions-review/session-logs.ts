/**
 * Exports coding-agent sessions to JSON, one file per session, and queries the files: the script of the
 * `coding-sessions-review` skill. Node >= 24, no dependencies.
 *
 *   node session-logs.ts export --out DIR [--since WHEN] [--match REGEX] [--session ID,...] [--harness NAME,...]
 *   node session-logs.ts list DIR
 *   node session-logs.ts query DIR [--id REF,...] [--sender user|agent] [--search REGEX] [--session ID,...] [--since WHEN] [--json]
 *
 * WHEN is an ISO date or a number of hours. REF is `session#message` or a range, `session#first-last`.
 *
 * `export` takes the sessions with a message since WHEN that worked in the current repository (its primary tree or a
 * worktree inside it) or whose directories, title or user messages match `--match`; `--session` names sessions instead.
 * A session is always exported whole, so a message keeps its id from one export to the next.
 *
 * A user message is a prompt the user typed, one queued while the agent worked, a slash command that carries an
 * instruction, or an answer to an agent's question (T3 Code records none). An agent message is a turn's final response:
 * the text the harness marks as ending the turn. Subagents and headless runs are left out: their prompts are not the
 * user's.
 *
 * T3 Code drives the other harnesses: its copy of a session one of them exported adds only its directories and title.
 *
 * OpenCode is read only when `--harness` names it: its database also holds credentials, and a guard may protect it.
 */
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {basename, dirname, join} from 'node:path';
import type {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {zstdDecompressSync} from 'node:zlib';

export type Sender = 'user' | 'agent';
export type Turn = Readonly<{sender: Sender; at: string; message: string}>;
export type Transcript = Readonly<{id: string; harness: string; title: string | null; directories: readonly string[]; turns: readonly Turn[];
  /** Other harnesses' sessions of the same conversation, as `harness id`. */
  copyOf?: readonly string[]}>;

/** An exported file. A message's id counts from 1 within its session. */
export type Session = Readonly<{id: string; harness: string; title: string | null; directories: readonly string[]; messages: readonly (Turn & {id: number})[]}>;

/** A transcript line or a database value, in the harness's own shape. */
type Json = Record<string, any>;

// ---------------------------------------------------------------------------------------------------------- Claude Code

// Text Claude Code writes into the user's turn: command and shell output, notifications, other sessions' messages.
const GENERATED = ['<local-command-', '<bash-', '<task-notification>', '<system-reminder>', '[Request interrupted by user', 'Another Claude session sent a message:'];

// Commands that steer the client and say nothing about the project.
const CLIENT = /^\/(clear|compact|config|context|cost|effort|exit|fast|help|login|logout|mcp|model|permissions|plugin|reload-plugins|resume|status|usage)\b/;

export function claudeTranscript(id: string, records: readonly Json[]): Transcript | null {
  if (records.some(({entrypoint}) => String(entrypoint).startsWith('sdk'))) return null;
  const turns: Turn[] = [], directories = new Set<string>();
  let title: string | null = null, custom: string | null = null, last: string | undefined;
  const user = (at: string, content: unknown) => {
    const message = claudePrompt(plainText(content));
    if (message !== '') turns.push({sender: 'user', at, message});
  };
  for (const record of records) {
    title = record.aiTitle ?? title;
    custom = record.customTitle ?? custom;
    if (record.cwd !== undefined) directories.add(record.cwd);
    if (record.isSidechain === true || record.timestamp === undefined) continue;
    const at: string = record.timestamp, content = record.message?.content;
    if (record.type === 'assistant' && record.message.stop_reason === 'end_turn' && record.isApiErrorMessage !== true) {
      const text = plainText(content);
      if (text === '') continue;

      // A message is written one content block per line.
      const joined = record.message.id !== undefined && record.message.id === last ? `${turns.pop()!.message}\n\n${text}` : text;
      last = record.message.id;
      turns.push({sender: 'agent', at, message: joined});
    } else if (record.type === 'user') {
      const answers = Object.entries(record.toolUseResult?.answers ?? {});
      if (answers.length > 0) turns.push({sender: 'user', at, message: answered(answers)});
      else if (fromHuman(record) && record.isMeta !== true && record.isCompactSummary !== true) user(at, content);
    } else if (record.type === 'attachment' && record.attachment?.type === 'queued_command') {
      if (fromHuman(record.attachment) && record.attachment.commandMode !== 'task-notification') user(at, record.attachment.prompt);
    }
  }
  return {id: id.slice(0, 8), harness: 'claude', title: custom ?? title, directories: [...directories], turns};
}

const fromHuman = ({origin}: Json) => (origin?.kind ?? 'human') === 'human';

/** The user's words in a user line: a slash command as `/name args`, nothing for generated text. */
function claudePrompt(text: string): string {
  const name = text.startsWith('<command-') ? /<command-name>(.*?)<\/command-name>/.exec(text)?.[1] : undefined;
  const prompt = name === undefined ? text : `${name} ${/<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1] ?? ''}`.trim();
  return CLIENT.test(prompt) || GENERATED.some((prefix) => prompt.startsWith(prefix)) ? '' : prompt;
}

/** The text of a message's content; a tool call or result has none. */
function plainText(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  return ((content ?? []) as Json[]).flatMap(({type, text}) => type === 'text' ? [text] : type === 'image' ? ['[image]'] : []).join('\n').trim();
}

const answered = (pairs: readonly (readonly [string, unknown])[]) => pairs.map(([question, answer]) => `Q: ${question}\nA: ${answer}`).join('\n\n');

// ---------------------------------------------------------------------------------------------------------------- Codex

export function codexTranscript(records: readonly Json[]): Transcript | null {
  const meta = records.find(({type}) => type === 'session_meta')?.payload;
  if (meta === undefined || typeof meta.source === 'object' || meta.source === 'exec') return null;
  const turns: Turn[] = [], directories = new Set<string>([meta.cwd]);
  for (const {type, timestamp: at, payload} of records) {
    if (type === 'turn_context' && payload.cwd !== undefined) directories.add(payload.cwd);
    if (type !== 'response_item' || payload.type !== 'message') continue;

    // Codex labels each part of a user message; only `user.text` is typed, the rest is injected context.
    const kinds: string[] = payload.internal_chat_message_metadata_passthrough?.content_item_kinds ?? [];
    const parts: Json[] = payload.role === 'user' ? payload.content.filter((_: Json, index: number) => kinds[index] === 'user.text')
      : payload.phase === 'final_answer' ? payload.content : [];
    const message = parts.map(({text}) => text ?? '').join('\n').trim();
    if (message !== '') turns.push({sender: payload.role === 'user' ? 'user' : 'agent', at, message});
  }

  // The first 13 characters hold the whole timestamp of a UUIDv7; sessions a minute apart share the first 8.
  return {id: meta.id.slice(0, 13), harness: 'codex', title: null, directories: [...directories], turns};
}

// ---------------------------------------------------------------------------------------------------------- Antigravity

export function antigravityTranscript(id: string, title: string | null, directories: readonly string[], steps: readonly Json[]): Transcript {
  const turns: Turn[] = [];
  let questions: Json[] = [];
  for (const {type, status, created_at: at, content = '', tool_calls: calls = []} of steps) {
    if (type === 'USER_INPUT') {
      const message = (/<USER_REQUEST>([\s\S]*)<\/USER_REQUEST>/.exec(content)?.[1] ?? content).trim();
      if (message !== '') turns.push({sender: 'user', at, message});
    } else if (type === 'PLANNER_RESPONSE') {
      questions = calls.find(({name}: Json) => name === 'ask_question')?.args?.questions ?? [];
      if (status === 'DONE' && calls.length === 0 && content.trim() !== '') turns.push({sender: 'agent', at, message: content.trim()});
    } else if (questions.length > 0 && /^A1: /m.test(content)) {
      const answers: string[] = content.split(/^A\d+: /m).slice(1);
      turns.push({sender: 'user', at, message: answered(answers.map((answer, index) => [questions[index]?.question ?? '?', answer.trim()]))});
      questions = [];
    }
  }
  return {id: id.slice(0, 8), harness: 'antigravity', title: title === '' ? null : title, directories, turns};
}

// ------------------------------------------------------------------------------------------------------------- OpenCode

export function openCodeTranscripts(database: DatabaseSync, since: number): Transcript[] {
  const messages = database.prepare(`SELECT id, type, time_created, data FROM session_message WHERE session_id = ? AND type IN ('user', 'assistant') ORDER BY seq`);
  const parts = database.prepare('SELECT data FROM session_part WHERE message_id = ? ORDER BY ordinal');
  const sessions = database.prepare('SELECT id, title, directory FROM session_v2 WHERE parent_id IS NULL AND time_updated >= ?').all(since) as Json[];
  return sessions.map(({id, title, directory}) => {
    const turns: Turn[] = [];
    for (const row of messages.all(id) as Json[]) {
      const at = new Date(row.time_created).toISOString(), data: Json = JSON.parse(row.data);
      if (row.type === 'user') {
        if (data.text.trim() !== '') turns.push({sender: 'user', at, message: data.text.trim()});
        continue;
      }

      // Content lives in part rows, or inline in messages from before OpenCode split them out.
      const content: Json[] = [...(parts.all(row.id) as Json[]).map((part) => JSON.parse(part.data)), ...(data.content ?? [])];
      for (const {type, name, state} of content) {
        const answers: string[][] | undefined = type === 'tool' && name === 'question' ? state.metadata?.answers : undefined;
        if (answers !== undefined) turns.push({sender: 'user', at, message: answered(answers.map((answer, index) => [state.input.questions[index].question, answer.join(', ')]))});
      }
      const message = plainText(content);
      if (data.finish === 'stop' && message !== '') turns.push({sender: 'agent', at, message});
    }
    return {id, harness: 'opencode', title, directories: [directory], turns};
  });
}

// -------------------------------------------------------------------------------------------------------------- T3 Code

/** The id each harness's own export gives a session. */
const NATIVE: Record<string, (id: string) => string> = {
  claudeAgent: (id) => `claude ${id.slice(0, 8)}`, codex: (id) => `codex ${id.slice(0, 13)}`, antigravity: (id) => `antigravity ${id.slice(0, 8)}`, opencode: (id) => `opencode ${id}`,
};

export function t3Transcripts(database: DatabaseSync, since: number): Transcript[] {
  const threads = database.prepare(`SELECT t.thread_id AS id, t.title, p.workspace_root AS root, json_extract(t.payload_json, '$.worktreePath') AS worktree
    FROM orchestration_v2_projection_threads t LEFT JOIN projection_projects p USING (project_id)
    WHERE coalesce(json_extract(t.payload_json, '$.lineage.relationshipToParent'), '') != 'subagent'
      AND t.thread_id IN (SELECT thread_id FROM orchestration_v2_projection_messages WHERE updated_at >= ?)`).all(new Date(since).toISOString()) as Json[];
  const messages = database.prepare(`SELECT role, run_id AS run, streaming, m.created_at AS at, status,
      json_extract(m.payload_json, '$.createdBy') AS author, json_extract(m.payload_json, '$.text') AS text
    FROM orchestration_v2_projection_messages m LEFT JOIN orchestration_v2_projection_runs r USING (run_id) WHERE m.thread_id = ? ORDER BY m.created_at, m.rowid`);
  const natives = database.prepare(`SELECT driver, json_extract(payload_json, '$.nativeThreadRef.nativeId') AS id
    FROM orchestration_v2_projection_provider_threads WHERE thread_id = ? AND owner_node_id IS NULL`);
  return threads.map(({id, title, root, worktree}) => {
    const rows = messages.all(id) as Json[], turns: Turn[] = [];

    // A turn's final response is the last text of its run; history imported from before runs has one turn per prompt.
    const finals = new Map<unknown, Json>();
    let prompts = 0;
    for (const row of rows) {
      if (row.role === 'user') prompts += 1;
      else if (row.text.trim() !== '') finals.set(row.run ?? prompts, row);
    }
    const last = new Set(finals.values());
    for (const row of rows) {
      const text: string = row.text.trim();

      // Imported history holds what the original harness injected, under the user's name.
      const message = row.role === 'user'
        ? row.author === 'user' && !text.startsWith('# AGENTS.md instructions') ? claudePrompt(text) : ''
        : last.has(row) && row.streaming === 0 && (row.run === null || row.status === 'completed') ? text : '';
      if (message !== '') turns.push({sender: row.role === 'user' ? 'user' : 'agent', at: row.at, message});
    }
    const copyOf = (natives.all(id) as Json[]).filter((native) => native.id !== null).map((native) => NATIVE[native.driver]?.(native.id) ?? native.driver);

    // An imported thread is named after its native session; 13 characters are unique for both kinds of UUID.
    const directories = [worktree, root].filter((directory) => directory !== null);
    return {id: id.slice(id.lastIndexOf(':') + 1).slice(0, 13), harness: 't3code', title, directories, turns, copyOf};
  });
}

// ------------------------------------------------------------------------------------------------- Reading transcripts

let unreadable = 0;

function readLines(path: string): Json[] {
  const bytes = readFileSync(path);
  return (path.endsWith('.zst') ? zstdDecompressSync(bytes) : bytes).toString('utf8').split('\n').flatMap((line) => {
    if (line === '') return [];
    try {
      return [JSON.parse(line)];
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      unreadable += 1;
      return [];
    }
  });
}

const changedSince = (path: string, since: number) => statSync(path).mtimeMs >= since;

/** node:sqlite warns that it is experimental when loaded, so it is loaded only when a harness needs it. */
async function openDatabase(path: string): Promise<DatabaseSync> {
  const {DatabaseSync} = await import('node:sqlite');
  return new DatabaseSync(path, {readOnly: true});
}

const HARNESSES: Record<string, (since: number) => Promise<(Transcript | null)[]>> = {
  claude: async (since) => {
    const projects = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects');
    if (!existsSync(projects)) return [];

    // Transcripts sit directly in a project's directory; deeper ones are subagents'.
    const paths = readdirSync(projects, {withFileTypes: true}).filter((entry) => entry.isDirectory())
      .flatMap(({name}) => readdirSync(join(projects, name)).filter((file) => file.endsWith('.jsonl')).map((file) => join(projects, name, file)));
    return paths.filter((path) => changedSince(path, since)).map((path) => claudeTranscript(basename(path), readLines(path)));
  },
  codex: async (since) => {
    const home = process.env.CODEX_HOME ?? join(homedir(), '.codex');
    const paths = ['sessions', 'archived_sessions'].map((name) => join(home, name)).filter((directory) => existsSync(directory))
      .flatMap((directory) => readdirSync(directory, {recursive: true, encoding: 'utf8'}).filter((name) => /\.jsonl(\.zst)?$/.test(name)).map((name) => join(directory, name)));

    // A session resumed from an earlier point continues in a second file named after the same session.
    const sessions = Map.groupBy(paths.sort((left, right) => basename(left).localeCompare(basename(right))), (path) => /[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/.exec(basename(path))?.[0]);
    return [...sessions.values()].filter((files) => files.some((path) => changedSince(path, since))).flat().map((path) => codexTranscript(readLines(path)));
  },
  antigravity: async (since) => {
    const transcripts: Transcript[] = [];
    for (const name of ['antigravity-cli', 'antigravity']) {
      const home = join(homedir(), '.gemini', name), index = join(home, 'conversation_summaries.db');
      if (!existsSync(index)) continue;
      const database = await openDatabase(index);
      const conversations = database.prepare('SELECT conversation_id AS id, title, workspace_uris AS uris FROM conversation_summaries WHERE nesting_depth = 0').all() as Json[];
      database.close();
      for (const {id, title, uris} of conversations) {
        const path = join(home, 'brain', id, '.system_generated/logs/transcript_full.jsonl');
        if (!existsSync(path) || !changedSince(path, since)) continue;
        const directories = (JSON.parse(uris || '[]') as string[]).map((uri) => uri.startsWith('file:') ? fileURLToPath(uri) : uri);
        transcripts.push(antigravityTranscript(id, title, directories, readLines(path)));
      }
    }
    return transcripts;
  },
  opencode: async (since) => {
    const path = join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local/share'), 'opencode/opencode.db');
    if (!existsSync(path)) return [];
    const database = await openDatabase(path);
    const transcripts = openCodeTranscripts(database, since);
    database.close();
    return transcripts;
  },
  t3code: async (since) => {
    const path = join(homedir(), '.t3/userdata/statev2.sqlite');
    if (!existsSync(path)) return [];
    const database = await openDatabase(path);
    const transcripts = t3Transcripts(database, since);
    database.close();
    return transcripts;
  },
};

// ----------------------------------------------------------------------------------------------------------- Exporting

/** One session per id, its messages numbered: transcripts of one session join, and a prompt resent at once counts once. */
export function sessionsOf(transcripts: readonly Transcript[]): Session[] {
  const key = ({harness, id}: Transcript) => `${harness} ${id}`;
  const spoken = new Set(transcripts.filter(({turns}) => turns.length > 0).map(key));
  const isCopy = ({copyOf = []}: Transcript) => copyOf.length > 0 && copyOf.every((native) => spoken.has(native));

  // A copy joins the sessions it copies, adding where it worked but none of its messages.
  const copies = transcripts.filter(isCopy).flatMap((copy) => copy.copyOf!.map((native) => {
    const [harness, id] = native.split(' ') as [string, string];
    return {...copy, harness, id, turns: []};
  }));
  return [...Map.groupBy([...transcripts.filter((transcript) => !isCopy(transcript)), ...copies], key).values()].flatMap((group) => {
    const turns: Turn[] = [], seen = new Set<string>();
    for (const turn of group.flatMap((transcript) => transcript.turns)) {
      const key = `${turn.sender} ${turn.at} ${turn.message}`, previous = turns.at(-1);
      if (seen.has(key)) continue;
      seen.add(key);
      if (turn.sender === 'user' && previous?.sender === 'user' && previous.message === turn.message) turns.pop();
      turns.push(turn);
    }
    const {id, harness} = group[0]!, title = group.find((transcript) => transcript.title !== null)?.title ?? null, directories = [...new Set(group.flatMap((transcript) => transcript.directories))];
    return turns.length === 0 ? [] : [{id, harness, title, directories, messages: turns.map((turn, index) => ({id: index + 1, ...turn}))}];
  });
}

export function belongs({directories, title, messages}: Session, root: string | null, match: RegExp | null): boolean {
  if (root !== null && directories.some((directory) => directory === root || directory.startsWith(`${root}/`))) return true;
  return match !== null && [...directories, title ?? '', ...messages.filter(({sender}) => sender === 'user').map(({message}) => message)].some((text) => match.test(text));
}

/** The repository's primary tree, from any of its worktrees; null outside a repository. */
function repository(): string | null {
  try {
    return dirname(execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']}).trim());
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------------------------------------------------ Querying

export type Query = Readonly<{ids?: readonly string[]; sender?: string; search?: RegExp; sessions?: readonly string[]; since?: number}>;
export type Found = Session['messages'][number] & {session: string};

/** The messages that meet every condition given, in time order. */
export function find(sessions: readonly Session[], {ids, sender, search, sessions: names, since = 0}: Query): Found[] {
  const ranges = ids?.map((ref) => {
    const [, session, first, last] = /^(.+)#(\d+)(?:-(\d+))?$/.exec(ref) ?? [];
    if (session === undefined) throw new Error(`--id takes session#message or session#first-last; got ${ref}`);
    return {session, first: Number(first), last: Number(last ?? first)};
  });
  return sessions.filter(({id}) => names === undefined || names.some((name) => id.startsWith(name)))
    .flatMap((session) => session.messages.map((message) => ({session: session.id, ...message})))
    .filter(({session, id}) => ranges === undefined || ranges.some((range) => session.startsWith(range.session) && id >= range.first && id <= range.last))
    .filter((message) => (sender === undefined || message.sender === sender) && (search === undefined || search.test(message.message)) && Date.parse(message.at) >= since)
    .sort((left, right) => Date.parse(left.at) - Date.parse(right.at));
}

/** A message without the middle of a long paste. */
export function abridge(message: string, reference: string): string {
  return message.length <= 8000 ? message : `${message.slice(0, 2000)}\n\n[... ${message.length - 6000} characters left out; query --id ${reference} has them ...]\n\n${message.slice(-4000)}`;
}

function describe({id, harness, title, messages}: Session): string {
  const name = title ?? `"${messages[0]!.message.replace(/\s+/g, ' ').slice(0, 60)}"`, count = (sender: Sender) => messages.filter((message) => message.sender === sender).length;
  return `${id}  ${harness}  ${minute(messages[0]!.at)} to ${minute(messages.at(-1)!.at)}  ${count('user')} user, ${count('agent')} agent  ${name}\n`;
}

const minute = (at: string) => `${at.slice(0, 16)}Z`;

function load(directory: string): Session[] {
  const sessions = readdirSync(directory).filter((name) => name.endsWith('.json')).map((name) => JSON.parse(readFileSync(join(directory, name), 'utf8')) as Session);
  return sessions.sort((left, right) => Date.parse(left.messages[0]!.at) - Date.parse(right.messages[0]!.at));
}

// -------------------------------------------------------------------------------------------------------- Command line

function instant(when: string | undefined): number {
  const time = when === undefined ? 0 : /^\d+(\.\d+)?$/.test(when) ? Date.now() - Number(when) * 3_600_000 : Date.parse(when);
  if (!Number.isFinite(time)) throw new Error(`--since takes an ISO date or a number of hours; got ${when}`);
  return time;
}

const pattern = (source: string | undefined) => source === undefined ? undefined : new RegExp(source, 'i');

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'export') {
    const {values} = parseArgs({args, options: {
      out: {type: 'string'}, since: {type: 'string'}, match: {type: 'string'}, session: {type: 'string'}, harness: {type: 'string', default: 'claude,codex,antigravity,t3code'},
    }});
    const {out} = values, names = values.harness.split(','), since = instant(values.since), ids = values.session?.split(',');
    if (out === undefined) throw new Error('export needs --out DIR');
    if (names.some((name) => !Object.hasOwn(HARNESSES, name))) throw new Error(`--harness takes ${Object.keys(HARNESSES).join(', ')}; got ${values.harness}`);
    const root = repository(), match = pattern(values.match) ?? null;
    if (root === null && match === null && ids === undefined) throw new Error('outside a repository, name the project with --match or --session');
    const transcripts: (Transcript | null)[] = [];
    for (const name of names) transcripts.push(...await HARNESSES[name]!(since));
    const active = sessionsOf(transcripts.filter((transcript) => transcript !== null)).filter(({messages}) => messages.some(({at}) => Date.parse(at) >= since));
    const sessions = active.filter((session) => ids === undefined ? belongs(session, root, match) : ids.some((id) => session.id.startsWith(id)));
    mkdirSync(out, {recursive: true});
    for (const session of sessions) {
      writeFileSync(join(out, `${session.messages[0]!.at.slice(0, 10)}-${session.harness}-${session.id}.json`), `${JSON.stringify(session, null, 2)}\n`);
      process.stdout.write(describe(session));
    }
    process.stderr.write(`exported ${sessions.length} of the ${active.length} sessions active in the window, from ${names.join(', ')}\n`);
    if (unreadable > 0) process.stderr.write(`${unreadable} unreadable transcript lines skipped (a session still being written)\n`);
  } else if (command === 'list' || command === 'query') {
    const {values, positionals: [directory]} = parseArgs({args, allowPositionals: true, options: {
      id: {type: 'string'}, sender: {type: 'string'}, search: {type: 'string'}, session: {type: 'string'}, since: {type: 'string'}, json: {type: 'boolean', default: false},
    }});
    if (directory === undefined) throw new Error(`${command} needs the directory of an export`);
    if (values.sender !== undefined && !['user', 'agent'].includes(values.sender)) throw new Error(`--sender takes user or agent; got ${values.sender}`);
    const sessions = load(directory);
    if (command === 'list') return void process.stdout.write(sessions.map(describe).join(''));
    const found = find(sessions, {ids: values.id?.split(','), sender: values.sender, search: pattern(values.search), sessions: values.session?.split(','), since: instant(values.since)});
    process.stdout.write(found.map(({session, ...message}) => {
      const reference = `${session}#${message.id}`;
      if (values.json) return `${JSON.stringify({session, ...message})}\n`;
      return `=== ${reference} · ${message.sender} · ${minute(message.at)}\n${values.id === undefined ? abridge(message.message, reference) : message.message}\n\n`;
    }).join(''));
    process.stderr.write(`${found.length} messages\n`);
  } else {
    throw new Error('usage: session-logs.ts export --out DIR | list DIR | query DIR (options in the header of the script)');
  }
}

if (import.meta.main) {
  main().catch((error: Error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
