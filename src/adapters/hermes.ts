import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DiscoveredSession,
  NormalizedTurn,
  SessionAdapter,
  normalizeTimestampMs,
} from './types.js';

export interface HermesAdapterOptions {
  hermesRoot?: string;
  homeDir?: string;
}

function escapeSqlLiteral(val: string): string {
  return `'${val.replace(/'/g, "''")}'`;
}

/**
 * Executes a strict read-only SQLite query using Node's built-in node:sqlite,
 * falling back to `sqlite3 -readonly -json` if node:sqlite is unavailable.
 */
async function querySqliteReadOnly(
  dbPath: string,
  sql: string,
  params: Array<string | number> = [],
): Promise<Array<Record<string, unknown>>> {
  if (!fs.existsSync(dbPath)) return [];

  try {
    const sqliteMod = (await import('node:sqlite')) as {
      DatabaseSync: new (
        path: string,
        opts?: { open?: boolean; readOnly?: boolean },
      ) => {
        prepare(sql: string): { all(...args: unknown[]): Array<Record<string, unknown>> };
        close(): void;
      };
    };
    const db = new sqliteMod.DatabaseSync(dbPath, { open: true, readOnly: true });
    try {
      const stmt = db.prepare(sql);
      return stmt.all(...params);
    } finally {
      db.close();
    }
  } catch {
    // Fallback to sqlite3 CLI in strict read-only mode
    let idx = 0;
    const interpolatedSql = sql.replace(/\?/g, () => {
      const param = params[idx++];
      if (typeof param === 'number') return String(param);
      return escapeSqlLiteral(String(param ?? ''));
    });

    try {
      const out = execFileSync('sqlite3', ['-readonly', '-json', dbPath, interpolatedSql], {
        encoding: 'utf8',
        timeout: 10000,
      }).trim();
      if (!out) return [];
      const parsed = JSON.parse(out);
      return Array.isArray(parsed) ? (parsed as Array<Record<string, unknown>>) : [];
    } catch {
      return [];
    }
  }
}

export class HermesAdapter implements SessionAdapter {
  readonly id = 'hermes' as const;
  readonly displayName = 'Hermes Agent';
  private readonly hermesRoot: string;
  private readonly userHome: string;

  constructor(options: HermesAdapterOptions = {}) {
    this.userHome = options.homeDir ?? os.homedir();
    this.hermesRoot = options.hermesRoot ?? path.join(this.userHome, '.hermes');
  }

  isInstalled(): boolean {
    return fs.existsSync(this.hermesRoot);
  }

  async discoverSessions(): Promise<DiscoveredSession[]> {
    const dbPath = path.join(this.hermesRoot, 'state.db');
    if (!fs.existsSync(dbPath)) return [];

    let fallbackMtimeMs = Date.now();
    try {
      fallbackMtimeMs = fs.statSync(dbPath).mtimeMs;
    } catch {
      // Keep current timestamp fallback
    }

    const rows = await querySqliteReadOnly(
      dbPath,
      `SELECT id, title, cwd, started_at, last_activity_at, message_count
       FROM sessions
       WHERE COALESCE(message_count, 0) >= 2
       ORDER BY COALESCE(last_activity_at, started_at) DESC`,
    );

    const sessions: DiscoveredSession[] = [];
    for (const row of rows) {
      const sessionId = typeof row.id === 'string' ? row.id : String(row.id ?? '');
      if (!sessionId) continue;

      const lastActivityMs =
        normalizeTimestampMs(row.last_activity_at) ??
        normalizeTimestampMs(row.started_at) ??
        fallbackMtimeMs;

      sessions.push({
        agent: this.id,
        sessionId,
        title: typeof row.title === 'string' && row.title.trim() ? row.title.trim() : undefined,
        cwd: typeof row.cwd === 'string' && row.cwd.trim() ? row.cwd.trim() : undefined,
        lastActivityMs,
        sourcePath: dbPath,
        approxMessageCount: typeof row.message_count === 'number' ? row.message_count : undefined,
      });
    }

    return sessions.sort((a, b) => b.lastActivityMs - a.lastActivityMs);
  }

  async loadTranscript(session: DiscoveredSession): Promise<NormalizedTurn[]> {
    const rows = await querySqliteReadOnly(
      session.sourcePath,
      `SELECT role, content, timestamp
       FROM messages
       WHERE session_id = ?
         AND role IN ('user', 'assistant')
         AND content IS NOT NULL
         AND content != ''
       ORDER BY id ASC`,
      [session.sessionId],
    );

    const turns: NormalizedTurn[] = [];
    for (const row of rows) {
      if (row.role !== 'user' && row.role !== 'assistant') continue;
      const text = typeof row.content === 'string' ? row.content.trim() : '';
      if (!text) continue;
      turns.push({
        role: row.role,
        text,
        timestampMs: normalizeTimestampMs(row.timestamp),
      });
    }

    return turns;
  }

  getSkillInstallDir(): string | null {
    return path.join(this.hermesRoot, 'skills', 'grill-distill');
  }

  getCategoryDescription(): string {
    return '# grill-distill\n\nSkills automatically distilled and user-approved across coding agents by grill-distill.\n';
  }
}
