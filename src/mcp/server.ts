import fs from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { enhancePrompt } from '../core/enhancer.js';
import { generateGrillQuestions } from '../core/griller.js';
import { getDaemonStatus } from '../daemon/watcher.js';
import { DualModeLlmDriver } from '../llm/driver.js';
import { ensureHomeLayout, loadConfig } from '../store/home.js';
import { applyMemoryUpdates, readMemoryFiles } from '../store/memory.js';
import { listSkills } from '../store/skills.js';

/**
 * Creates a configured McpServer instance for grill-distill.
 */
export function createGrillDistillMcpServer(homeDir: string): McpServer {
  ensureHomeLayout(homeDir);
  const server = new McpServer({
    name: 'grill-distill',
    version: '0.1.0',
  });

  server.registerTool(
    'grill_request',
    {
      title: 'Grill User Request',
      description:
        'MANDATORY FIRST STEP before writing code or editing files on any broad/underspecified request: generates 2-4 high-leverage clarifying questions (skipping preferences already in USER.md or MEMORY.md). Present these questions and wait for answers before calling enhance_prompt.',
      inputSchema: {
        rawRequest: z.string().min(1).describe('The user initial request to clarify'),
        projectCwd: z.string().optional().describe('Optional workspace directory path'),
        maxQuestions: z.number().int().min(1).max(5).optional().describe('Max questions (1-5)'),
        useLlm: z
          .boolean()
          .optional()
          .describe('Whether to attempt LLM-assisted grilling before deterministic fallback'),
      },
    },
    async ({ rawRequest, projectCwd, maxQuestions, useLlm }) => {
      const config = loadConfig(homeDir);
      const driver = new DualModeLlmDriver(config);
      const result = await generateGrillQuestions({
        rawRequest,
        homeDir,
        projectCwd,
        maxQuestions,
        useLlm: useLlm ?? false,
        driver,
      });
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    },
  );

  server.registerTool(
    'enhance_prompt',
    {
      title: 'Enhance Prompt',
      description:
        'Transform rawRequest + grillAnswers + USER.md + MEMORY.md into a structured 6-section production prompt.',
      inputSchema: {
        rawRequest: z.string().min(1).describe('Original user request'),
        grillAnswers: z
          .union([z.record(z.string()), z.string()])
          .optional()
          .describe('User answers to the grilling questions'),
        projectCwd: z.string().optional().describe('Optional workspace directory path'),
        useLlm: z
          .boolean()
          .optional()
          .describe('Whether to attempt LLM-assisted enhancement before deterministic synthesis'),
      },
    },
    async ({ rawRequest, grillAnswers, projectCwd, useLlm }) => {
      const config = loadConfig(homeDir);
      const driver = new DualModeLlmDriver(config);
      const result = await enhancePrompt({
        rawRequest,
        grillAnswers,
        homeDir,
        projectCwd,
        useLlm: useLlm ?? false,
        driver,
      });
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    },
  );

  server.registerTool(
    'remember_preference',
    {
      title: 'Remember Preference or Lesson',
      description:
        'Immediately persist a durable user preference (USER.md) or project lesson (MEMORY.md) within configured character budgets.',
      inputSchema: {
        target: z.enum(['user', 'memory']).describe('Target memory file: user -> USER.md, memory -> MEMORY.md'),
        note: z.string().min(2).describe('Concise single-line rule, preference, or project lesson'),
      },
    },
    async ({ target, note }) => {
      const config = loadConfig(homeDir);
      const file = target === 'user' ? 'USER.md' : 'MEMORY.md';
      const maxChars =
        target === 'user' ? config.budgets.userMaxChars : config.budgets.memoryMaxChars;
      const result = applyMemoryUpdates(homeDir, file, { addOrUpdate: [note] }, maxChars);
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    },
  );

  server.registerTool(
    'distill_status',
    {
      title: 'Distillation & Memory Status',
      description:
        'Inspect pending skills awaiting approval, approved skills, USER.md/MEMORY.md budget usage, daemon status, and recent 10h distillation reports.',
      inputSchema: {},
    },
    async () => {
      const config = loadConfig(homeDir);
      const { userMd, memoryMd } = readMemoryFiles(homeDir);
      const skills = listSkills(homeDir);
      const daemon = getDaemonStatus(homeDir);

      const reportsDir = path.join(homeDir, 'reports');
      const recentReports = fs.existsSync(reportsDir)
        ? fs
            .readdirSync(reportsDir)
            .filter((f) => f.endsWith('.md'))
            .sort()
            .reverse()
            .slice(0, 10)
        : [];

      const payload = {
        homeDir,
        idleHoursThreshold: config.idleHours,
        memoryUsage: {
          userMdChars: userMd.length,
          userMdMaxChars: config.budgets.userMaxChars,
          memoryMdChars: memoryMd.length,
          memoryMdMaxChars: config.budgets.memoryMaxChars,
        },
        pendingSkills: skills.pending.map((s) => ({
          slug: s.slug,
          description: s.meta?.description ?? '',
          skillMdPath: s.skillMdPath,
        })),
        approvedSkills: skills.approved.map((s) => s.slug),
        daemon,
        recentReports,
      };

      return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      };
    },
  );

  return server;
}

/**
 * Connects the grill-distill MCP server over stdio.
 */
export async function startMcpServer(homeDir: string): Promise<void> {
  const server = createGrillDistillMcpServer(homeDir);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
