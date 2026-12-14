import { z } from 'zod';
import { LlmDriver } from '../llm/driver.js';
import { extractMemoryBullets, readMemoryFiles } from '../store/memory.js';
import { inspectProjectSignals, ProjectSignals } from './griller.js';

export type GrillAnswersInput = Record<string, string> | string | undefined;

export interface EnhancePromptResult {
  enhancedPrompt: string;
  appliedUserPreferences: string[];
  appliedProjectMemories: string[];
  projectSignals: ProjectSignals;
  backend: string;
}

const LlmEnhanceSchema = z.object({
  enhancedPrompt: z.string().min(20),
});

function formatGrillAnswers(grillAnswers: GrillAnswersInput): string {
  if (!grillAnswers) return '- No additional grilling answers provided.';
  if (typeof grillAnswers === 'string') {
    const trimmed = grillAnswers.trim();
    return trimmed ? trimmed : '- No additional grilling answers provided.';
  }
  const entries = Object.entries(grillAnswers).filter(([, v]) => String(v).trim().length > 0);
  if (entries.length === 0) return '- No additional grilling answers provided.';
  return entries.map(([k, v]) => `- **${k}**: ${String(v).trim()}`).join('\n');
}

function buildDeterministicEnhancedPrompt(params: {
  rawRequest: string;
  grillAnswersText: string;
  userBullets: string[];
  memoryBullets: string[];
  signals: ProjectSignals;
}): string {
  const stackLine =
    params.signals.languages.length > 0
      ? `Detected workspace stack: ${params.signals.languages.join(', ')}${params.signals.testRunner ? ` (test runner: ${params.signals.testRunner})` : ''}.`
      : 'Respect the user preferences and target repository conventions.';

  const userPrefsBlock =
    params.userBullets.length > 0
      ? params.userBullets.map((b) => `- ${b}`).join('\n')
      : '- Follow clean, idiomatic engineering practices without unnecessary churn.';

  const projectMemBlock =
    params.memoryBullets.length > 0
      ? params.memoryBullets.map((b) => `- ${b}`).join('\n')
      : '- Inspect relevant files before editing; preserve unrelated comments and behavior.';

  return `[Role & Workspace Context]
You are a senior software engineer executing a clarified, scoped engineering task.
${params.signals.cwd ? `Target workspace: ${params.signals.cwd}` : 'Target workspace: current working directory'}
${stackLine}

[Core Objective]
${params.rawRequest.trim()}

[Resolved Grill Decisions & User Preferences]
### Clarified Decisions
${params.grillAnswersText}

### Standing User Preferences (USER.md)
${userPrefsBlock}

### Distilled Project Lessons (MEMORY.md)
${projectMemBlock}

[Execution Steps]
1. Locate and inspect only the relevant files, schemas, and call sites required for this objective.
2. Design the smallest clean module structure with single-purpose helpers and clear input/output contracts.
3. Implement the changes incrementally, reusing existing helpers and patterns instead of duplicating logic.
4. Run automated tests, typechecks, and/or smoke verification after the final edit.

[Constraints & Anti-Hallucination Guardrails]
- Do NOT fabricate file paths, APIs, command outputs, or test results; verify every claim directly from files or tool output.
- Do NOT touch unrelated files, live system configurations, or existing unrelated docstrings/comments unless explicitly required.
- Fail explicitly with actionable errors on invalid inputs or missing dependencies rather than silently swallowing failures.

[Verification & Acceptance Criteria]
- All builds, typechecks, and relevant tests pass after the final edit.
- Every clarified requirement from [Resolved Grill Decisions & User Preferences] is demonstrably satisfied.
- Report exact files modified/created and exact commands + observed outputs.`;
}

/**
 * Combines rawRequest, Grill answers, USER.md, MEMORY.md, and workspace signals
 * into a 6-section production prompt ready for any coding agent.
 */
export async function enhancePrompt(params: {
  rawRequest: string;
  grillAnswers?: GrillAnswersInput;
  homeDir: string;
  projectCwd?: string;
  useLlm?: boolean;
  driver?: LlmDriver;
}): Promise<EnhancePromptResult> {
  const { userMd, memoryMd } = readMemoryFiles(params.homeDir);
  const userBullets = extractMemoryBullets(userMd);
  const memoryBullets = extractMemoryBullets(memoryMd);
  const signals = inspectProjectSignals(params.projectCwd);
  const grillAnswersText = formatGrillAnswers(params.grillAnswers);

  let enhancedPrompt: string | null = null;
  let backend = 'deterministic';

  if (params.useLlm && params.driver) {
    const systemPrompt = `You are a Principal Prompt Architect (WorkBuddy + Hermes style).
Transform the user's raw request, their post-grilling answers, and their persistent USER.md / MEMORY.md knowledge into a crisp, high-signal, execution-ready prompt.
Your output MUST contain all 6 exact section headers:
[Role & Workspace Context]
[Core Objective]
[Resolved Grill Decisions & User Preferences]
[Execution Steps]
[Constraints & Anti-Hallucination Guardrails]
[Verification & Acceptance Criteria]

Return JSON: { "enhancedPrompt": "..." }`;

    const userPrompt = `RAW REQUEST:
${params.rawRequest}

GRILL ANSWERS:
${grillAnswersText}

USER.md:
${userBullets.length ? userBullets.map((b) => `- ${b}`).join('\n') : '(none)'}

MEMORY.md:
${memoryBullets.length ? memoryBullets.map((b) => `- ${b}`).join('\n') : '(none)'}

WORKSPACE SIGNALS:
${JSON.stringify(signals)}`;

    try {
      const res = await params.driver.completeJson(systemPrompt, userPrompt, LlmEnhanceSchema);
      const candidate = res.data.enhancedPrompt;
      if (candidate.includes('[Core Objective]') && candidate.includes('[Verification & Acceptance Criteria]')) {
        enhancedPrompt = candidate;
        backend = res.backend;
      }
    } catch {
      // Fall back cleanly to deterministic template
    }
  }

  if (!enhancedPrompt) {
    enhancedPrompt = buildDeterministicEnhancedPrompt({
      rawRequest: params.rawRequest,
      grillAnswersText,
      userBullets,
      memoryBullets,
      signals,
    });
  }

  return {
    enhancedPrompt,
    appliedUserPreferences: userBullets,
    appliedProjectMemories: memoryBullets,
    projectSignals: signals,
    backend,
  };
}
