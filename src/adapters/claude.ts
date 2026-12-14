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

export interface ClaudeAdapterOptions {
  projectsRoot?: string;
  homeDir?: string;
}

export class ClaudeAdapter implements SessionAdapter {
  readonly id = 'claude' as const;
  readonly displayName = 'Claude Code';
  private readonly projectsRoot: string;
  private readonly userHome: string;

  constructor(options: ClaudeAdapterOptions = {}) {
    this.userHome = options.homeDir ?? os.homedir();
    this.projectsRoot = options.projectsRoot ?? path.join(this.userHome, '.claude', 'projects');
  }

  isInstalled(): boolean {
    return fs.existsSync(path.join(this.userHome, '.claude')) || fs.existsSync(this.projectsRoot);
  }

  async discoverSessions(): Promise<DiscoveredSession[]> {
    const files = walkFiles(this.projectsRoot, (_full, name) => name.endsWith('.jsonl'));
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
      let title: string | undefined;
      let latestTs = stat.mtimeMs;
      let msgCount = 0;

      for (const line of lines) {
        const ts = normalizeTimestampMs(line.timestamp);
        if (ts && ts > latestTs) {
          latestTs = ts;
        }
        if (typeof line.sessionId === 'string' && line.sessionId) {
          sessionId = line.sessionId;
        }
        if (typeof line.cwd === 'string' && line.cwd) {
          cwd = line.cwd;
        }
        if (line.type === 'user' || line.type === 'assistant') {
          msgCount += 1;
          if (line.type === 'user' && !title) {
            const msgObj =
              line.message && typeof line.message === 'object'
                ? (line.message as Record<string, unknown>)
                : null;
            const text = extractTextContent(msgObj?.content ?? line.content);
            if (text) title = text.slice(0, 80);
          }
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
      if (line.type !== 'user' && line.type !== 'assistant') continue;
      const msgObj =
        line.message && typeof line.message === 'object'
          ? (line.message as Record<string, unknown>)
          : null;
      const text = extractTextContent(msgObj?.content ?? line.content);
      if (!text) continue;

      turns.push({
        role: line.type,
        text,
        timestampMs: normalizeTimestampMs(line.timestamp),
      });
    }

    return turns;
  }

  getSkillInstallDir(): string | null {
    return path.join(this.userHome, '.claude', 'skills');
  }
}
