import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { adaptersToSyncTargets, createAdapters } from '../adapters/index.js';
import { AgentId } from '../adapters/types.js';
import { ensureHomeLayout, loadConfig } from '../store/home.js';
import { SyncSkillsResult, syncApprovedSkills } from '../store/skills.js';

export interface McpConfigPlan {
  agentId: AgentId;
  configPath: string;
  format: 'json' | 'toml' | 'yaml';
  action: 'merged' | 'planned' | 'manual_snippet' | 'skipped';
  snippet?: string;
  backupPath?: string;
}

export interface InstallReport {
  detectedAgents: AgentId[];
  skillSync: SyncSkillsResult;
  mcpPlans: McpConfigPlan[];
  dryRun: boolean;
}

/**
 * Resolves the bundled skills/grill-distill directory relative to package root.
 */
export function resolveBundledSkillDir(): string {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(thisDir, '..', '..', 'skills', 'grill-distill'),
    path.resolve(thisDir, '..', 'skills', 'grill-distill'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'SKILL.md'))) {
      return dir;
    }
  }
  return candidates[0];
}

function mergeJsonMcpConfig(
  configPath: string,
  command: string,
  args: string[],
  dryRun: boolean,
): { action: 'merged' | 'planned'; backupPath?: string } {
  if (dryRun) {
    return { action: 'planned' };
  }

  let existing: Record<string, unknown> = {};
  let backupPath: string | undefined;

  if (fs.existsSync(configPath)) {
    const raw = fs.readFileSync(configPath, 'utf8');
    backupPath = `${configPath}.bak-${Date.now()}`;
    fs.writeFileSync(backupPath, raw, 'utf8');
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
      }
    } catch {
      existing = {};
    }
  } else {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
  }

  const servers =
    existing.mcpServers && typeof existing.mcpServers === 'object' && !Array.isArray(existing.mcpServers)
      ? ({ ...(existing.mcpServers as Record<string, unknown>) } as Record<string, unknown>)
      : {};

  servers['grill-distill'] = { command, args };
  existing.mcpServers = servers;

  fs.writeFileSync(configPath, JSON.stringify(existing, null, 2) + '\n', 'utf8');
  return { action: 'merged', backupPath };
}

/**
 * Installs the bundled grill-distill skill, syncs approved skills, and configures/prepares MCP registration.
 */
export function installIntoAgents(
  homeDir: string,
  options: { dryRun: boolean; cliEntryPath: string; userHome?: string },
): InstallReport {
  ensureHomeLayout(homeDir);
  const config = loadConfig(homeDir);
  const userHome = options.userHome ?? os.homedir();
  const adapters = createAdapters(config, { homeDir: userHome });
  const installedAdapters = adapters.filter((a) => a.isInstalled());
  const detectedAgents = installedAdapters.map((a) => a.id);

  const targets = adaptersToSyncTargets(installedAdapters);
  const bundledSkillDir = resolveBundledSkillDir();
  const extraSkillDirs = fs.existsSync(path.join(bundledSkillDir, 'SKILL.md'))
    ? [{ slug: 'grill-distill', sourceDir: bundledSkillDir }]
    : [];

  const skillSync = syncApprovedSkills(homeDir, targets, {
    dryRun: options.dryRun,
    extraSkillDirs,
  });

  const command = process.execPath;
  const args = [options.cliEntryPath, '--home', homeDir, 'mcp'];
  const mcpPlans: McpConfigPlan[] = [];

  for (const agent of detectedAgents) {
    if (agent === 'workbuddy') {
      const cfgPath = path.join(userHome, '.workbuddy', 'mcp.json');
      const res = mergeJsonMcpConfig(cfgPath, command, args, options.dryRun);
      mcpPlans.push({
        agentId: agent,
        configPath: cfgPath,
        format: 'json',
        action: res.action,
        backupPath: res.backupPath,
      });
    } else if (agent === 'antigravity') {
      const cfgPath = path.join(userHome, '.gemini', 'config', 'mcp_config.json');
      const res = mergeJsonMcpConfig(cfgPath, command, args, options.dryRun);
      mcpPlans.push({
        agentId: agent,
        configPath: cfgPath,
        format: 'json',
        action: res.action,
        backupPath: res.backupPath,
      });
    } else if (agent === 'claude') {
      const cfgPath = path.join(userHome, '.claude.json');
      const res = mergeJsonMcpConfig(cfgPath, command, args, options.dryRun);
      mcpPlans.push({
        agentId: agent,
        configPath: cfgPath,
        format: 'json',
        action: res.action,
        backupPath: res.backupPath,
      });
    } else if (agent === 'codex') {
      const cfgPath = path.join(userHome, '.codex', 'config.toml');
      const snippet = `[mcp_servers.grill-distill]\ncommand = ${JSON.stringify(command)}\nargs = ${JSON.stringify(args)}`;
      mcpPlans.push({
        agentId: agent,
        configPath: cfgPath,
        format: 'toml',
        action: 'manual_snippet',
        snippet,
      });
    } else if (agent === 'hermes') {
      const cfgPath = path.join(userHome, '.hermes', 'config.yaml');
      const snippet = `mcp_servers:\n  grill-distill:\n    command: ${JSON.stringify(command)}\n    args: ${JSON.stringify(args)}`;
      mcpPlans.push({
        agentId: agent,
        configPath: cfgPath,
        format: 'yaml',
        action: 'manual_snippet',
        snippet,
      });
    }
  }

  return {
    detectedAgents,
    skillSync,
    mcpPlans,
    dryRun: options.dryRun,
  };
}
