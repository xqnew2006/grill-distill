#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { adaptersToSyncTargets, createAdapters } from './adapters/index.js';
import {
  isSessionEligible,
  markExistingSessionsBaseline,
  runDistillationSweep,
} from './core/distiller.js';
import { enhancePrompt } from './core/enhancer.js';
import { generateGrillQuestions } from './core/griller.js';
import {
  getDaemonStatus,
  renderSystemdUnits,
  runDaemonLoop,
  startDaemon,
  stopDaemon,
} from './daemon/watcher.js';
import { installIntoAgents, resolveBundledSkillDir } from './installer/agents.js';
import { DualModeLlmDriver } from './llm/driver.js';
import { startMcpServer } from './mcp/server.js';
import { ensureHomeLayout, loadConfig, resolveHomeDir } from './store/home.js';
import { applyMemoryUpdates, readMemoryFiles } from './store/memory.js';
import {
  approveSkill,
  listSkills,
  rejectSkill,
  sanitizeSlug,
  syncApprovedSkills,
} from './store/skills.js';
import { loadState } from './store/state.js';

function getCliEntryPath(): string {
  return path.resolve(fileURLToPath(import.meta.url));
}

function formatIdleDuration(ms: number): string {
  const hours = ms / 3_600_000;
  if (hours >= 24) return `${(hours / 24).toFixed(1)}d`;
  if (hours >= 1) return `${hours.toFixed(1)}h`;
  return `${Math.max(0, Math.round(ms / 60_000))}m`;
}

async function runPromptCommand(
  rawWords: string[],
  homeDir: string,
  opts: { cwd?: string; nonInteractive?: boolean; answers?: string; llm?: boolean },
): Promise<void> {
  const config = loadConfig(homeDir);
  const driver = new DualModeLlmDriver(config);
  const projectCwd = opts.cwd ? path.resolve(opts.cwd) : process.cwd();

  let rawRequest = rawWords.join(' ').trim();
  if (!rawRequest && !opts.nonInteractive) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      rawRequest = (await rl.question('Describe your goal (raw prompt): ')).trim();
    } finally {
      rl.close();
    }
  }
  if (!rawRequest) {
    console.error('Error: Please provide a prompt request.');
    process.exitCode = 1;
    return;
  }

  const grill = await generateGrillQuestions({
    rawRequest,
    homeDir,
    projectCwd,
    useLlm: Boolean(opts.llm),
    driver,
  });

  const collectedAnswers: Record<string, string> = {};

  if (opts.answers) {
    try {
      Object.assign(collectedAnswers, JSON.parse(opts.answers) as Record<string, string>);
    } catch {
      collectedAnswers.notes = opts.answers;
    }
  } else if (opts.nonInteractive) {
    for (const q of grill.questions) {
      collectedAnswers[q.id] = q.options[0] ?? 'Recommended default';
    }
  } else {
    console.log('\n=== Step 1: Grilling Me (Clarifying Ambiguities) ===\n');
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      for (let i = 0; i < grill.questions.length; i++) {
        const q = grill.questions[i];
        console.log(`${i + 1}. ${q.question}`);
        console.log(`   Why: ${q.whyItMatters}`);
        q.options.forEach((opt, idx) => console.log(`   [${idx + 1}] ${opt}`));
        const ans = (await rl.question('   Choose number or type custom answer (Enter = 1): ')).trim();
        const num = Number(ans);
        if (!ans) {
          collectedAnswers[q.id] = q.options[0];
        } else if (Number.isInteger(num) && num >= 1 && num <= q.options.length) {
          collectedAnswers[q.id] = q.options[num - 1];
        } else {
          collectedAnswers[q.id] = ans;
        }
        console.log('');
      }
    } finally {
      rl.close();
    }
  }

  const enhanced = await enhancePrompt({
    rawRequest,
    grillAnswers: collectedAnswers,
    homeDir,
    projectCwd,
    useLlm: Boolean(opts.llm),
    driver,
  });

  console.log('\n=== Step 2: Enhanced Prompt ===\n');
  console.log(enhanced.enhancedPrompt);
}

const program = new Command();

program
  .name('grill-distill')
  .description('Grill before you prompt. Distill while you sleep.')
  .version('0.1.0')
  .option('--home <dir>', 'Override grill-distill data directory (default ~/.grill-distill)');

program
  .command('prompt')
  .description('Interactive Grill -> Enhance prompt workflow in your terminal')
  .argument('[request...]', 'Initial request text')
  .option('-c, --cwd <dir>', 'Workspace directory to inspect for stack signals')
  .option('--non-interactive', 'Auto-select recommended defaults without prompting')
  .option('--answers <json>', 'JSON object or string of pre-filled grill answers')
  .option('--llm', 'Attempt LLM-assisted grilling and enhancement')
  .action(async (words: string[], opts) => {
    const homeDir = resolveHomeDir(program.opts().home);
    await runPromptCommand(words, homeDir, opts);
  });

program
  .command('mcp')
  .description('Start stdio MCP server exposing grill_request, enhance_prompt, remember_preference, distill_status')
  .action(async () => {
    const homeDir = resolveHomeDir(program.opts().home);
    await startMcpServer(homeDir);
  });

program
  .command('scan')
  .description('Read-only scan of sessions across Antigravity, Codex, Hermes, WorkBuddy, and Claude Code')
  .option('--agent <id>', 'Filter to a specific agent')
  .option('--json', 'Output JSON')
  .action(async (opts: { agent?: string; json?: boolean }) => {
    const homeDir = resolveHomeDir(program.opts().home);
    const config = loadConfig(homeDir);
    const state = loadState(homeDir);
    const nowMs = Date.now();
    const adapters = createAdapters(config).filter((a) => !opts.agent || a.id === opts.agent);

    const rows: Array<{
      agent: string;
      sessionId: string;
      idle: string;
      ready10h: boolean;
      status: string;
      title: string;
    }> = [];

    for (const adapter of adapters) {
      if (!adapter.isInstalled()) continue;
      const sessions = await adapter.discoverSessions();
      for (const s of sessions) {
        const turns = await adapter.loadTranscript(s);
        const decision = isSessionEligible(s, turns, state, config.idleHours, nowMs, false);
        const idleMs = Math.max(0, nowMs - s.lastActivityMs);
        rows.push({
          agent: s.agent,
          sessionId: s.sessionId,
          idle: formatIdleDuration(idleMs),
          ready10h: decision.eligible,
          status: decision.reason,
          title: (s.title ?? '').replace(/\s+/g, ' ').slice(0, 48),
        });
      }
    }

    if (opts.json) {
      console.log(JSON.stringify({ homeDir, idleHours: config.idleHours, sessions: rows }, null, 2));
      return;
    }

    console.log(`grill-distill home: ${homeDir} (idle threshold: ${config.idleHours}h)`);
    console.log(`Found ${rows.length} session(s) across installed agents:\n`);
    for (const r of rows.slice(0, 30)) {
      const badge = r.ready10h ? '[READY]' : '[WAIT ]';
      console.log(
        `${badge} ${r.agent.padEnd(11)} ${r.idle.padStart(6)}  ${r.sessionId.slice(0, 24).padEnd(24)}  ${r.status} ${r.title ? `| ${r.title}` : ''}`,
      );
    }
    if (rows.length > 30) {
      console.log(`\n...and ${rows.length - 30} more (pass --json to inspect all).`);
    }
  });

program
  .command('distill')
  .description('Distill idle (10h+) sessions into USER.md, MEMORY.md, and pending SKILL.md candidates')
  .option('--now', 'Bypass the 10-hour idle wait and distill immediately')
  .option('--baseline', 'Mark all currently idle historical sessions as seen so only future activity is distilled')
  .option('--limit <n>', 'Max sessions to distill in this sweep', '10')
  .option('--agent <id>', 'Filter to a specific agent')
  .option('--dry-run', 'Preview what would be distilled without writing memory or state')
  .option('--allow-offline', 'Allow deterministic heuristic fallback if no LLM backend is available')
  .action(async (opts) => {
    const homeDir = resolveHomeDir(program.opts().home);
    const config = loadConfig(homeDir);
    const adapters = createAdapters(config);

    if (opts.baseline) {
      const res = await markExistingSessionsBaseline({
        homeDir,
        adapters,
        agentFilter: opts.agent,
      });
      console.log(
        `Baseline complete: marked ${res.newlyBaselined} historical session(s) as seen (${res.alreadyTracked} already tracked).`,
      );
      return;
    }

    const driver = new DualModeLlmDriver(config);

    const summary = await runDistillationSweep({
      homeDir,
      adapters,
      driver,
      force: Boolean(opts.now),
      dryRun: Boolean(opts.dryRun),
      limit: Number(opts.limit) || 10,
      agentFilter: opts.agent,
      allowHeuristicFallback: Boolean(opts.allowOffline),
      config,
    });

    console.log(
      `Distill sweep complete: scanned=${summary.scannedSessions}, eligible=${summary.eligibleSessions}, distilled=${summary.distilledCount}, skipped=${summary.skippedCount}, errors=${summary.errorCount}`,
    );
    for (const o of summary.outcomes) {
      if (o.status !== 'skipped') {
        console.log(
          `- [${o.status.toUpperCase()}] ${o.agent}/${o.sessionId}${o.backend ? ` (${o.backend})` : ''}: ${o.reason ?? o.reportPath ?? ''}`,
        );
      }
    }
  });

const skillsCmd = program.command('skills').description('Inspect, approve, reject, and sync distilled skills');

skillsCmd
  .command('list')
  .description('List pending and approved skills')
  .action(() => {
    const homeDir = resolveHomeDir(program.opts().home);
    const { pending, approved } = listSkills(homeDir);
    console.log(`Pending skills (${pending.length}):`);
    for (const s of pending) {
      console.log(`  - ${s.slug}: ${s.meta?.description ?? ''}`);
    }
    console.log(`\nApproved skills (${approved.length}):`);
    for (const s of approved) {
      console.log(`  - ${s.slug}: ${s.meta?.description ?? ''}`);
    }
  });

skillsCmd
  .command('show <slug>')
  .description('Print the SKILL.md contents of a pending or approved skill')
  .action((rawSlug: string) => {
    const homeDir = resolveHomeDir(program.opts().home);
    const slug = sanitizeSlug(rawSlug);
    const { pending, approved } = listSkills(homeDir);
    const found = [...pending, ...approved].find((s) => s.slug === slug);
    if (!found) {
      console.error(`Skill "${slug}" not found.`);
      process.exitCode = 1;
      return;
    }
    console.log(fs.readFileSync(found.skillMdPath, 'utf8'));
  });

skillsCmd
  .command('approve <slug>')
  .description('Approve a pending skill and sync it to all detected agents')
  .action((rawSlug: string) => {
    const homeDir = resolveHomeDir(program.opts().home);
    const config = loadConfig(homeDir);
    const targets = adaptersToSyncTargets(createAdapters(config));
    const res = approveSkill(homeDir, rawSlug, targets);
    console.log(`Approved "${res.slug}" -> ${res.approvedDir}`);
    for (const item of res.syncResult.synced) {
      console.log(`  Synced to ${item.agentId}: ${item.destPath}`);
    }
  });

skillsCmd
  .command('reject <slug>')
  .description('Reject and delete a pending skill')
  .action((rawSlug: string) => {
    const homeDir = resolveHomeDir(program.opts().home);
    const res = rejectSkill(homeDir, rawSlug);
    console.log(res.removed ? `Rejected and removed "${res.slug}".` : `Pending skill "${res.slug}" not found.`);
  });

skillsCmd
  .command('sync')
  .description('Sync all approved skills (and bundled grill-distill skill) to installed agents')
  .option('--dry-run', 'Preview targets without writing files')
  .action((opts: { dryRun?: boolean }) => {
    const homeDir = resolveHomeDir(program.opts().home);
    const config = loadConfig(homeDir);
    const targets = adaptersToSyncTargets(createAdapters(config));
    const bundled = resolveBundledSkillDir();
    const res = syncApprovedSkills(homeDir, targets, {
      dryRun: Boolean(opts.dryRun),
      extraSkillDirs: fs.existsSync(path.join(bundled, 'SKILL.md'))
        ? [{ slug: 'grill-distill', sourceDir: bundled }]
        : [],
    });
    console.log(
      `${opts.dryRun ? '[DRY-RUN] ' : ''}Synced ${res.synced.length} skill file(s) across ${targets.length} agent(s).`,
    );
    for (const s of res.synced) {
      console.log(`  - ${s.agentId}/${s.slug} -> ${s.destPath}`);
    }
  });

const memoryCmd = program.command('memory').description('View or append to USER.md and MEMORY.md');

memoryCmd
  .command('show')
  .description('Print USER.md and MEMORY.md')
  .action(() => {
    const homeDir = resolveHomeDir(program.opts().home);
    const { userMd, memoryMd } = readMemoryFiles(homeDir);
    console.log('=== USER.md ===\n' + userMd);
    console.log('=== MEMORY.md ===\n' + memoryMd);
  });

memoryCmd
  .command('remember <target> <note...>')
  .description('Add a preference or lesson to user (USER.md) or memory (MEMORY.md)')
  .action((target: string, noteWords: string[]) => {
    const homeDir = resolveHomeDir(program.opts().home);
    const config = loadConfig(homeDir);
    if (target !== 'user' && target !== 'memory') {
      console.error('Target must be "user" or "memory".');
      process.exitCode = 1;
      return;
    }
    const file = target === 'user' ? 'USER.md' : 'MEMORY.md';
    const maxChars = target === 'user' ? config.budgets.userMaxChars : config.budgets.memoryMaxChars;
    const res = applyMemoryUpdates(homeDir, file, { addOrUpdate: [noteWords.join(' ')] }, maxChars);
    console.log(`Updated ${res.target}: added=${res.added.length}, finalChars=${res.finalChars}/${maxChars}`);
  });

const daemonCmd = program.command('daemon').description('Manage the 10h post-session distillation daemon');

daemonCmd
  .command('start')
  .description('Start the background distillation daemon')
  .action(() => {
    const homeDir = resolveHomeDir(program.opts().home);
    const status = startDaemon(homeDir, getCliEntryPath());
    console.log(`Daemon running=${status.running} pid=${status.pid ?? 'N/A'} log=${status.logFile}`);
  });

daemonCmd
  .command('stop')
  .description('Stop the background distillation daemon')
  .action(() => {
    const homeDir = resolveHomeDir(program.opts().home);
    const res = stopDaemon(homeDir);
    console.log(res.stopped ? `Stopped daemon (pid ${res.pid}).` : 'Daemon is not running.');
  });

daemonCmd
  .command('status')
  .description('Show daemon status')
  .action(() => {
    const homeDir = resolveHomeDir(program.opts().home);
    const status = getDaemonStatus(homeDir);
    console.log(JSON.stringify(status, null, 2));
  });

daemonCmd
  .command('loop')
  .description('Run the daemon polling loop in the foreground')
  .option('--once', 'Run one sweep and exit')
  .action(async (opts: { once?: boolean }) => {
    const homeDir = resolveHomeDir(program.opts().home);
    await runDaemonLoop(homeDir, { once: Boolean(opts.once) });
  });

daemonCmd
  .command('systemd')
  .description('Print Linux systemd --user service and timer unit files')
  .action(() => {
    const homeDir = resolveHomeDir(program.opts().home);
    const units = renderSystemdUnits(homeDir, getCliEntryPath());
    console.log('# ~/.config/systemd/user/grill-distill.service\n' + units.serviceUnit);
    console.log('# ~/.config/systemd/user/grill-distill.timer\n' + units.timerUnit);
  });

program
  .command('install')
  .description('Install bundled grill-distill skill and register MCP server across detected agents')
  .option('--dry-run', 'Preview detected agents, skill targets, and MCP changes without writing to ~')
  .action((opts: { dryRun?: boolean }) => {
    const homeDir = resolveHomeDir(program.opts().home);
    ensureHomeLayout(homeDir);
    const report = installIntoAgents(homeDir, {
      dryRun: Boolean(opts.dryRun),
      cliEntryPath: getCliEntryPath(),
    });

    console.log(`${report.dryRun ? '[DRY-RUN] ' : ''}Detected agents: ${report.detectedAgents.join(', ') || 'none'}`);
    console.log(`Skill sync entries: ${report.skillSync.synced.length}`);
    for (const s of report.skillSync.synced) {
      console.log(`  - ${s.agentId}/${s.slug} -> ${s.destPath}`);
    }
    console.log('\nMCP configuration:');
    for (const plan of report.mcpPlans) {
      console.log(`  - ${plan.agentId} (${plan.format}) [${plan.action}] -> ${plan.configPath}`);
      if (plan.snippet) {
        console.log(`\n${plan.snippet}\n`);
      }
    }
    console.log('\nGlobal pre-execution protocol:');
    for (const inst of report.instructionPlans) {
      console.log(`  - ${inst.agentId} [${inst.action}] -> ${inst.filePath}`);
    }
  });

program.parseAsync(process.argv).catch((err) => {
  console.error((err as Error).message);
  process.exitCode = 1;
});
