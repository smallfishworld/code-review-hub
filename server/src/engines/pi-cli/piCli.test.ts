import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../../db/database.js';
import { CredentialService } from '../../crypto/credentialService.js';
import { SecretStore } from '../../crypto/secrets.js';
import { resolveProvider } from '../../providers/ocrProviderConfig.js';
import { createEngine, getEngineRow } from '../registry.js';
import { indexPiDiff } from '../pi/piDiff.js';
import { piLimitsFor } from '../pi/piLimits.js';
import { resolveModelCapabilities } from '../pi/piModelCatalog.js';
import { PI_CLI_DEFAULTS, parsePiCliConfig } from './piCliConfig.js';
import { PiCliEngine } from './piCliEngine.js';
import { buildPiCliModelsJson, probePiCli, runPiCliJob } from './piCliRunner.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function rmDirSafe(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function createMockPiBinary(scriptBody: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'crh-mock-pi-bin-'));
  cleanups.push(() => rmDirSafe(dir));
  if (process.platform === 'win32') {
    const jsPath = join(dir, 'mock-pi.cjs');
    const cmdPath = join(dir, 'mock-pi.cmd');
    writeFileSync(jsPath, `${scriptBody}\n`, 'utf8');
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, 'utf8');
    return cmdPath;
  }
  const binPath = join(dir, 'mock-pi');
  writeFileSync(binPath, `#!${process.execPath}\n${scriptBody}\n`, 'utf8');
  chmodSync(binPath, 0o755);
  return binPath;
}

describe('Local pi-cli engine (Track 2, unbundled)', () => {
  it('validates PiCliConfig and rejects unsafe binary paths', () => {
    expect(parsePiCliConfig({})).toEqual(PI_CLI_DEFAULTS);
    expect(parsePiCliConfig({ credentialMode: 'local-pi', piBin: '/usr/local/bin/pi' })).toMatchObject({
      credentialMode: 'local-pi',
      piBin: '/usr/local/bin/pi',
    });
    expect(() => parsePiCliConfig({ unknownField: true })).toThrow();
    expect(() => parsePiCliConfig({ piBin: 'pi; rm -rf /' })).toThrow();
    expect(() => parsePiCliConfig({ credentialMode: 'invalid' })).toThrow();
  });

  it('builds isolated models.json for hub-provider mode', () => {
    const provider = {
      name: 'gw',
      apiBase: 'https://llm.internal/v1',
      model: 'qwen3-coder',
      protocol: 'openai' as const,
      apiKey: 'sk-test-key',
      contextWindow: 65536,
      maxOutputTokens: 16384,
      reasoning: 'supported' as const,
      maxTokensField: 'max_tokens' as const,
    };
    const caps = resolveModelCapabilities(provider);
    const json = buildPiCliModelsJson(provider, caps) as {
      providers: Record<string, { baseUrl: string; apiKey: string; api: string; models: Array<Record<string, unknown>> }>;
    };
    expect(json.providers['crh-hub']).toMatchObject({
      baseUrl: 'https://llm.internal/v1',
      apiKey: 'sk-test-key',
      api: 'openai-completions',
    });
    expect(json.providers['crh-hub'].models[0]).toMatchObject({
      id: 'qwen3-coder',
      reasoning: true,
      contextWindow: 65536,
      maxTokens: 16384,
      compat: { maxTokensField: 'max_tokens' },
    });
  });

  it('probes missing and present local pi binaries cleanly', async () => {
    const missing = await probePiCli('/nonexistent/path/to/pi-cli-xyz');
    expect(missing.ok).toBe(false);

    const mockBin = createMockPiBinary(`
      if (process.argv.includes('--version')) {
        console.log('1.10.0');
        process.exit(0);
      }
    `);
    const found = await probePiCli(mockBin);
    expect(found).toMatchObject({ ok: true, version: '1.10.0' });
  });

  it('runs a full RPC review with isolated PI_CODING_AGENT_DIR, follow-up nudge, and validated report', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'crh-pi-cli-ws-'));
    cleanups.push(() => rmDirSafe(workspace));
    writeFileSync(join(workspace, 'app.ts'), 'export const value = 42;\n');
    const diff = 'diff --git a/app.ts b/app.ts\n--- a/app.ts\n+++ b/app.ts\n@@ -1 +1 @@\n-export const value = 0;\n+export const value = 42;\n';
    const { diffIndex, files } = indexPiDiff(diff, { unreviewable: 'skip' });

    const captureFile = join(workspace, 'captured-invocation.json');
    const mockBin = createMockPiBinary(`
      const fs = require('node:fs');
      const path = require('node:path');
      const readline = require('node:readline');
      const manifestPath = process.env.CRH_PI_CLI_MANIFEST;
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const modelsPath = path.join(process.env.PI_CODING_AGENT_DIR, 'models.json');
      fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
        argv: process.argv.slice(2),
        hasModelsJson: fs.existsSync(modelsPath),
        modelsJson: fs.existsSync(modelsPath) ? JSON.parse(fs.readFileSync(modelsPath, 'utf8')) : null,
      }));
      let promptCount = 0;
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        const cmd = JSON.parse(line);
        if (cmd.type === 'prompt') {
          promptCount += 1;
          if (promptCount === 1) {
            // First turn: emit tool + compaction + assistant text without submitting, testing follow-up nudge.
            console.log(JSON.stringify({ type: 'tool_execution_start', toolName: 'read_file' }));
            console.log(JSON.stringify({ type: 'auto_compaction_end' }));
            console.log(JSON.stringify({
              type: 'message_end',
              message: { role: 'assistant', content: [{ type: 'text', text: '正在检查中' }], usage: { input: 300, output: 40 } },
            }));
            console.log(JSON.stringify({ type: 'agent_end' }));
          } else {
            // Second turn: write validated report to manifest.outputPath (simulating submit_review extension).
            fs.writeFileSync(manifest.outputPath, JSON.stringify({
              summary: '本机 Pi CLI 评审完成',
              issues: [{ file: 'app.ts', startLine: 1, severity: 'medium', category: 'maintainability', description: '魔法数字 42' }],
            }));
            console.log(JSON.stringify({ type: 'tool_execution_start', toolName: 'submit_review' }));
            console.log(JSON.stringify({
              type: 'message_end',
              message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], usage: { input: 350, output: 60 } },
            }));
            console.log(JSON.stringify({ type: 'agent_end' }));
          }
        }
      });
    `);

    const reply = await runPiCliJob(
      {
        workspacePath: workspace,
        diff,
        changedFiles: files,
        skippedFiles: [],
        diffIndex,
        limits: piLimitsFor(128_000),
        node: 'r300',
        provider: {
          name: 'hub-gw',
          apiBase: 'https://llm.example/v1',
          apiKey: 'super-secret-token',
          protocol: 'openai',
          model: 'gpt-5-mini',
        },
        config: { ...PI_CLI_DEFAULTS, piBin: mockBin, timeoutSec: 30 },
      },
      new AbortController().signal,
      () => {}
    );

    expect(reply.ok, reply.ok ? '' : reply.error).toBe(true);
    if (!reply.ok) return;
    expect(reply.result.report.summary).toBe('本机 Pi CLI 评审完成');
    expect(reply.result.report.issues).toHaveLength(1);
    expect(reply.result.stats).toMatchObject({
      mode: 'pi-cli',
      turns: 2,
      toolCalls: 2,
      compactions: 1,
      inputTokens: 650,
      outputTokens: 100,
      finalStopReason: 'submitted',
    });

    const captured = JSON.parse(readFileSync(captureFile, 'utf8')) as {
      argv: string[];
      hasModelsJson: boolean;
      modelsJson: { providers: Record<string, { apiKey: string }> };
    };
    expect(captured.argv).toContain('--mode');
    expect(captured.argv).toContain('rpc');
    expect(captured.argv).toContain('--no-session');
    expect(captured.argv).toContain('--no-extensions');
    expect(captured.argv).toContain('--no-builtin-tools');
    expect(captured.argv).toContain('--no-context-files');
    expect(captured.hasModelsJson).toBe(true);
    expect(captured.modelsJson.providers['crh-hub'].apiKey).toBe('super-secret-token');
  });

  it('applies DB migration v23 for pi-cli engine kind and provider model capabilities', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'crh-db-v23-'));
    cleanups.push(() => rmDirSafe(dataDir));
    const db = openDatabase({ dataDir });
    cleanups.push(() => db.close());
    const creds = new CredentialService(db, new SecretStore(dataDir));

    const credId = creds.store('provider:p1', 'llm', 'sk-secret');
    const pInfo = db.prepare(
      `INSERT INTO provider (name, api_base, model, protocol, credential_id, context_window, max_output_tokens, reasoning, max_tokens_field)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run('p1', 'https://api.example/v1', 'qwen3', 'openai', credId, 262144, 32768, 'supported', 'max_tokens');
    const resolved = resolveProvider(db, creds, Number(pInfo.lastInsertRowid));
    expect(resolved).toMatchObject({
      contextWindow: 262144,
      maxOutputTokens: 32768,
      reasoning: 'supported',
      maxTokensField: 'max_tokens',
    });

    const eInfo = db.prepare(
      `INSERT INTO engine (name, kind, config, enabled) VALUES ('local-pi', 'pi-cli', '{}', 1)`
    ).run();
    const row = getEngineRow(db, Number(eInfo.lastInsertRowid))!;
    const engine = createEngine(row, db, creds, { dataDir });
    expect(engine).toBeInstanceOf(PiCliEngine);
  });
});
