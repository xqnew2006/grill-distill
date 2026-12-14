import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { enhancePrompt } from '../src/core/enhancer.js';
import { generateGrillQuestions } from '../src/core/griller.js';
import { ensureHomeLayout } from '../src/store/home.js';
import { applyMemoryUpdates } from '../src/store/memory.js';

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

describe('Grilling & Prompt Enhancement', () => {
  it('generateGrillQuestions skips tech stack & test questions already answered in USER.md', async () => {
    const homeDir = makeTempDir('gd-grill-');
    ensureHomeLayout(homeDir);
    applyMemoryUpdates(
      homeDir,
      'USER.md',
      {
        addOrUpdate: [
          'Always use TypeScript and Node.js',
          'Always verify with Vitest unit tests',
        ],
      },
      4000,
    );

    const result = await generateGrillQuestions({
      rawRequest: 'Build a webhook relay tool',
      homeDir,
      useLlm: false,
    });

    const ids = result.questions.map((q) => q.id);
    expect(ids).not.toContain('tech_stack');
    expect(ids).not.toContain('verification_depth');
    expect(result.questions.length).toBeGreaterThanOrEqual(2);
    expect(result.agentInstruction).toContain('Do NOT start coding');
  });

  it('enhancePrompt synthesizes all 6 structured sections incorporating Grill answers, USER.md, and MEMORY.md', async () => {
    const homeDir = makeTempDir('gd-enh-');
    ensureHomeLayout(homeDir);
    applyMemoryUpdates(homeDir, 'USER.md', { addOrUpdate: ['Prefer strict Zod validation'] }, 4000);
    applyMemoryUpdates(
      homeDir,
      'MEMORY.md',
      { addOrUpdate: ['Never mutate ~/.codex configs during tests'] },
      8000,
    );

    const enhanced = await enhancePrompt({
      rawRequest: 'Create a local webhook forwarder',
      grillAnswers: {
        scope_deliverable: 'Minimal working MVP CLI first',
        failure_policy: 'Retry 3 times with exponential backoff',
      },
      homeDir,
      useLlm: false,
    });

    expect(enhanced.enhancedPrompt).toContain('[Role & Workspace Context]');
    expect(enhanced.enhancedPrompt).toContain('[Core Objective]');
    expect(enhanced.enhancedPrompt).toContain('[Resolved Grill Decisions & User Preferences]');
    expect(enhanced.enhancedPrompt).toContain('[Execution Steps]');
    expect(enhanced.enhancedPrompt).toContain('[Constraints & Anti-Hallucination Guardrails]');
    expect(enhanced.enhancedPrompt).toContain('[Verification & Acceptance Criteria]');
    expect(enhanced.enhancedPrompt).toContain('Minimal working MVP CLI first');
    expect(enhanced.enhancedPrompt).toContain('Prefer strict Zod validation');
    expect(enhanced.enhancedPrompt).toContain('Never mutate ~/.codex configs during tests');
  });
});
