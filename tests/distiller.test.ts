import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { DiscoveredSession, INTERNAL_MARKER, NormalizedTurn, SessionAdapter } from '../src/adapters/types.js';
import { distillSession, isSessionEligible } from '../src/core/distiller.js';
import { LlmDriver } from '../src/llm/driver.js';
import { ensureHomeLayout } from '../src/store/home.js';
import { applyMemoryUpdates, readMemoryFiles } from '../src/store/memory.js';
import { approveSkill, listSkills } from '../src/store/skills.js';
import { loadState } from '../src/store/state.js';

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

class MockAdapter implements SessionAdapter {
  readonly id = 'codex' as const;
  readonly displayName = 'Codex Mock';
  constructor(private readonly turns: NormalizedTurn[]) {}
  isInstalled() {
    return true;
  }
  async discoverSessions(): Promise<DiscoveredSession[]> {
    return [];
  }
  async loadTranscript(): Promise<NormalizedTurn[]> {
    return this.turns;
  }
  getSkillInstallDir(): string | null {
    return null;
  }
}

class MockDriver implements LlmDriver {
  calls = 0;
  constructor(private readonly payload: unknown) {}
  describeAvailability() {
    return { apiConfigured: true, apiLabel: 'mock', cliAvailable: [] };
  }
  async completeText() {
    return { text: JSON.stringify(this.payload), backend: 'mock' };
  }
  async completeJson<T, D extends z.ZodTypeDef = z.ZodTypeDef, I = unknown>(
    _sys: string,
    _usr: string,
    schema: z.ZodType<T, D, I>,
  ) {
    this.calls += 1;
    return { data: schema.parse(this.payload), backend: 'mock' };
  }
}

describe('10h Distiller, Ledger, Budgets, and Skill Approval', () => {
  it('enforces 10-hour idle threshold (9.9h skipped, 10.1h eligible) and prevents re-distill unless new activity arrives', async () => {
    const homeDir = makeTempDir('gd-distill-');
    ensureHomeLayout(homeDir);
    const nowMs = Date.UTC(2026, 11, 14, 12, 0, 0);

    const turns: NormalizedTurn[] = [
      { role: 'user', text: 'Please debug why our TypeScript build fails on NodeNext imports and fix tests.' },
      { role: 'assistant', text: 'Updated tsconfig moduleResolution to NodeNext and added .js extensions.' },
    ];
    const adapter = new MockAdapter(turns);
    const driver = new MockDriver({
      summary: 'Fixed NodeNext import extensions in tsconfig.',
      userUpdates: { addOrUpdate: ['Prefer TypeScript with NodeNext resolution'], removeOutdated: [] },
      memoryUpdates: { addOrUpdate: ['Use .js extensions in relative TS imports under NodeNext'], removeOutdated: [] },
      candidateSkill: {
        slug: 'fix-nodenext-imports',
        name: 'Fix NodeNext Imports',
        description: 'Resolve TypeScript ESM NodeNext relative import extension errors',
        whenToUse: ['When tsc fails on relative ESM imports'],
        steps: ['Check tsconfig.json moduleResolution', 'Append .js to relative TS imports'],
        pitfalls: ['Do not omit .js in ESM output'],
      },
    });

    const session99: DiscoveredSession = {
      agent: 'codex',
      sessionId: 'sess-1',
      lastActivityMs: nowMs - 9.9 * 3_600_000,
      sourcePath: '/tmp/s1.jsonl',
    };

    const resTooFresh = await distillSession(session99, adapter, homeDir, driver, { nowMs });
    expect(resTooFresh.status).toBe('skipped');
    expect(resTooFresh.reason).toContain('9.9h < required 10h');
    expect(driver.calls).toBe(0);

    const session101: DiscoveredSession = {
      ...session99,
      lastActivityMs: nowMs - 10.1 * 3_600_000,
    };

    const resReady = await distillSession(session101, adapter, homeDir, driver, { nowMs });
    expect(resReady.status).toBe('distilled');
    expect(resReady.stagedSkillSlug).toBe('fix-nodenext-imports');
    expect(driver.calls).toBe(1);

    // Repeating without new activity must skip
    const resRepeat = await distillSession(session101, adapter, homeDir, driver, { nowMs: nowMs + 60_000 });
    expect(resRepeat.status).toBe('skipped');
    expect(resRepeat.reason).toContain('Already distilled');

    // New activity followed by another 10h idle must re-distill
    const sessionNewActivity: DiscoveredSession = {
      ...session101,
      lastActivityMs: nowMs + 1 * 3_600_000,
    };
    const resReDistill = await distillSession(sessionNewActivity, adapter, homeDir, driver, {
      nowMs: nowMs + 11.2 * 3_600_000,
    });
    expect(resReDistill.status).toBe('distilled');
    expect(driver.calls).toBe(2);
    expect(Object.keys(loadState(homeDir).sessions)).toHaveLength(1);
  });

  it('rejects internal curator sessions to prevent infinite CLI loops', () => {
    const nowMs = Date.now();
    const session: DiscoveredSession = {
      agent: 'hermes',
      sessionId: 'internal-1',
      lastActivityMs: nowMs - 20 * 3_600_000,
      sourcePath: '/tmp/state.db',
    };
    const turns: NormalizedTurn[] = [
      { role: 'user', text: `${INTERNAL_MARKER}\nSummarize this session.` },
      { role: 'assistant', text: '{"summary":"done"}' },
    ];
    const check = isSessionEligible(session, turns, { sessions: {} }, 10, nowMs, true);
    expect(check.eligible).toBe(false);
    expect(check.reason).toContain('loop prevention');
  });

  it('enforces character budgets and writes backups on USER.md / MEMORY.md updates', () => {
    const homeDir = makeTempDir('gd-mem-');
    ensureHomeLayout(homeDir);

    applyMemoryUpdates(
      homeDir,
      'USER.md',
      {
        addOrUpdate: [
          'First preference item that is fairly long so budget pruning triggers predictably',
          'Second preference item that is also fairly long so budget pruning triggers predictably',
          'Third newest preference item that should survive budget pruning',
        ],
      },
      260,
    );

    const { userMd } = readMemoryFiles(homeDir);
    expect(userMd.length).toBeLessThanOrEqual(260);
    expect(userMd).toContain('Third newest preference');
    expect(userMd).not.toContain('First preference item');
    const backups = fs.readdirSync(path.join(homeDir, 'backups'));
    expect(backups.length).toBeGreaterThanOrEqual(1);
  });

  it('stages candidate skills in pending-skills and syncs to multiple agents only upon approval', async () => {
    const homeDir = makeTempDir('gd-skill-');
    const targetCodex = makeTempDir('gd-sync-codex-');
    const targetWorkBuddy = makeTempDir('gd-sync-wb-');
    ensureHomeLayout(homeDir);

    const nowMs = Date.UTC(2026, 11, 14, 12, 0, 0);
    const turns: NormalizedTurn[] = [
      { role: 'user', text: 'Create a reusable release checklist workflow for npm packages with tsc.' },
      { role: 'assistant', text: 'Verified npm pack dry-run, build, tests, and publish steps.' },
    ];
    const driver = new MockDriver({
      summary: 'Created npm release checklist.',
      userUpdates: { addOrUpdate: [], removeOutdated: [] },
      memoryUpdates: { addOrUpdate: [], removeOutdated: [] },
      candidateSkill: {
        slug: 'npm-release-check',
        name: 'NPM Release Checklist',
        description: 'Validate build, tests, and tarball contents before npm publish',
        whenToUse: ['Before publishing an npm package'],
        steps: ['Run npm run build', 'Run npm test', 'Inspect npm pack --dry-run'],
        pitfalls: ['Never publish without dist/ included'],
      },
    });

    await distillSession(
      {
        agent: 'codex',
        sessionId: 's-skill',
        lastActivityMs: nowMs - 12 * 3_600_000,
        sourcePath: '/tmp/s.jsonl',
      },
      new MockAdapter(turns),
      homeDir,
      driver,
      { nowMs },
    );

    // Before approval: pending has 1, approved has 0, target dirs untouched
    expect(listSkills(homeDir).pending).toHaveLength(1);
    expect(listSkills(homeDir).approved).toHaveLength(0);
    expect(fs.existsSync(path.join(targetCodex, 'npm-release-check', 'SKILL.md'))).toBe(false);

    // Approve and sync
    approveSkill(homeDir, 'npm-release-check', [
      { agentId: 'codex', skillDir: targetCodex },
      { agentId: 'workbuddy', skillDir: targetWorkBuddy },
    ]);

    expect(listSkills(homeDir).pending).toHaveLength(0);
    expect(listSkills(homeDir).approved).toHaveLength(1);
    expect(fs.existsSync(path.join(targetCodex, 'npm-release-check', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(targetWorkBuddy, 'npm-release-check', 'SKILL.md'))).toBe(true);
  });
});
