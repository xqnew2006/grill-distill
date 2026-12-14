import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';

export const GrillDistillConfigSchema = z.object({
  idleHours: z.number().min(0).default(10),
  pollIntervalMinutes: z.number().min(1).default(15),
  budgets: z
    .object({
      userMaxChars: z.number().int().min(200).default(4000),
      memoryMaxChars: z.number().int().min(200).default(8000),
    })
    .default({ userMaxChars: 4000, memoryMaxChars: 8000 }),
  llm: z
    .object({
      mode: z.enum(['auto', 'api', 'cli']).default('auto'),
      baseUrl: z.string().optional(),
      apiKeyEnv: z.string().optional(),
      model: z.string().optional(),
      cliPreference: z.array(z.enum(['hermes', 'codex'])).default(['hermes', 'codex']),
    })
    .default({ mode: 'auto', cliPreference: ['hermes', 'codex'] }),
  agents: z
    .object({
      antigravity: z.boolean().default(true),
      codex: z.boolean().default(true),
      hermes: z.boolean().default(true),
      workbuddy: z.boolean().default(true),
      claude: z.boolean().default(true),
    })
    .default({
      antigravity: true,
      codex: true,
      hermes: true,
      workbuddy: true,
      claude: true,
    }),
});

export type GrillDistillConfig = z.infer<typeof GrillDistillConfigSchema>;

export const DEFAULT_USER_MD = `# User Preferences & Working Style

> Maintained automatically by grill-distill. Add or prune preferences anytime.

`;

export const DEFAULT_MEMORY_MD = `# Cross-Agent Project & Workflow Memory

> Distilled automatically after idle sessions (10h+ by default) and shared across agents.

`;

/**
 * Resolves the grill-distill data directory from explicit flag, env var, or ~/.grill-distill.
 */
export function resolveHomeDir(explicitHome?: string): string {
  const candidate = explicitHome?.trim() || process.env.GRILL_DISTILL_HOME?.trim();
  if (candidate) {
    return path.resolve(candidate);
  }
  return path.join(os.homedir(), '.grill-distill');
}

/**
 * Ensures the required directory structure and starter files exist under homeDir.
 */
export function ensureHomeLayout(homeDir: string): void {
  const dirs = [
    homeDir,
    path.join(homeDir, 'backups'),
    path.join(homeDir, 'pending-skills'),
    path.join(homeDir, 'skills'),
    path.join(homeDir, 'reports'),
  ];
  for (const dir of dirs) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const configPath = path.join(homeDir, 'config.json');
  if (!fs.existsSync(configPath)) {
    const defaults = GrillDistillConfigSchema.parse({});
    fs.writeFileSync(configPath, JSON.stringify(defaults, null, 2) + '\n', 'utf8');
  }

  const userPath = path.join(homeDir, 'USER.md');
  if (!fs.existsSync(userPath)) {
    fs.writeFileSync(userPath, DEFAULT_USER_MD, 'utf8');
  }

  const memoryPath = path.join(homeDir, 'MEMORY.md');
  if (!fs.existsSync(memoryPath)) {
    fs.writeFileSync(memoryPath, DEFAULT_MEMORY_MD, 'utf8');
  }

  const statePath = path.join(homeDir, 'state.json');
  if (!fs.existsSync(statePath)) {
    fs.writeFileSync(statePath, JSON.stringify({ sessions: {} }, null, 2) + '\n', 'utf8');
  }
}

/**
 * Loads and validates config.json from homeDir, filling missing defaults cleanly.
 */
export function loadConfig(homeDir: string): GrillDistillConfig {
  ensureHomeLayout(homeDir);
  const configPath = path.join(homeDir, 'config.json');
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    return GrillDistillConfigSchema.parse(raw);
  } catch {
    return GrillDistillConfigSchema.parse({});
  }
}

/**
 * Validates and persists config.json to homeDir.
 */
export function saveConfig(homeDir: string, config: GrillDistillConfig): GrillDistillConfig {
  ensureHomeLayout(homeDir);
  const validated = GrillDistillConfigSchema.parse(config);
  fs.writeFileSync(
    path.join(homeDir, 'config.json'),
    JSON.stringify(validated, null, 2) + '\n',
    'utf8',
  );
  return validated;
}
