import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, describe, expect, it } from 'vitest';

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

describe('MCP Server stdio integration', () => {
  it('exposes all 4 tools and executes grill -> remember -> enhance -> status', async () => {
    const homeDir = makeTempDir('gd-mcp-home-');
    const cliPath = path.resolve(process.cwd(), 'dist', 'cli.js');

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cliPath, '--home', homeDir, 'mcp'],
      env: { ...process.env, GRILL_DISTILL_HOME: homeDir },
    });

    const client = new Client(
      { name: 'grill-distill-test-client', version: '0.1.0' },
      { capabilities: {} },
    );

    await client.connect(transport);
    try {
      const toolsResp = await client.listTools();
      const toolNames = toolsResp.tools.map((t) => t.name).sort();
      expect(toolNames).toEqual([
        'distill_status',
        'enhance_prompt',
        'grill_request',
        'remember_preference',
      ]);

      const remResp = await client.callTool({
        name: 'remember_preference',
        arguments: { target: 'user', note: 'Always use TypeScript and Vitest' },
      });
      const remJson = JSON.parse((remResp.content as Array<{ text: string }>)[0].text);
      expect(remJson.added).toHaveLength(1);

      const grillResp = await client.callTool({
        name: 'grill_request',
        arguments: { rawRequest: 'Build a markdown linter CLI' },
      });
      const grillJson = JSON.parse((grillResp.content as Array<{ text: string }>)[0].text);
      expect(grillJson.questions.length).toBeGreaterThanOrEqual(2);

      const enhResp = await client.callTool({
        name: 'enhance_prompt',
        arguments: {
          rawRequest: 'Build a markdown linter CLI',
          grillAnswers: { scope_deliverable: 'Minimal MVP CLI' },
        },
      });
      const enhJson = JSON.parse((enhResp.content as Array<{ text: string }>)[0].text);
      expect(enhJson.enhancedPrompt).toContain('Always use TypeScript and Vitest');
      expect(enhJson.enhancedPrompt).toContain('Minimal MVP CLI');

      const statusResp = await client.callTool({
        name: 'distill_status',
        arguments: {},
      });
      const statusJson = JSON.parse((statusResp.content as Array<{ text: string }>)[0].text);
      expect(statusJson.homeDir).toBe(homeDir);
      expect(statusJson.idleHoursThreshold).toBe(10);
      expect(statusJson.memoryUsage.userMdChars).toBeGreaterThan(0);
    } finally {
      await client.close();
    }
  }, 15000);
});
