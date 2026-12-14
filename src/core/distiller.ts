import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  DiscoveredSession,
  INTERNAL_MARKER,
  NormalizedTurn,
  SessionAdapter,
} from '../adapters/types.js';
import { LlmDriver } from '../llm/driver.js';
import { GrillDistillConfig, ensureHomeLayout, loadConfig } from '../store/home.js';
import { MemoryUpdateResult, applyMemoryUpdates, readMemoryFiles } from '../store/memory.js';
import { stagePendingSkill } from '../store/skills.js';
import { DistillState, loadState, saveState, sessionLedgerKey } from '../store/state.js';

export const DistillationResultSchema = z.object({
  summary: z.string().min(5),
  userUpdates: z
    .object({
      addOrUpdate: z.array(z.string()).default([]),
      removeOutdated: z.array(z.string()).default([]),
    })
    .default({ addOrUpdate: [], removeOutdated: [] }),
  memoryUpdates: z
    .object({
      addOrUpdate: z.array(z.string()).default([]),
      removeOutdated: z.array(z.string()).default([]),
    })
    .default({ addOrUpdate: [], removeOutdated: [] }),
  candidateSkill: z
    .object({
      slug: z.string().min(2),
      name: z.string().min(2),
      description: z.string().min(5),
      whenToUse: z.array(z.string()).min(1),
      steps: z.array(z.string()).min(1),
      pitfalls: z.array(z.string()).default([]),
    })
    .nullable()
    .default(null),
});

export type DistillationResult = z.infer<typeof DistillationResultSchema>;

export interface EligibilityDecision {
  eligible: boolean;
  reason: string;
  idleHoursElapsed: number;
}

export interface SessionDistillOutcome {
  agent: string;
  sessionId: string;
  status: 'distilled' | 'skipped' | 'error';
  reason?: string;
  backend?: string;
  reportPath?: string;
  userResult?: MemoryUpdateResult;
  memoryResult?: MemoryUpdateResult;
  stagedSkillSlug?: string;
}

export interface SweepSummary {
  scannedSessions: number;
  eligibleSessions: number;
  distilledCount: number;
  skippedCount: number;
  errorCount: number;
  outcomes: SessionDistillOutcome[];
}

/**
 * Checks whether a session is eligible for distillation under 10h idle, loop-prevention, and ledger rules.
 */
export function isSessionEligible(
  session: DiscoveredSession,
  turns: NormalizedTurn[],
  state: DistillState,
  idleHours: number,
  nowMs: number,
  force = false,
): EligibilityDecision {
  const idleMs = Math.max(0, nowMs - session.lastActivityMs);
  const idleHoursElapsed = idleMs / 3_600_000;

  if (turns.some((t) => t.text.includes(INTERNAL_MARKER))) {
    return {
      eligible: false,
      reason: 'Internal grill-distill curator session (loop prevention)',
      idleHoursElapsed,
    };
  }

  if (turns.length < 2) {
    return {
      eligible: false,
      reason: `Too few turns (${turns.length} < 2)`,
      idleHoursElapsed,
    };
  }

  const totalChars = turns.reduce((acc, t) => acc + t.text.trim().length, 0);
  if (totalChars < 80) {
    return {
      eligible: false,
      reason: `Transcript too short (${totalChars} < 80 chars)`,
      idleHoursElapsed,
    };
  }

  const key = sessionLedgerKey(session.agent, session.sessionId);
  const prev = state.sessions[key];
  if (prev && session.lastActivityMs <= prev.lastActivityMs) {
    return {
      eligible: false,
      reason: 'Already distilled with no new activity',
      idleHoursElapsed,
    };
  }

  if (!force && idleHoursElapsed < idleHours) {
    return {
      eligible: false,
      reason: `Idle ${idleHoursElapsed.toFixed(1)}h < required ${idleHours}h`,
      idleHoursElapsed,
    };
  }

  return {
    eligible: true,
    reason: prev ? 'New activity after previous distillation and idle threshold met' : 'Idle threshold met',
    idleHoursElapsed,
  };
}

/**
 * Smartly truncates a conversation transcript to <= 22,000 chars while preserving start, middle milestones, and end.
 */
export function formatTranscriptForDistillation(turns: NormalizedTurn[], maxChars = 22000): string {
  const formatted = turns.map(
    (t, idx) => `[Turn ${idx + 1} | ${t.role.toUpperCase()}]\n${t.text.trim()}`,
  );
  const joined = formatted.join('\n\n---\n\n');
  if (joined.length <= maxChars) return joined;

  const headBudget = Math.min(4000, Math.floor(maxChars * 0.2));
  const tailBudget = Math.min(16000, Math.floor(maxChars * 0.72));
  const head = joined.slice(0, headBudget);
  const tail = joined.slice(-tailBudget);

  // Sample short middle milestones
  const midTurns = formatted.slice(1, Math.max(1, formatted.length - 2));
  const step = Math.max(1, Math.floor(midTurns.length / 4));
  const milestones: string[] = [];
  for (let i = 0; i < midTurns.length && milestones.join('\n').length < 1500; i += step) {
    milestones.push(midTurns[i].slice(0, 260).replace(/\s+/g, ' '));
  }

  return `${head}\n\n... [MIDDLE MILESTONES SAMPLED] ...\n${milestones.join('\n')}\n\n... [RECENT TAIL] ...\n\n${tail}`;
}

function heuristicDistill(session: DiscoveredSession, turns: NormalizedTurn[]): DistillationResult {
  const userTurns = turns.filter((t) => t.role === 'user');
  const firstUser = userTurns[0]?.text.replace(/\s+/g, ' ').trim().slice(0, 140) || 'Coding session';
  const preferenceHits: string[] = [];
  const memoryHits: string[] = [];

  for (const t of userTurns) {
    const clean = t.text.replace(/\s+/g, ' ').trim();
    if (/(prefer|always|never|use |don't|do not|优先|不要|必须|记住)/i.test(clean)) {
      preferenceHits.push(clean.slice(0, 160));
    }
  }

  if (session.cwd) {
    memoryHits.push(`Worked in ${session.cwd} (${session.agent}): ${firstUser}`);
  } else {
    memoryHits.push(`Completed ${session.agent} session: ${firstUser}`);
  }

  return {
    summary: `Offline heuristic summary for ${session.agent} session (${turns.length} turns): ${firstUser}`,
    userUpdates: { addOrUpdate: preferenceHits.slice(0, 3), removeOutdated: [] },
    memoryUpdates: { addOrUpdate: memoryHits.slice(0, 3), removeOutdated: [] },
    candidateSkill: null,
  };
}

function writeSessionReport(
  homeDir: string,
  session: DiscoveredSession,
  distilled: DistillationResult,
  backend: string,
  userResult?: MemoryUpdateResult,
  memoryResult?: MemoryUpdateResult,
  stagedSkillSlug?: string,
): string {
  const datePrefix = new Date().toISOString().slice(0, 10);
  const shortId = session.sessionId.replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 24);
  const reportFile = `${datePrefix}-${session.agent}-${shortId}.md`;
  const reportPath = path.join(homeDir, 'reports', reportFile);

  const lines = [
    `# Distillation Report: ${session.agent} / ${session.sessionId}`,
    '',
    `- **Distilled At**: ${new Date().toISOString()}`,
    `- **Backend**: ${backend}`,
    `- **Workspace**: ${session.cwd ?? 'N/A'}`,
    `- **Last Activity**: ${new Date(session.lastActivityMs).toISOString()}`,
    '',
    '## Summary',
    '',
    distilled.summary,
    '',
    '## USER.md Updates',
    '',
    ...(userResult && userResult.added.length > 0
      ? userResult.added.map((a) => `- Added: ${a}`)
      : ['- (no new user preferences)']),
    '',
    '## MEMORY.md Updates',
    '',
    ...(memoryResult && memoryResult.added.length > 0
      ? memoryResult.added.map((a) => `- Added: ${a}`)
      : ['- (no new project memories)']),
    '',
    '## Candidate Skill',
    '',
    stagedSkillSlug
      ? `- Staged pending approval: \`${stagedSkillSlug}\` (run \`grill-distill skills approve ${stagedSkillSlug}\`)`
      : '- None extracted from this session.',
    '',
  ];

  fs.writeFileSync(reportPath, lines.join('\n'), 'utf8');
  return reportPath;
}

/**
 * Distills a single discovered session into USER.md, MEMORY.md, optional pending SKILL.md, and report.
 */
export async function distillSession(
  session: DiscoveredSession,
  adapter: SessionAdapter,
  homeDir: string,
  driver: LlmDriver,
  options: {
    force?: boolean;
    dryRun?: boolean;
    nowMs?: number;
    allowHeuristicFallback?: boolean;
    config?: GrillDistillConfig;
  } = {},
): Promise<SessionDistillOutcome> {
  ensureHomeLayout(homeDir);
  const config = options.config ?? loadConfig(homeDir);
  const nowMs = options.nowMs ?? Date.now();
  const state = loadState(homeDir);

  let turns: NormalizedTurn[];
  try {
    turns = await adapter.loadTranscript(session);
  } catch (err) {
    return {
      agent: session.agent,
      sessionId: session.sessionId,
      status: 'error',
      reason: `Failed to load transcript: ${(err as Error).message}`,
    };
  }

  const check = isSessionEligible(session, turns, state, config.idleHours, nowMs, options.force);
  if (!check.eligible) {
    return {
      agent: session.agent,
      sessionId: session.sessionId,
      status: 'skipped',
      reason: check.reason,
    };
  }

  const { userMd, memoryMd } = readMemoryFiles(homeDir);
  const transcriptText = formatTranscriptForDistillation(turns);

  const systemPrompt = `You are a Hermes-inspired post-session curator running during the user's idle/sleep window.
Analyze this completed ${session.agent} coding session and distill ONLY durable, high-value knowledge:
1. summary: 2-4 sentence summary of what was accomplished and key decisions.
2. userUpdates: durable user preferences/communication rules/tooling habits for USER.md (avoid one-off task details). Include removeOutdated only if a previous USER.md bullet is clearly contradicted.
3. memoryUpdates: durable project architecture facts, commands, environment quirks, or hard-won debugging lessons for MEMORY.md. Include removeOutdated only if superseded.
4. candidateSkill: ONLY if the session uncovered a reusable multi-step workflow or non-trivial troubleshooting procedure worth saving as an agentskills.io SKILL.md; otherwise null.

Return strict JSON matching:
{
  "summary": "...",
  "userUpdates": { "addOrUpdate": ["..."], "removeOutdated": [] },
  "memoryUpdates": { "addOrUpdate": ["..."], "removeOutdated": [] },
  "candidateSkill": null | {
    "slug": "kebab-case-name",
    "name": "Human Title",
    "description": "One-sentence trigger description",
    "whenToUse": ["..."],
    "steps": ["..."],
    "pitfalls": ["..."]
  }
}`;

  const userPrompt = `SESSION METADATA:
Agent: ${session.agent}
Session ID: ${session.sessionId}
Workspace: ${session.cwd ?? 'unknown'}
Last Activity: ${new Date(session.lastActivityMs).toISOString()}

CURRENT USER.md:
${userMd}

CURRENT MEMORY.md:
${memoryMd}

SESSION TRANSCRIPT:
${transcriptText}`;

  let distilled: DistillationResult;
  let backend: string;

  try {
    const res = await driver.completeJson(systemPrompt, userPrompt, DistillationResultSchema);
    distilled = res.data;
    backend = res.backend;
  } catch (err) {
    if (!options.allowHeuristicFallback) {
      return {
        agent: session.agent,
        sessionId: session.sessionId,
        status: 'error',
        reason: (err as Error).message,
      };
    }
    distilled = heuristicDistill(session, turns);
    backend = 'offline-heuristic';
  }

  if (options.dryRun) {
    return {
      agent: session.agent,
      sessionId: session.sessionId,
      status: 'distilled',
      reason: `Dry run (${backend}) — would add ${distilled.userUpdates.addOrUpdate.length} user notes, ${distilled.memoryUpdates.addOrUpdate.length} memories, skill=${distilled.candidateSkill?.slug ?? 'none'}`,
      backend,
    };
  }

  const userResult = applyMemoryUpdates(
    homeDir,
    'USER.md',
    distilled.userUpdates,
    config.budgets.userMaxChars,
  );
  const memoryResult = applyMemoryUpdates(
    homeDir,
    'MEMORY.md',
    distilled.memoryUpdates,
    config.budgets.memoryMaxChars,
  );

  let stagedSkillSlug: string | undefined;
  if (distilled.candidateSkill) {
    const staged = stagePendingSkill(homeDir, {
      ...distilled.candidateSkill,
      provenance: {
        agent: session.agent,
        sessionId: session.sessionId,
        summary: distilled.summary,
      },
    });
    stagedSkillSlug = staged.slug;
  }

  const reportPath = writeSessionReport(
    homeDir,
    session,
    distilled,
    backend,
    userResult,
    memoryResult,
    stagedSkillSlug,
  );

  // Reload state just in case concurrent writes happened, then update ledger
  const latestState = loadState(homeDir);
  latestState.sessions[sessionLedgerKey(session.agent, session.sessionId)] = {
    agent: session.agent,
    sessionId: session.sessionId,
    lastActivityMs: session.lastActivityMs,
    distilledAtMs: nowMs,
    turnCount: turns.length,
    reportPath,
    candidateSkillSlug: stagedSkillSlug,
  };
  saveState(homeDir, latestState);

  return {
    agent: session.agent,
    sessionId: session.sessionId,
    status: 'distilled',
    backend,
    reportPath,
    userResult,
    memoryResult,
    stagedSkillSlug,
  };
}

/**
 * Scans all provided adapters and distills up to `limit` eligible sessions.
 */
export async function runDistillationSweep(params: {
  homeDir: string;
  adapters: SessionAdapter[];
  driver: LlmDriver;
  force?: boolean;
  dryRun?: boolean;
  limit?: number;
  agentFilter?: string;
  nowMs?: number;
  allowHeuristicFallback?: boolean;
  config?: GrillDistillConfig;
}): Promise<SweepSummary> {
  const config = params.config ?? loadConfig(params.homeDir);
  const nowMs = params.nowMs ?? Date.now();
  const limit = params.limit ?? 10;
  const state = loadState(params.homeDir);

  const adapters = params.agentFilter
    ? params.adapters.filter((a) => a.id === params.agentFilter)
    : params.adapters;

  const discovered: Array<{ session: DiscoveredSession; adapter: SessionAdapter }> = [];
  for (const adapter of adapters) {
    if (!adapter.isInstalled()) continue;
    const sessions = await adapter.discoverSessions();
    for (const session of sessions) {
      discovered.push({ session, adapter });
    }
  }

  discovered.sort((a, b) => b.session.lastActivityMs - a.session.lastActivityMs);

  let eligibleSessions = 0;
  let distilledCount = 0;
  let skippedCount = 0;
  let errorCount = 0;
  const outcomes: SessionDistillOutcome[] = [];

  for (const { session, adapter } of discovered) {
    if (distilledCount >= limit) break;

    const turns = await adapter.loadTranscript(session);
    const check = isSessionEligible(session, turns, state, config.idleHours, nowMs, params.force);
    if (!check.eligible) {
      skippedCount += 1;
      outcomes.push({
        agent: session.agent,
        sessionId: session.sessionId,
        status: 'skipped',
        reason: check.reason,
      });
      continue;
    }

    eligibleSessions += 1;
    const outcome = await distillSession(session, adapter, params.homeDir, params.driver, {
      force: params.force,
      dryRun: params.dryRun,
      nowMs,
      allowHeuristicFallback: params.allowHeuristicFallback,
      config,
    });
    outcomes.push(outcome);
    if (outcome.status === 'distilled') distilledCount += 1;
    else if (outcome.status === 'error') errorCount += 1;
    else skippedCount += 1;
  }

  return {
    scannedSessions: discovered.length,
    eligibleSessions,
    distilledCount,
    skippedCount,
    errorCount,
    outcomes,
  };
}

/**
 * Marks all currently discovered sessions not yet in state.json as baselined,
 * preserving already-distilled entries so only future activity triggers distillation.
 */
export async function markExistingSessionsBaseline(params: {
  homeDir: string;
  adapters: SessionAdapter[];
  agentFilter?: string;
  nowMs?: number;
}): Promise<{ newlyBaselined: number; alreadyTracked: number }> {
  ensureHomeLayout(params.homeDir);
  const nowMs = params.nowMs ?? Date.now();
  const state = loadState(params.homeDir);
  const adapters = params.agentFilter
    ? params.adapters.filter((a) => a.id === params.agentFilter)
    : params.adapters;

  let newlyBaselined = 0;
  let alreadyTracked = 0;

  for (const adapter of adapters) {
    if (!adapter.isInstalled()) continue;
    const sessions = await adapter.discoverSessions();
    for (const s of sessions) {
      const key = sessionLedgerKey(s.agent, s.sessionId);
      if (state.sessions[key]) {
        alreadyTracked += 1;
        continue;
      }
      state.sessions[key] = {
        agent: s.agent,
        sessionId: s.sessionId,
        lastActivityMs: s.lastActivityMs,
        distilledAtMs: nowMs,
        turnCount: s.approxMessageCount ?? 0,
        reportPath: 'baseline-skipped',
      };
      newlyBaselined += 1;
    }
  }

  saveState(params.homeDir, state);
  return { newlyBaselined, alreadyTracked };
}
