import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AntigravityAdapter } from '../src/adapters/antigravity.js';
import { CodexAdapter } from '../src/adapters/codex.js';
import { HermesAdapter } from '../src/adapters/hermes.js';
import { WorkBuddyAdapter } from '../src/adapters/workbuddy.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Session Adapters', () => {
  it('AntigravityAdapter parses USER_INPUT (stripping metadata) and PLANNER_RESPONSE', async () => {
    const tmp = makeTempDir('gd-agy-');
    const convDir = path.join(tmp, 'conv-123', '.system_generated', 'logs');
    fs.mkdirSync(convDir, { recursive: true });
    const transcript = [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-12-10T10:00:00Z',
        content:
          '<USER_REQUEST>\nBuild a CLI tool\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time: 2026\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>model</USER_SETTINGS_CHANGE>',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-10T10:01:00Z',
        content: 'Sure, let us inspect your directory first.',
      }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-10T10:02:00Z',
        content: '',
        tool_calls: [{ name: 'run_command' }],
      }),
    ].join('\n');
    fs.writeFileSync(path.join(convDir, 'transcript.jsonl'), transcript, 'utf8');

    const adapter = new AntigravityAdapter({ brainRoot: tmp, homeDir: tmp });
    const sessions = await adapter.discoverSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0].sessionId).toBe('conv-123');
    expect(sessions[0].title).toBe('Build a CLI tool');

    const turns = await adapter.loadTranscript(sessions[0]);
    expect(turns).toHaveLength(3);
    expect(turns[0]).toMatchObject({ role: 'user', text: 'Build a CLI tool' });
    expect(turns[1]).toMatchObject({
      role: 'assistant',
      text: 'Sure, let us inspect your directory first.',
    });
    expect(turns[2].text).toContain('run_command');
  });

  it('CodexAdapter parses session_meta, response_item messages, task_complete fallback, and skips .zst', async () => {
    const tmp = makeTempDir('gd-codex-');
    const dayDir = path.join(tmp, '2026', '12', '10');
    fs.mkdirSync(dayDir, { recursive: true });
    fs.writeFileSync(path.join(dayDir, 'old.jsonl.zst'), 'binary-zst-stub', 'utf8');

    const jsonl = [
      JSON.stringify({
        timestamp: '2026-12-10T08:00:00Z',
        type: 'session_meta',
        payload: { session_id: 'codex-sess-1', cwd: '/workspace/app' },
      }),
      JSON.stringify({
        timestamp: '2026-12-10T08:01:00Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Fix vitest config' }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-10T08:02:00Z',
        type: 'event_msg',
        payload: {
          type: 'task_complete',
          last_agent_message: 'Updated vitest.config.ts and verified tests pass.',
        },
      }),
    ].join('\n');
    fs.writeFileSync(path.join(dayDir, 'rollout-1.jsonl'), jsonl, 'utf8');

    const adapter = new CodexAdapter({ sessionsRoot: tmp, homeDir: tmp });
    const sessions = await adapter.discoverSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0].sessionId).toBe('codex-sess-1');
    expect(sessions[0].cwd).toBe('/workspace/app');

    const turns = await adapter.loadTranscript(sessions[0]);
    expect(turns).toHaveLength(2);
    expect(turns[0]).toMatchObject({ role: 'user', text: 'Fix vitest config' });
    expect(turns[1]).toMatchObject({
      role: 'assistant',
      text: 'Updated vitest.config.ts and verified tests pass.',
    });
  });

  it('HermesAdapter queries state.db read-only and normalizes sessions & messages', async () => {
    const tmp = makeTempDir('gd-hermes-');
    const dbPath = path.join(tmp, 'state.db');
    const { DatabaseSync } = (await import('node:sqlite')) as {
      DatabaseSync: new (path: string) => {
        exec(sql: string): void;
        close(): void;
      };
    };

    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        title TEXT,
        cwd TEXT,
        started_at REAL,
        last_activity_at REAL,
        message_count INTEGER
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT,
        role TEXT,
        content TEXT,
        timestamp REAL
      );
      INSERT INTO sessions (id, title, cwd, started_at, last_activity_at, message_count)
      VALUES ('hermes-1', 'Debug MCP', '/tmp/proj', 1765300000, 1765303600, 2);
      INSERT INTO messages (session_id, role, content, timestamp)
      VALUES
        ('hermes-1', 'user', 'Why is stdio MCP timing out?', 1765300000),
        ('hermes-1', 'assistant', 'Because stdout had debug logs instead of JSON-RPC.', 1765303600);
    `);
    db.close();

    const adapter = new HermesAdapter({ hermesRoot: tmp, homeDir: tmp });
    const sessions = await adapter.discoverSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0].sessionId).toBe('hermes-1');
    expect(sessions[0].lastActivityMs).toBe(1765303600 * 1000);

    const turns = await adapter.loadTranscript(sessions[0]);
    expect(turns).toHaveLength(2);
    expect(turns[0].role).toBe('user');
    expect(turns[1].text).toContain('JSON-RPC');
  });

  it('WorkBuddyAdapter parses .jsonl sessions and ignores .file-rollback.ndjson', async () => {
    const tmp = makeTempDir('gd-wb-');
    const projDir = path.join(tmp, 'proj-a');
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(
      path.join(projDir, 'abc.file-rollback.ndjson'),
      JSON.stringify({ type: 'rollback', bad: true }) + '\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(projDir, 'abc.jsonl'),
      [
        JSON.stringify({
          type: 'ai-title',
          sessionId: 'wb-sess-1',
          title: 'Refactor Auth',
          timestamp: '2026-12-10T09:00:00Z',
        }),
        JSON.stringify({
          type: 'message',
          role: 'user',
          sessionId: 'wb-sess-1',
          cwd: '/work/auth',
          timestamp: '2026-12-10T09:01:00Z',
          content: [{ type: 'text', text: 'Always use zod validation.' }],
        }),
        JSON.stringify({
          type: 'message',
          role: 'assistant',
          sessionId: 'wb-sess-1',
          timestamp: '2026-12-10T09:02:00Z',
          content: [{ type: 'text', text: 'Added zod schemas to auth routes.' }],
        }),
      ].join('\n'),
      'utf8',
    );

    const adapter = new WorkBuddyAdapter({ projectsRoot: tmp, homeDir: tmp });
    const sessions = await adapter.discoverSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0].sessionId).toBe('wb-sess-1');
    expect(sessions[0].title).toBe('Refactor Auth');

    const turns = await adapter.loadTranscript(sessions[0]);
    expect(turns).toHaveLength(2);
    expect(turns[0].text).toBe('Always use zod validation.');
    expect(turns[1].text).toBe('Added zod schemas to auth routes.');
  });
});
