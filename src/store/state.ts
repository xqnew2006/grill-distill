import fs from 'node:fs';
import path from 'node:path';
import { ensureHomeLayout } from './home.js';

export interface DistilledSessionRecord {
  agent: string;
  sessionId: string;
  lastActivityMs: number;
  distilledAtMs: number;
  turnCount: number;
  reportPath: string;
  candidateSkillSlug?: string;
}

export interface DistillState {
  sessions: Record<string, DistilledSessionRecord>;
}

/**
 * Builds the canonical ledger key for a session.
 */
export function sessionLedgerKey(agent: string, sessionId: string): string {
  return `${agent}:${sessionId}`;
}

/**
 * Loads distillation ledger state from <homeDir>/state.json.
 */
export function loadState(homeDir: string): DistillState {
  ensureHomeLayout(homeDir);
  const statePath = path.join(homeDir, 'state.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8')) as Partial<DistillState>;
    return {
      sessions: parsed.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {},
    };
  } catch {
    return { sessions: {} };
  }
}

/**
 * Persists distillation ledger state atomically to <homeDir>/state.json.
 */
export function saveState(homeDir: string, state: DistillState): void {
  ensureHomeLayout(homeDir);
  const statePath = path.join(homeDir, 'state.json');
  const tmpPath = `${statePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, statePath);
}
