import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {abridge, antigravityTranscript, belongs, claudeTranscript, codexTranscript, find, openCodeTranscripts, sessionsOf, t3Transcripts, type Transcript, type Turn} from '../skills/coding-sessions-review/session-logs.ts';

const at = (second: number) => `2026-10-28T10:00:${String(second).padStart(2, '0')}.000Z`;
const said = (transcript: Transcript | null) => transcript!.turns.map(({sender, message}) => [sender, message]);

test('Claude Code: prompts, queued prompts, answers and the text that ends a turn', () => {
  const user = (second: number, content: unknown, extra = {}) => ({type: 'user', timestamp: at(second), cwd: '/work/shop', message: {content}, ...extra});
  const assistant = (second: number, id: string, stop: string | null, block: object) => ({type: 'assistant', timestamp: at(second), message: {id, stop_reason: stop, content: [block]}});
  const queued = (second: number, prompt: unknown, commandMode: string) => ({type: 'attachment', timestamp: at(second), attachment: {type: 'queued_command', prompt, commandMode}});
  const command = (name: string, args: string) => `<command-name>${name}</command-name>\n<command-args>${args}</command-args>`;
  const transcript = claudeTranscript('2b9d6e07-aaaa.jsonl', [
    user(1, command('/effort', 'high').replace('<command-name>', '<command-message>x</command-message><command-name>')),
    user(2, '<command-message>review</command-message>\n' + command('/review', 'the engine'), {origin: {kind: 'human'}}),
    assistant(3, 'a', 'tool_use', {type: 'text', text: 'Reading the code first.'}),
    user(4, [{type: 'tool_result', content: 'output'}]),
    queued(5, 'Also check the bot', 'prompt'),
    queued(6, [{type: 'text', text: 'And this'}, {type: 'image'}], 'prompt'),
    queued(7, '<task-notification>lane done</task-notification>', 'task-notification'),
    user(8, [{type: 'tool_result', content: 'answered'}], {toolUseResult: {answers: {'Ship it?': 'Yes, today'}}}),
    assistant(9, 'b', 'end_turn', {type: 'thinking', thinking: 'hmm'}),
    assistant(10, 'b', 'end_turn', {type: 'text', text: 'Three findings.'}),
    assistant(11, 'b', 'end_turn', {type: 'text', text: 'Fix them?'}),
    user(12, 'Review done', {origin: {kind: 'task-notification'}}),
    user(13, 'Skill text', {isMeta: true}),
    user(14, 'Summary so far', {isCompactSummary: true}),
    user(15, 'Subagent prompt', {isSidechain: true}),
    user(16, 'Fix them'),
    assistant(17, 'c', null, {type: 'text', text: 'Starting with'}),
    user(18, '[Request interrupted by user]'),
    {type: 'ai-title', aiTitle: 'Engine review'},
  ]);
  assert.deepEqual(said(transcript), [
    ['user', '/review the engine'],
    ['user', 'Also check the bot'],
    ['user', 'And this\n[image]'],
    ['user', 'Q: Ship it?\nA: Yes, today'],
    ['agent', 'Three findings.\n\nFix them?'],
    ['user', 'Fix them'],
  ]);
  assert.deepEqual([transcript!.id, transcript!.title, transcript!.directories], ['2b9d6e07', 'Engine review', ['/work/shop']]);
  assert.equal(claudeTranscript('x', [user(1, 'Classify this', {entrypoint: 'sdk-cli'})]), null);
});

test('Codex: typed text without injected context, and final answers without commentary', () => {
  const message = (role: string, texts: string[], extra: object) => ({type: 'response_item', timestamp: at(1), payload: {type: 'message', role, content: texts.map((text) => ({text})), ...extra}});
  const kinds = (...names: string[]) => ({internal_chat_message_metadata_passthrough: {content_item_kinds: names}});
  const meta = (source: unknown) => ({type: 'session_meta', payload: {id: '01a00000-1111-7222-8333-444444444444', cwd: '/work/shop', source}});
  const lines = [
    message('user', ['# AGENTS.md', '<environment_context>'], kinds('agents_md.instructions', 'environments.environment_context')),
    message('user', ['<context>', 'Challenge the design'], kinds('environments.environment_context', 'user.text')),
    message('assistant', ['Looking.'], {phase: 'commentary'}),
    message('assistant', ['Keep it.'], {phase: 'final_answer'}),
  ];
  assert.deepEqual(said(codexTranscript([meta('vscode'), ...lines])), [['user', 'Challenge the design'], ['agent', 'Keep it.']]);
  assert.equal(codexTranscript([meta('vscode'), ...lines])!.id, '01a00000-1111');
  assert.equal(codexTranscript([meta({subagent: {}}), ...lines]), null);
  assert.equal(codexTranscript([meta('exec'), ...lines]), null);
});

test('Antigravity: requests out of their wrapper, answers with their questions, and replies without tool calls', () => {
  const step = (type: string, content: string, extra = {}) => ({type, status: 'DONE', created_at: at(1), content, ...extra});
  assert.deepEqual(said(antigravityTranscript('5d2f8b31-aaaa', '', ['/work/shop'], [
    step('USER_INPUT', '<USER_REQUEST>\nDrop the view\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time\n</ADDITIONAL_METADATA>'),
    step('SYSTEM_MESSAGE', 'Plan mode is off'),
    step('PLANNER_RESPONSE', 'Two questions.', {tool_calls: [{name: 'ask_question', args: {questions: [{question: 'Which?'}, {question: 'When?'}]}}]}),
    step('GENERIC', 'Created At: now\nA1: The first\nA2: Later'),
    step('PLANNER_RESPONSE', 'Half a rep', {status: 'CANCELED'}),
    step('PLANNER_RESPONSE', 'Dropped.'),
  ])), [['user', 'Drop the view'], ['user', 'Q: Which?\nA: The first\n\nQ: When?\nA: Later'], ['agent', 'Dropped.']]);
});

test('OpenCode: top-level sessions, with content in part rows or inline', () => {
  const database = new DatabaseSync(':memory:');
  database.exec(`CREATE TABLE session_v2 (id, parent_id, title, directory, time_updated);
    CREATE TABLE session_message (id, session_id, type, seq, time_created, data);
    CREATE TABLE session_part (message_id, ordinal, data);
    INSERT INTO session_v2 VALUES ('ses_1', NULL, 'Rename', '/work/shop', 9), ('ses_2', 'ses_1', 'Subagent', '/work/shop', 9), ('ses_3', NULL, 'Old', '/work/shop', 1);`);
  const message = (id: string, type: string, data: object) => database.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, 5, ?)').run(id, 'ses_1', type, Number(id), JSON.stringify(data));
  const part = (id: string, ordinal: number, data: object) => database.prepare('INSERT INTO session_part VALUES (?, ?, ?)').run(id, ordinal, JSON.stringify(data));
  message('1', 'user', {text: 'Rename it'});
  message('2', 'assistant', {finish: 'tool-calls', content: []});
  part('2', 0, {type: 'text', text: 'One question.'});
  part('2', 1, {type: 'tool', name: 'question', state: {status: 'completed', input: {questions: [{question: 'To what?'}]}, metadata: {answers: [['Shop', 'Store']]}}});
  message('3', 'assistant', {finish: 'stop', content: []});
  part('3', 2, {type: 'text', text: 'Tests pass.'});
  part('3', 1, {type: 'text', text: 'Renamed.'});
  part('3', 0, {type: 'reasoning', text: 'hmm'});
  message('4', 'assistant', {finish: 'stop', content: [{type: 'text', text: 'Inline.'}]});
  message('5', 'synthetic', {text: 'injected'});
  const transcripts = openCodeTranscripts(database, 5);
  assert.deepEqual(transcripts.map(({id}) => id), ['ses_1']);
  assert.deepEqual(said(transcripts[0]!), [['user', 'Rename it'], ['user', 'Q: To what?\nA: Shop, Store'], ['agent', 'Renamed.\nTests pass.'], ['agent', 'Inline.']]);
});

const t3Database = () => {
  const database = new DatabaseSync(':memory:');
  database.exec(`CREATE TABLE projection_projects (project_id, title, workspace_root);
    CREATE TABLE orchestration_v2_projection_threads (thread_id, project_id, title, payload_json);
    CREATE TABLE orchestration_v2_projection_messages (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json);
    CREATE TABLE orchestration_v2_projection_runs (run_id, thread_id, status, payload_json);
    CREATE TABLE orchestration_v2_projection_provider_threads (thread_id, owner_node_id, driver, payload_json);
    INSERT INTO projection_projects VALUES ('p', 'Shop', '/work/shop');`);
  const thread = (id: string, payload: object = {}) => database.prepare(`INSERT INTO orchestration_v2_projection_threads VALUES (?, 'p', 'Checkout', ?)`).run(id, JSON.stringify(payload));
  const message = (threadId: string, second: number, role: string, text: string, {run = null as string | null, createdBy = role === 'user' ? 'user' : 'agent', streaming = 0} = {}) =>
    database.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(`${second}`, threadId, run, role, streaming, at(second), at(second), JSON.stringify({text, createdBy}));
  const run = (id: string, status: string) => database.prepare(`INSERT INTO orchestration_v2_projection_runs VALUES (?, '', ?, '{}')`).run(id, status);
  return {database, thread, message, run};
};

test('T3 Code: typed messages and the last text of each completed run, without subagents', () => {
  const {database, thread, message, run} = t3Database();
  thread('5d2f8b31-aaaa-4bbb-8ccc-222222222222', {worktreePath: '/trees/cart'});
  thread('thread:delegated-task:1', {lineage: {relationshipToParent: 'subagent'}});
  run('r1', 'completed');
  run('r2', 'interrupted');
  run('r3', 'running');
  const say = (second: number, role: string, text: string, extra = {}) => message('5d2f8b31-aaaa-4bbb-8ccc-222222222222', second, role, text, extra);
  say(1, 'user', 'Build the cart', {run: 'r1'});
  say(2, 'assistant', 'Looking.', {run: 'r1'});
  say(3, 'user', 'Keep it small', {run: 'r1'});
  say(4, 'assistant', 'Built.', {run: 'r1'});
  say(5, 'user', 'A task finished', {run: 'r2', createdBy: 'agent'});
  say(6, 'user', 'Ship it', {run: 'r2'});
  say(7, 'assistant', 'Shipping', {run: 'r2'});
  say(8, 'user', '/compact', {run: 'r3'});
  say(9, 'assistant', 'Half', {run: 'r3', streaming: 1});
  message('thread:delegated-task:1', 1, 'user', 'Review it');
  const [only, ...others] = t3Transcripts(database, 0);
  assert.equal(others.length, 0);
  assert.deepEqual(said(only!), [['user', 'Build the cart'], ['user', 'Keep it small'], ['agent', 'Built.'], ['user', 'Ship it']]);
  assert.deepEqual([only!.id, only!.title, only!.directories], ['5d2f8b31-aaaa', 'Checkout', ['/trees/cart', '/work/shop']]);
  assert.deepEqual(t3Transcripts(database, Date.parse(at(10))), []);
});

test('T3 Code: imported history keeps the last reply to each prompt, and yields to the session it copies', () => {
  const {database, thread, message} = t3Database();
  const id = 'import:codex:01a00000-1111-7222-8333-444444444444';
  thread(id);
  message(id, 1, 'user', '# AGENTS.md instructions for /work/shop');
  message(id, 2, 'user', 'Rename it');
  message(id, 3, 'assistant', 'Looking.');
  message(id, 4, 'assistant', 'Renamed.');
  message(id, 5, 'user', 'Another Claude session sent a message: done');
  database.prepare(`INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, NULL, 'codex', ?)`).run(id, JSON.stringify({nativeThreadRef: {nativeId: id.slice(13)}}));
  const copy = t3Transcripts(database, 0)[0]!;
  assert.deepEqual(said(copy), [['user', 'Rename it'], ['agent', 'Renamed.']]);
  assert.deepEqual(sessionsOf([copy]).map((session) => session.harness), ['t3code']);

  const native: Transcript = {id: '01a00000-1111', harness: 'codex', title: null, directories: ['/trees/cart'], turns: [{sender: 'user', at: at(0), message: 'Rename it'}]};
  const [session, ...others] = sessionsOf([copy, native]);
  assert.equal(others.length, 0);
  assert.deepEqual([session!.harness, session!.title, session!.directories, session!.messages.length], ['codex', 'Checkout', ['/trees/cart', '/work/shop'], 1]);
});

const transcript = (id: string, turns: Turn[], extra = {}): Transcript => ({id, harness: 'codex', title: null, directories: ['/work/shop'], turns, ...extra});
const turn = (second: number, sender: Turn['sender'], message: string): Turn => ({sender, at: at(second), message});

test('the files of one session join, its messages numbered once each', () => {
  const [session, ...others] = sessionsOf([
    transcript('a', [turn(1, 'user', 'Go'), turn(2, 'agent', 'Done'), turn(3, 'user', 'Again')]),
    transcript('a', [turn(1, 'user', 'Go'), turn(4, 'user', 'Again'), turn(5, 'agent', 'Done')], {directories: ['/work/old']}),
    transcript('empty', []),
  ]);
  assert.equal(others.length, 0);
  assert.deepEqual(session!.directories, ['/work/shop', '/work/old']);
  assert.deepEqual(session!.messages.map(({id, at, message}) => [id, at, message]), [[1, at(1), 'Go'], [2, at(2), 'Done'], [3, at(4), 'Again'], [4, at(5), 'Done']]);
});

test('a session belongs by where it worked or by what the user said', () => {
  const [session] = sessionsOf([transcript('a', [turn(1, 'user', 'Rename Shop'), turn(2, 'agent', 'Unlike Bakery')])]);
  assert.equal(belongs(session!, '/work/shop', null), true);
  assert.equal(belongs(session!, '/work/sho', null), false);
  assert.equal(belongs(session!, '/other', /rename shop/i), true);
  assert.equal(belongs(session!, '/other', /bakery/i), false);
});

test('a query meets every condition, in time order', () => {
  const sessions = sessionsOf([
    transcript('aa', [turn(1, 'user', 'Price it'), turn(4, 'agent', 'Priced'), turn(6, 'user', 'Ship')]),
    transcript('bb', [turn(2, 'user', 'Price lower'), turn(3, 'agent', 'Lowered')]),
  ]);
  const refs = (query: Parameters<typeof find>[1]) => find(sessions, query).map(({session, id}) => `${session}#${id}`);
  assert.deepEqual(refs({}), ['aa#1', 'bb#1', 'bb#2', 'aa#2', 'aa#3']);
  assert.deepEqual(refs({sender: 'user'}), ['aa#1', 'bb#1', 'aa#3']);
  assert.deepEqual(refs({search: /price/i, sender: 'agent'}), ['aa#2']);
  assert.deepEqual(refs({ids: ['aa#2-3', 'bb#1']}), ['bb#1', 'aa#2', 'aa#3']);
  assert.deepEqual(refs({sessions: ['b'], since: Date.parse(at(3))}), ['bb#2']);
  assert.throws(() => refs({ids: ['aa']}), /session#message/);
});

test('a long paste keeps its start and its end', () => {
  const short = abridge(`start${'x'.repeat(9000)}end`, 'aa#1');
  assert.match(short, /^start[^]*3008 characters left out; query --id aa#1[^]*end$/);
  assert.equal(abridge('x'.repeat(8000), 'aa#1').length, 8000);
});

test('a list abridges a long message, and its id prints it whole', (context) => {
  const directory = mkdtempSync(join(tmpdir(), 'session-logs-'));
  context.after(() => rmSync(directory, {recursive: true}));
  const message = `start${'x'.repeat(5000)}middle${'x'.repeat(5000)}end`;
  writeFileSync(join(directory, 'aa.json'), JSON.stringify(sessionsOf([transcript('aa', [turn(1, 'user', message)])])[0]));
  const query = (...args: string[]) => execFileSync(process.execPath, ['skills/coding-sessions-review/session-logs.ts', 'query', directory, ...args], {encoding: 'utf8', stdio: 'pipe'});
  assert.doesNotMatch(query(), /middle/);
  assert.ok(query('--id', 'aa#1').includes(message));
});
