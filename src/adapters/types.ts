import fs from 'node:fs';
import path from 'node:path';

export type AgentId = 'antigravity' | 'codex' | 'hermes' | 'workbuddy' | 'claude';

export const INTERNAL_MARKER = '[GRILL-DISTILL-INTERNAL-CURATOR]';

export interface NormalizedTurn {
  role: 'user' | 'assistant';
  text: string;
  timestampMs?: number;
}

export interface DiscoveredSession {
  agent: AgentId;
  sessionId: string;
  title?: string;
  cwd?: string;
  lastActivityMs: number;
  sourcePath: string;
  approxMessageCount?: number;
}

export interface SessionAdapter {
  readonly id: AgentId;
  readonly displayName: string;
  isInstalled(): boolean;
  discoverSessions(): Promise<DiscoveredSession[]>;
  loadTranscript(session: DiscoveredSession): Promise<NormalizedTurn[]>;
  getSkillInstallDir(): string | null;
  getSecondarySkillSymlinkDir?(): string | null;
  getCategoryDescription?(): string | undefined;
}

/**
 * Safely parses a JSONL file line by line, skipping malformed or blank lines.
 */
export function parseJsonlLines(filePath: string): Record<string, unknown>[] {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf8');
  const results: Record<string, unknown>[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        results.push(parsed as Record<string, unknown>);
      }
    } catch {
      // Skip partial or corrupt JSONL line
    }
  }
  return results;
}

/**
 * Normalizes Unix seconds, Unix milliseconds, or ISO timestamp strings to epoch ms.
 */
export function normalizeTimestampMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e11 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const num = Number(value);
    if (Number.isFinite(num) && num > 0) {
      return num < 1e11 ? Math.round(num * 1000) : Math.round(num);
    }
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return undefined;
}

/**
 * Recursively collects files matching a predicate under rootDir without following symlinks.
 */
export function walkFiles(
  rootDir: string,
  predicate: (filePath: string, fileName: string) => boolean,
): string[] {
  if (!fs.existsSync(rootDir)) return [];
  const found: string[] = [];
  const stack: string[] = [rootDir];

  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && predicate(fullPath, entry.name)) {
        found.push(fullPath);
      }
    }
  }

  return found.sort();
}

/**
 * Extracts text from either a string or an array of content parts ({ text } / { content }).
 */
export function extractTextContent(content: unknown): string {
  if (typeof content === 'string') {
    return content.trim();
  }
  if (Array.isArray(content)) {
    const chunks: string[] = [];
    for (const part of content) {
      if (typeof part === 'string') {
        if (part.trim()) chunks.push(part.trim());
      } else if (part && typeof part === 'object') {
        const obj = part as Record<string, unknown>;
        if (typeof obj.text === 'string' && obj.text.trim()) {
          chunks.push(obj.text.trim());
        } else if (typeof obj.content === 'string' && obj.content.trim()) {
          chunks.push(obj.content.trim());
        }
      }
    }
    return chunks.join('\n').trim();
  }
  return '';
}
