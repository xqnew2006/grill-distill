import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DiscoveredSession,
  NormalizedTurn,
  SessionAdapter,
  extractTextContent,
  normalizeTimestampMs,
  parseJsonlLines,
  walkFiles,
} from './types.js';

export interface CodexAdapterOptions {
  sessionsRoot?: string;
  homeDir?: string;
}

export class CodexAdapter implements SessionAdapter {
  readonly id = 'codex' as const;
  readonly displayName = 'Codex CLI';
  private readonly sessionsRoot: string;
  private readonly userHome: string;

  constructor(options: CodexAdapterOptions = {}) {
    this.userHome = options.homeDir ?? os.homedir();
    this.sessionsRoot = options.sessionsRoot ?? path.join(this.userHome, '.codex', 'sessions');
  }

  isInstalled(): boolean {
    return fs.existsSync(path.join(this.userHome, '.codex')) || fs.existsSync(this.sessionsRoot);
  }

  async discoverSessions(): Promise<DiscoveredSession[]> {
    // Only inspect plain .jsonl files (skip compressed .jsonl.zst archives)
    const files = walkFiles(this.sessionsRoot, (_full, name) => name.endsWith('.jsonl'));
    const sessions: DiscoveredSession[] = [];

    for (const filePath of files) {
      let stat: fs.Stats;
      try {
        stat = fs.statSync(filePath);
      } catch {
        continue;
      }

      const lines = parseJsonlLines(filePath);
      let sessionId = path.basename(filePath, '.jsonl');
      let cwd: string | undefined;
      let latestTs = stat.mtimeMs;
      let title: string | undefined;
      let msgCount = 0;

      for (const line of lines) {
        const ts = normalizeTimestampMs(line.timestamp);
        if (ts && ts > latestTs) {
          latestTs = ts;
        }
        const payload =
          line.payload && typeof line.payload === 'object'
            ? (line.payload as Record<string, unknown>)
            : null;

        if (line.type === 'session_meta' && payload) {
          if (typeof payload.session_id === 'string' && payload.session_id) {
            sessionId = payload.session_id;
          } else if (typeof payload.id === 'string' && payload.id) {
            sessionId = payload.id;
          }
          if (typeof payload.cwd === 'string' && payload.cwd) {
            cwd = payload.cwd;
          }
        } else if (
          line.type === 'response_item' &&
          payload?.type === 'message' &&
          (payload.role === 'user' || payload.role === 'assistant')
        ) {
          msgCount += 1;
          if (payload.role === 'user' && !title) {
            const text = extractTextContent(payload.content);
            if (text) title = text.slice(0, 80);
          }
        } else if (
          line.type === 'event_msg' &&
          payload?.type === 'task_complete' &&
          typeof payload.last_agent_message === 'string' &&
          payload.last_agent_message.trim()
        ) {
          msgCount += 1;
        }
      }

      sessions.push({
        agent: this.id,
        sessionId,
        title,
        cwd,
        lastActivityMs: latestTs,
        sourcePath: filePath,
        approxMessageCount: msgCount,
      });
    }

    return sessions.sort((a, b) => b.lastActivityMs - a.lastActivityMs);
  }

  async loadTranscript(session: DiscoveredSession): Promise<NormalizedTurn[]> {
    const lines = parseJsonlLines(session.sourcePath);
    const turns: NormalizedTurn[] = [];

    for (const line of lines) {
      const timestampMs = normalizeTimestampMs(line.timestamp);
      const payload =
        line.payload && typeof line.payload === 'object'
          ? (line.payload as Record<string, unknown>)
          : null;
      if (!payload) continue;

      if (
        line.type === 'response_item' &&
        payload.type === 'message' &&
        (payload.role === 'user' || payload.role === 'assistant')
      ) {
        const text = extractTextContent(payload.content);
        if (text) {
          turns.push({ role: payload.role, text, timestampMs });
        }
      } else if (
        line.type === 'event_msg' &&
        payload.type === 'task_complete' &&
        typeof payload.last_agent_message === 'string'
      ) {
        const msg = payload.last_agent_message.trim();
        const lastTurn = turns[turns.length - 1];
        if (msg && (!lastTurn || lastTurn.role === 'user')) {
          turns.push({ role: 'assistant', text: msg, timestampMs });
        }
      }
    }

    return turns;
  }

  getSkillInstallDir(): string | null {
    return path.join(this.userHome, '.codex', 'skills');
  }
}
