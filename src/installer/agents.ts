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

export interface InstructionPlan {
  agentId: AgentId;
  filePath: string;
  action: 'merged' | 'planned';
  backupPath?: string;
}

export interface InstallReport {
  detectedAgents: AgentId[];
  skillSync: SyncSkillsResult;
  mcpPlans: McpConfigPlan[];
  instructionPlans: InstructionPlan[];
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

function writeBackupIfExists(configPath: string): { existing: string; backupPath?: string } {
  if (!fs.existsSync(configPath)) {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    return { existing: '' };
  }
  const existing = fs.readFileSync(configPath, 'utf8');
  const backupPath = `${configPath}.bak-${Date.now()}`;
  fs.writeFileSync(backupPath, existing, 'utf8');
  return { existing, backupPath };
}

/**
 * Safely merges [mcp_servers.grill-distill] into Codex config.toml with backup.
 */
export function mergeCodexTomlMcpConfig(
  configPath: string,
  command: string,
  args: string[],
  dryRun: boolean,
): { action: 'merged' | 'planned'; backupPath?: string } {
  if (dryRun) return { action: 'planned' };

  const { existing, backupPath } = writeBackupIfExists(configPath);
  const block = `[mcp_servers.grill-distill]\ncommand = ${JSON.stringify(command)}\nargs = ${JSON.stringify(args)}\n`;

  const headerRegex = /^\[mcp_servers\.(?:"grill-distill"|grill-distill)\][ \t]*$/m;
  const match = headerRegex.exec(existing);
  let updated: string;

  if (match) {
    const startIdx = match.index;
    const afterHeader = startIdx + match[0].length;
    const rest = existing.slice(afterHeader);
    const nextTableMatch = /\n\[/.exec(rest);
    const endIdx = nextTableMatch ? afterHeader + nextTableMatch.index + 1 : existing.length;
    const before = existing.slice(0, startIdx);
    const after = existing.slice(endIdx);
    const sepAfter = after && !after.startsWith('\n') ? '\n' : '';
    updated = `${before}${block}${sepAfter}${after}`;
  } else {
    const prefix = existing.length === 0 ? '' : existing.endsWith('\n') ? '\n' : '\n\n';
    updated = `${existing}${prefix}${block}`;
  }

  fs.writeFileSync(configPath, updated, 'utf8');
  return { action: 'merged', backupPath };
}

/**
 * Safely merges mcp_servers.grill-distill into Hermes config.yaml with backup.
 */
export function mergeHermesYamlMcpConfig(
  configPath: string,
  command: string,
  args: string[],
  dryRun: boolean,
): { action: 'merged' | 'planned'; backupPath?: string } {
  if (dryRun) return { action: 'planned' };

  const { existing, backupPath } = writeBackupIfExists(configPath);
  const entryLines = [
    '  grill-distill:',
    `    command: ${JSON.stringify(command)}`,
    `    args: ${JSON.stringify(args)}`,
  ];

  const topLevelRegex = /^mcp_servers:[ \t]*(?:#.*)?$/m;
  const topMatch = topLevelRegex.exec(existing);

  let updated: string;
  if (!topMatch) {
    const prefix = existing.length === 0 ? '' : existing.endsWith('\n') ? '\n' : '\n\n';
    updated = `${existing}${prefix}mcp_servers:\n${entryLines.join('\n')}\n`;
  } else {
    const lines = existing.split(/\r?\n/);
    const topLineIdx = existing.slice(0, topMatch.index).split(/\r?\n/).length - 1;

    // Locate end of mcp_servers top-level section
    let sectionEnd = topLineIdx + 1;
    let existingEntryStart = -1;
    let existingEntryEnd = -1;

    while (sectionEnd < lines.length) {
      const line = lines[sectionEnd];
      const trimmed = line.trim();
      if (trimmed !== '' && !trimmed.startsWith('#') && !/^\s/.test(line)) {
        break;
      }
      if (/^  grill-distill:[ \t]*(?:#.*)?$/.test(line)) {
        existingEntryStart = sectionEnd;
        let ptr = sectionEnd + 1;
        while (ptr < lines.length) {
          const sub = lines[ptr];
          const subTrim = sub.trim();
          if (subTrim !== '' && !subTrim.startsWith('#') && !/^    /.test(sub)) {
            break;
          }
          ptr += 1;
        }
        existingEntryEnd = ptr;
      }
      sectionEnd += 1;
    }

    if (existingEntryStart !== -1) {
      lines.splice(existingEntryStart, existingEntryEnd - existingEntryStart, ...entryLines);
    } else {
      lines.splice(topLineIdx + 1, 0, ...entryLines);
    }
    updated = lines.join('\n');
    if (!updated.endsWith('\n')) updated += '\n';
  }

  fs.writeFileSync(configPath, updated, 'utf8');
  return { action: 'merged', backupPath };
}

const INSTRUCTION_START = '<!-- grill-distill:start -->';
const INSTRUCTION_END = '<!-- grill-distill:end -->';
const INSTRUCTION_BLOCK = `${INSTRUCTION_START}
## Pre-Execution Protocol (grill-distill)

When the user submits a new, broad, or underspecified coding/building request (for example: "write a tool", "build X", "refactor Y") and has NOT already answered clarifying questions:
1. **Do NOT write code or edit files yet.**
2. Call the \`grill_request\` MCP tool first (passing \`rawRequest\` and \`projectCwd\`).
3. Present the returned clarifying questions concisely to the user and wait for their answers.
4. Call \`enhance_prompt\` with \`rawRequest\` + the user's answers, then execute the resulting plan.
5. Whenever the user states a standing preference, call \`remember_preference\` immediately.
${INSTRUCTION_END}`;

/**
 * Safely injects or updates the delimited grill-distill protocol block in global agent rules files.
 */
export function mergeGlobalInstructionsFile(
  filePath: string,
  dryRun: boolean,
): { action: 'merged' | 'planned'; backupPath?: string } {
  if (dryRun) return { action: 'planned' };

  const { existing, backupPath } = writeBackupIfExists(filePath);
  const blockRegex = new RegExp(
    `${INSTRUCTION_START}[\\s\\S]*?${INSTRUCTION_END}`,
    'm',
  );

  let updated: string;
  if (blockRegex.test(existing)) {
    updated = existing.replace(blockRegex, INSTRUCTION_BLOCK);
  } else {
    const prefix = existing.length === 0 ? '' : existing.endsWith('\n') ? '\n' : '\n\n';
    updated = `${existing}${prefix}${INSTRUCTION_BLOCK}\n`;
  }

  fs.writeFileSync(filePath, updated, 'utf8');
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
  const instructionPlans: InstructionPlan[] = [];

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
      const instPath = path.join(userHome, '.workbuddy', 'SOUL.md');
      const instRes = mergeGlobalInstructionsFile(instPath, options.dryRun);
      instructionPlans.push({ agentId: agent, filePath: instPath, ...instRes });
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
      const instPath = path.join(userHome, '.gemini', 'GEMINI.md');
      const instRes = mergeGlobalInstructionsFile(instPath, options.dryRun);
      instructionPlans.push({ agentId: agent, filePath: instPath, ...instRes });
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
      const instPath = path.join(userHome, '.claude', 'CLAUDE.md');
      const instRes = mergeGlobalInstructionsFile(instPath, options.dryRun);
      instructionPlans.push({ agentId: agent, filePath: instPath, ...instRes });
    } else if (agent === 'codex') {
      const cfgPath = path.join(userHome, '.codex', 'config.toml');
      const res = mergeCodexTomlMcpConfig(cfgPath, command, args, options.dryRun);
      mcpPlans.push({
        agentId: agent,
        configPath: cfgPath,
        format: 'toml',
        action: res.action,
        backupPath: res.backupPath,
      });
      const instPath = path.join(userHome, '.codex', 'AGENTS.md');
      const instRes = mergeGlobalInstructionsFile(instPath, options.dryRun);
      instructionPlans.push({ agentId: agent, filePath: instPath, ...instRes });
    } else if (agent === 'hermes') {
      const cfgPath = path.join(userHome, '.hermes', 'config.yaml');
      const res = mergeHermesYamlMcpConfig(cfgPath, command, args, options.dryRun);
      mcpPlans.push({
        agentId: agent,
        configPath: cfgPath,
        format: 'yaml',
        action: res.action,
        backupPath: res.backupPath,
      });
    }
  }

  return {
    detectedAgents,
    skillSync,
    mcpPlans,
    instructionPlans,
    dryRun: options.dryRun,
  };
}
