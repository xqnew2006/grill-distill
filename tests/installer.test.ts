import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DiscoveredSession, NormalizedTurn, SessionAdapter } from '../src/adapters/types.js';
import { isSessionEligible, markExistingSessionsBaseline } from '../src/core/distiller.js';
import { installIntoAgents } from '../src/installer/agents.js';
import { ensureHomeLayout } from '../src/store/home.js';
import { loadState, saveState } from '../src/store/state.js';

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

describe('Baseline & Multi-Agent Installer', () => {
  it('markExistingSessionsBaseline preserves already-distilled records and re-enables only on newer activity', async () => {
    const homeDir = makeTempDir('gd-base-');
    ensureHomeLayout(homeDir);
    const nowMs = Date.UTC(2026, 11, 14, 12, 0, 0);

    saveState(homeDir, {
      sessions: {
        'codex:already-done': {
          agent: 'codex',
          sessionId: 'already-done',
          lastActivityMs: nowMs - 20 * 3_600_000,
          distilledAtMs: nowMs - 2 * 3_600_000,
          turnCount: 10,
          reportPath: '/tmp/real-report.md',
        },
      },
    });

    const sessions: DiscoveredSession[] = [
      {
        agent: 'codex',
        sessionId: 'already-done',
        lastActivityMs: nowMs - 20 * 3_600_000,
        sourcePath: '/tmp/done.jsonl',
      },
      {
        agent: 'codex',
        sessionId: 'old-unseen',
        lastActivityMs: nowMs - 48 * 3_600_000,
        sourcePath: '/tmp/old.jsonl',
        approxMessageCount: 6,
      },
    ];

    const turns: NormalizedTurn[] = [
      { role: 'user', text: 'A detailed coding question with plenty of context for eligibility.' },
      { role: 'assistant', text: 'A detailed engineering solution with verification steps.' },
    ];

    const adapter: SessionAdapter = {
      id: 'codex',
      displayName: 'Codex',
      isInstalled: () => true,
      discoverSessions: async () => sessions,
      loadTranscript: async () => turns,
      getSkillInstallDir: () => null,
    };

    const res = await markExistingSessionsBaseline({ homeDir, adapters: [adapter], nowMs });
    expect(res.newlyBaselined).toBe(1);
    expect(res.alreadyTracked).toBe(1);

    const state = loadState(homeDir);
    expect(state.sessions['codex:already-done'].reportPath).toBe('/tmp/real-report.md');
    expect(state.sessions['codex:old-unseen'].reportPath).toBe('baseline-skipped');

    // Old unseen session is now skipped
    const checkSame = isSessionEligible(sessions[1], turns, state, 10, nowMs, false);
    expect(checkSame.eligible).toBe(false);

    // If new activity arrives and sits idle 10h+, it becomes eligible again
    const updatedSession: DiscoveredSession = {
      ...sessions[1],
      lastActivityMs: nowMs + 1 * 3_600_000,
    };
    const checkUpdated = isSessionEligible(
      updatedSession,
      turns,
      state,
      10,
      nowMs + 11.5 * 3_600_000,
      false,
    );
    expect(checkUpdated.eligible).toBe(true);
  });

  it('installIntoAgents merges JSON, Codex TOML, and Hermes YAML idempotently with backups', () => {
    const homeDir = makeTempDir('gd-inst-home-');
    const fakeUserHome = makeTempDir('gd-user-home-');
    ensureHomeLayout(homeDir);

    // Prepare fake ~/.workbuddy, ~/.codex, ~/.hermes
    fs.mkdirSync(path.join(fakeUserHome, '.workbuddy'), { recursive: true });
    fs.writeFileSync(
      path.join(fakeUserHome, '.workbuddy', 'mcp.json'),
      JSON.stringify({ mcpServers: { other: { command: 'echo' } } }, null, 2),
      'utf8',
    );

    fs.mkdirSync(path.join(fakeUserHome, '.codex'), { recursive: true });
    fs.writeFileSync(
      path.join(fakeUserHome, '.codex', 'config.toml'),
      '[mcp_servers.solidcraft]\ncommand = "/usr/bin/solidcraft-cli"\nargs = ["mcp"]\n',
      'utf8',
    );

    fs.mkdirSync(path.join(fakeUserHome, '.hermes'), { recursive: true });
    fs.writeFileSync(
      path.join(fakeUserHome, '.hermes', 'config.yaml'),
      '# comment\n_config_version: 2\n# mcp_servers:\n#   example:\n',
      'utf8',
    );

    const cliEntry = path.resolve(process.cwd(), 'dist', 'cli.js');
    const first = installIntoAgents(homeDir, {
      dryRun: false,
      cliEntryPath: cliEntry,
      userHome: fakeUserHome,
    });
    expect(first.mcpPlans.every((p) => p.action === 'merged')).toBe(true);

    // Run a second time to verify idempotency (no duplicate sections)
    const second = installIntoAgents(homeDir, {
      dryRun: false,
      cliEntryPath: cliEntry,
      userHome: fakeUserHome,
    });
    expect(second.mcpPlans.every((p) => p.action === 'merged')).toBe(true);

    const codexToml = fs.readFileSync(path.join(fakeUserHome, '.codex', 'config.toml'), 'utf8');
    expect(codexToml.match(/\[mcp_servers\.grill-distill\]/g)).toHaveLength(1);
    expect(codexToml).toContain('[mcp_servers.solidcraft]');

    const hermesYaml = fs.readFileSync(path.join(fakeUserHome, '.hermes', 'config.yaml'), 'utf8');
    expect(hermesYaml.match(/^mcp_servers:/gm)).toHaveLength(1);
    expect(hermesYaml.match(/^  grill-distill:/gm)).toHaveLength(1);
    expect(hermesYaml).toContain('_config_version: 2');

    const wbJson = JSON.parse(
      fs.readFileSync(path.join(fakeUserHome, '.workbuddy', 'mcp.json'), 'utf8'),
    );
    expect(wbJson.mcpServers.other).toBeDefined();
    expect(wbJson.mcpServers['grill-distill']).toBeDefined();

    const codexAgentsMd = fs.readFileSync(path.join(fakeUserHome, '.codex', 'AGENTS.md'), 'utf8');
    expect(codexAgentsMd.match(/<!-- grill-distill:start -->/g)).toHaveLength(1);
    expect(codexAgentsMd).toContain('grill_request');
  });
});
