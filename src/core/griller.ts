import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { LlmDriver } from '../llm/driver.js';
import { extractMemoryBullets, readMemoryFiles } from '../store/memory.js';

export interface ProjectSignals {
  cwd?: string;
  languages: string[];
  filesFound: string[];
  packageName?: string;
  testRunner?: string;
}

export interface GrillQuestion {
  id: string;
  question: string;
  whyItMatters: string;
  options: string[];
}

export interface GrillResult {
  questions: GrillQuestion[];
  userPreferencesSummary: string[];
  projectMemorySummary: string[];
  projectSignals: ProjectSignals;
  agentInstruction: string;
  backend: string;
}

const LlmGrillResponseSchema = z.object({
  questions: z
    .array(
      z.object({
        id: z.string().min(1),
        question: z.string().min(4),
        whyItMatters: z.string().min(4),
        options: z.array(z.string().min(1)).min(2).max(5),
      }),
    )
    .min(1)
    .max(5),
});

/**
 * Inspects projectCwd read-only to detect language, runtime, and test runner signals.
 */
export function inspectProjectSignals(projectCwd?: string): ProjectSignals {
  const signals: ProjectSignals = {
    cwd: projectCwd,
    languages: [],
    filesFound: [],
  };
  if (!projectCwd || !fs.existsSync(projectCwd)) {
    return signals;
  }

  const markers: Array<{ file: string; lang?: string }> = [
    { file: 'package.json', lang: 'JavaScript/Node.js' },
    { file: 'tsconfig.json', lang: 'TypeScript' },
    { file: 'pyproject.toml', lang: 'Python' },
    { file: 'requirements.txt', lang: 'Python' },
    { file: 'Cargo.toml', lang: 'Rust' },
    { file: 'go.mod', lang: 'Go' },
    { file: 'Dockerfile', lang: 'Docker' },
    { file: '.git' },
  ];

  for (const marker of markers) {
    const full = path.join(projectCwd, marker.file);
    if (fs.existsSync(full)) {
      signals.filesFound.push(marker.file);
      if (marker.lang && !signals.languages.includes(marker.lang)) {
        signals.languages.push(marker.lang);
      }
    }
  }

  const pkgPath = path.join(projectCwd, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
        name?: string;
        scripts?: Record<string, string>;
        devDependencies?: Record<string, string>;
        dependencies?: Record<string, string>;
      };
      if (pkg.name) signals.packageName = pkg.name;
      const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };
      if (allDeps.vitest) signals.testRunner = 'vitest';
      else if (allDeps.jest) signals.testRunner = 'jest';
      else if (pkg.scripts?.test) signals.testRunner = pkg.scripts.test;
    } catch {
      // Ignore malformed package.json
    }
  }

  return signals;
}

function containsAny(haystack: string, keywords: string[]): boolean {
  const lower = haystack.toLowerCase();
  return keywords.some((kw) => lower.includes(kw.toLowerCase()));
}

function buildDeterministicGrillQuestions(
  rawRequest: string,
  userBullets: string[],
  memoryBullets: string[],
  signals: ProjectSignals,
  maxQuestions: number,
): GrillQuestion[] {
  const combinedKnown = [rawRequest, ...userBullets, ...memoryBullets, ...signals.languages].join('\n');
  const questions: GrillQuestion[] = [];

  const scopeExplicit = containsAny(rawRequest, [
    'mvp',
    'only',
    'endpoint',
    'file',
    'function',
    'cli',
    'mcp',
    'ui',
    'api',
    'library',
  ]);
  if (!scopeExplicit || rawRequest.trim().length < 80) {
    questions.push({
      id: 'scope_deliverable',
      question: 'What exact deliverable boundary should this task target first?',
      whyItMatters:
        'Clarifying whether you want a minimal focused change or a complete end-to-end feature prevents over-engineering.',
      options: [
        'Minimal working MVP / smallest clean change first (Recommended)',
        'Full production feature with CLI/UI, config, and docs',
        'Design spec / plan only before writing code',
      ],
    });
  }

  const stackAlreadyKnown =
    signals.languages.length > 0 ||
    containsAny(combinedKnown, [
      'typescript',
      'javascript',
      'node',
      'python',
      'golang',
      'go ',
      'rust',
      'java',
      'react',
      'vue',
      'next.js',
    ]);
  if (!stackAlreadyKnown) {
    questions.push({
      id: 'tech_stack',
      question: 'Which primary language and runtime should this implementation use?',
      whyItMatters:
        'No stack preference was found in your USER.md, MEMORY.md, or workspace markers.',
      options: [
        'TypeScript / Node.js (Recommended)',
        'Python (uv / pip)',
        'Go / Rust single binary',
      ],
    });
  }

  const verificationKnown = containsAny(
    [rawRequest, ...userBullets, ...memoryBullets, signals.testRunner ?? ''].join('\n'),
    ['test', 'vitest', 'jest', 'pytest', 'unit test', 'e2e', 'verify', 'verification', 'smoke'],
  );
  if (!verificationKnown) {
    questions.push({
      id: 'verification_depth',
      question: 'How strictly should changes be verified before marking complete?',
      whyItMatters:
        'Defines whether unit tests, integration checks, or a lightweight smoke run are expected.',
      options: [
        'Automated unit/integration tests + build check (Recommended)',
        'Quick CLI / smoke test only',
        'Manual review (explain verification steps without adding test files)',
      ],
    });
  }

  const edgeCaseExplicit = containsAny(rawRequest, [
    'fallback',
    'offline',
    'error',
    'retry',
    'timeout',
    'auth',
    'permission',
    'dry-run',
    'read-only',
  ]);
  if (!edgeCaseExplicit) {
    questions.push({
      id: 'failure_policy',
      question: 'When inputs are missing, malformed, or external calls fail, what should happen?',
      whyItMatters:
        'Avoids silent data loss or unexpected mutations when edge cases occur at runtime.',
      options: [
        'Fail loudly with actionable error messages and zero side effects (Recommended)',
        'Graceful fallback / skip bad records and log warnings',
        'Interactive prompt asking how to recover',
      ],
    });
  }

  if (questions.length < 2) {
    questions.push({
      id: 'constraints_style',
      question: 'Are there any strict constraints or existing files that must NOT be modified?',
      whyItMatters:
        'Protects backward compatibility, live configs, and unrelated code from unintended edits.',
      options: [
        'Keep changes strictly isolated to new/target modules (Recommended)',
        'Allow refactoring adjacent helpers if it reduces duplication',
        'Prioritize backward-compatibility over cleanup',
      ],
    });
  }

  return questions.slice(0, Math.max(1, maxQuestions));
}

/**
 * Generates high-leverage grilling questions BEFORE prompt enhancement,
 * automatically skipping preferences already recorded in USER.md or MEMORY.md.
 */
export async function generateGrillQuestions(params: {
  rawRequest: string;
  homeDir: string;
  projectCwd?: string;
  maxQuestions?: number;
  useLlm?: boolean;
  driver?: LlmDriver;
}): Promise<GrillResult> {
  const maxQuestions = params.maxQuestions ?? 4;
  const { userMd, memoryMd } = readMemoryFiles(params.homeDir);
  const userBullets = extractMemoryBullets(userMd);
  const memoryBullets = extractMemoryBullets(memoryMd);
  const signals = inspectProjectSignals(params.projectCwd);

  let questions: GrillQuestion[] | null = null;
  let backend = 'deterministic';

  if (params.useLlm && params.driver) {
    const systemPrompt = `You are a sharp technical interviewer running a pre-execution "Grilling Me" step BEFORE prompt enhancement.
Your job is to ask 2 to ${maxQuestions} crisp, high-leverage multiple-choice clarifying questions to eliminate ambiguity in the user's raw request.
RULES:
1. NEVER ask about preferences, languages, tools, or rules that are ALREADY stated in USER.md, MEMORY.md, Project Signals, or the raw request itself.
2. Focus on real architectural forks: deliverable boundaries, edge-case/error policies, compatibility, data safety, or verification criteria.
3. Provide 2-4 concrete options per question, putting the recommended default first prefixed with "(Recommended)".
Return JSON: { "questions": [ { "id": "snake_case", "question": "...", "whyItMatters": "...", "options": ["..."] } ] }`;

    const userPrompt = `RAW USER REQUEST:
${params.rawRequest}

KNOWN USER PREFERENCES (USER.md):
${userBullets.length ? userBullets.map((b) => `- ${b}`).join('\n') : '(none yet)'}

KNOWN PROJECT MEMORY (MEMORY.md):
${memoryBullets.length ? memoryBullets.map((b) => `- ${b}`).join('\n') : '(none yet)'}

WORKSPACE SIGNALS:
${JSON.stringify(signals)}`;

    try {
      const res = await params.driver.completeJson(systemPrompt, userPrompt, LlmGrillResponseSchema);
      questions = res.data.questions.slice(0, maxQuestions);
      backend = res.backend;
    } catch {
      // Fall back cleanly to deterministic context-aware griller
    }
  }

  if (!questions) {
    questions = buildDeterministicGrillQuestions(
      params.rawRequest,
      userBullets,
      memoryBullets,
      signals,
      maxQuestions,
    );
  }

  return {
    questions,
    userPreferencesSummary: userBullets,
    projectMemorySummary: memoryBullets,
    projectSignals: signals,
    agentInstruction:
      'Present these grilling questions to the user FIRST. Do NOT start coding or editing files yet. Once the user answers, call `enhance_prompt` with the rawRequest and their answers.',
    backend,
  };
}
