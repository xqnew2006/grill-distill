import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DiscoveredSession,
  NormalizedTurn,
  SessionAdapter,
  normalizeTimestampMs,
  parseJsonlLines,
} from './types.js';

export interface AntigravityAdapterOptions {
  brainRoot?: string;
  homeDir?: string;
}

/**
 * Strips Antigravity prompt wrappers and system metadata blocks from USER_INPUT text.
 */
export function cleanAntigravityUserText(raw: string): string {
  let text = raw;
  text = text.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '');
  text = text.replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '');
  const reqMatches = Array.from(text.matchAll(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/g));
  if (reqMatches.length > 0) {
    text = reqMatches.map((m) => m[1].trim()).filter(Boolean).join('\n\n');
  }
  return text.trim();
}

export class AntigravityAdapter implements SessionAdapter {
  readonly id = 'antigravity' as const;
  readonly displayName = 'Antigravity';
  private readonly brainRoot: string;
  private readonly userHome: string;

  constructor(options: AntigravityAdapterOptions = {}) {
    this.userHome = options.homeDir ?? os.homedir();
    this.brainRoot =
      options.brainRoot ?? path.join(this.userHome, '.gemini', 'antigravity', 'brain');
  }

  isInstalled(): boolean {
    return fs.existsSync(path.join(this.userHome, '.gemini', 'antigravity')) || fs.existsSync(this.brainRoot);
  }

  async discoverSessions(): Promise<DiscoveredSession[]> {
    if (!fs.existsSync(this.brainRoot)) return [];
    const entries = fs.readdirSync(this.brainRoot, { withFileTypes: true });
    const sessions: DiscoveredSession[] = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const transcriptPath = path.join(
        this.brainRoot,
        entry.name,
        '.system_generated',
        'logs',
        'transcript.jsonl',
      );
      if (!fs.existsSync(transcriptPath)) continue;

      let stat: fs.Stats;
      try {
        stat = fs.statSync(transcriptPath);
      } catch {
        continue;
      }

      const lines = parseJsonlLines(transcriptPath);
      let latestTs = stat.mtimeMs;
      let firstUserTitle: string | undefined;
      let msgCount = 0;

      for (const line of lines) {
        const ts = normalizeTimestampMs(line.created_at);
        if (ts && ts > latestTs) {
          latestTs = ts;
        }
        if (line.type === 'USER_INPUT' && typeof line.content === 'string') {
          msgCount += 1;
          if (!firstUserTitle) {
            const cleaned = cleanAntigravityUserText(line.content);
            if (cleaned) {
              firstUserTitle = cleaned.slice(0, 80);
            }
          }
        } else if (line.type === 'PLANNER_RESPONSE') {
          msgCount += 1;
        }
      }

      sessions.push({
        agent: this.id,
        sessionId: entry.name,
        title: firstUserTitle,
        lastActivityMs: latestTs,
        sourcePath: transcriptPath,
        approxMessageCount: msgCount,
      });
    }

    return sessions.sort((a, b) => b.lastActivityMs - a.lastActivityMs);
  }

  async loadTranscript(session: DiscoveredSession): Promise<NormalizedTurn[]> {
    const lines = parseJsonlLines(session.sourcePath);
    const turns: NormalizedTurn[] = [];

    for (const line of lines) {
      const timestampMs = normalizeTimestampMs(line.created_at);
      if (line.type === 'USER_INPUT' && typeof line.content === 'string') {
        const cleaned = cleanAntigravityUserText(line.content);
        if (cleaned) {
          turns.push({ role: 'user', text: cleaned, timestampMs });
        }
      } else if (line.type === 'PLANNER_RESPONSE') {
        let text = typeof line.content === 'string' ? line.content.trim() : '';
        if (!text) {
          const parts: string[] = [];
          if (typeof line.thinking === 'string' && line.thinking.trim()) {
            parts.push(`[Thinking] ${line.thinking.trim().slice(0, 400)}`);
          }
          if (Array.isArray(line.tool_calls) && line.tool_calls.length > 0) {
            const toolNames = line.tool_calls
              .map((tc) => {
                if (tc && typeof tc === 'object') {
                  const obj = tc as Record<string, unknown>;
                  return String(obj.name ?? obj.tool_name ?? obj.type ?? 'tool');
                }
                return 'tool';
              })
              .join(', ');
            parts.push(`[Tool calls: ${toolNames}]`);
          }
          text = parts.join('\n').trim();
        }
        if (text) {
          turns.push({ role: 'assistant', text, timestampMs });
        }
      }
    }

    return turns;
  }

  getSkillInstallDir(): string | null {
    return path.join(this.userHome, '.agents', 'skills');
  }

  getSecondarySkillSymlinkDir(): string | null {
    const geminiSkills = path.join(this.userHome, '.gemini', 'config', 'skills');
    return fs.existsSync(path.join(this.userHome, '.gemini', 'config')) ? geminiSkills : null;
  }
}
