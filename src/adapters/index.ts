import { GrillDistillConfig } from '../store/home.js';
import { SkillSyncTarget } from '../store/skills.js';
import { AntigravityAdapter } from './antigravity.js';
import { ClaudeAdapter } from './claude.js';
import { CodexAdapter } from './codex.js';
import { HermesAdapter } from './hermes.js';
import { AgentId, SessionAdapter } from './types.js';
import { WorkBuddyAdapter } from './workbuddy.js';

export interface AdapterOverrides {
  homeDir?: string;
  antigravityBrainRoot?: string;
  codexSessionsRoot?: string;
  hermesRoot?: string;
  workbuddyProjectsRoot?: string;
  claudeProjectsRoot?: string;
}

/**
 * Instantiates all adapters, optionally filtering by config.agents and applying custom root overrides.
 */
export function createAdapters(
  config?: GrillDistillConfig,
  overrides: AdapterOverrides = {},
): SessionAdapter[] {
  const enabled: Record<AgentId, boolean> = config?.agents ?? {
    antigravity: true,
    codex: true,
    hermes: true,
    workbuddy: true,
    claude: true,
  };

  const all: SessionAdapter[] = [
    new AntigravityAdapter({
      homeDir: overrides.homeDir,
      brainRoot: overrides.antigravityBrainRoot,
    }),
    new CodexAdapter({
      homeDir: overrides.homeDir,
      sessionsRoot: overrides.codexSessionsRoot,
    }),
    new HermesAdapter({
      homeDir: overrides.homeDir,
      hermesRoot: overrides.hermesRoot,
    }),
    new WorkBuddyAdapter({
      homeDir: overrides.homeDir,
      projectsRoot: overrides.workbuddyProjectsRoot,
    }),
    new ClaudeAdapter({
      homeDir: overrides.homeDir,
      projectsRoot: overrides.claudeProjectsRoot,
    }),
  ];

  return all.filter((adapter) => enabled[adapter.id] !== false);
}

/**
 * Converts installed adapters into SkillSyncTarget descriptors.
 */
export function adaptersToSyncTargets(adapters: SessionAdapter[]): SkillSyncTarget[] {
  return adapters
    .filter((a) => a.isInstalled())
    .map((a) => ({
      agentId: a.id,
      skillDir: a.getSkillInstallDir(),
      secondarySymlinkDir: a.getSecondarySkillSymlinkDir?.() ?? null,
      categoryDescription: a.getCategoryDescription?.(),
    }));
}

export * from './types.js';
export { AntigravityAdapter } from './antigravity.js';
export { CodexAdapter } from './codex.js';
export { HermesAdapter } from './hermes.js';
export { WorkBuddyAdapter } from './workbuddy.js';
export { ClaudeAdapter } from './claude.js';
