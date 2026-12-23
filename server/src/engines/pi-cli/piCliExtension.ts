import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { NormalizedIssue } from '../types.js';
import type { PiDiffIndex, PiLimits, PiMcpServerSpec } from '../pi/contracts.js';
import { connectPiMcpTools } from '../pi/piMcpBridge.js';
import { createPiToolSession } from '../pi/piTools.js';

/**
 * Standalone Pi CLI extension loaded via `pi --no-extensions --no-builtin-tools -e <this-file>`.
 *
 * Reads task review context from `process.env.CRH_PI_CLI_MANIFEST` and registers
 * Hub's read-only review tools plus any configured MCP server tools (stdio/http,
 * allowlist enforced per call).
 */

export interface PiCliSessionState {
  draftIssues: number;
  drafts: NormalizedIssue[];
  coverage?: { readHunks: number; totalHunks: number };
}

export interface PiCliManifest {
  workspacePath: string;
  diff: string;
  changedFiles: string[];
  skippedFiles: string[];
  diffIndex: PiDiffIndex;
  limits: PiLimits;
  outputPath: string;
  statePath?: string;
  mcpStatsPath?: string;
  mcpServers?: PiMcpServerSpec[];
  codeGraph?: { workspace: string; indexName: string };
}

interface PiExtensionApi {
  registerTool: (tool: {
    name: string;
    label: string;
    description: string;
    parameters: unknown;
    execute: (toolCallId: string, params: unknown, signal?: AbortSignal) => Promise<unknown>;
  }) => void;
}

export default async function registerHubReviewTools(pi: PiExtensionApi): Promise<void> {
  const manifestPath = process.env.CRH_PI_CLI_MANIFEST;
  if (!manifestPath) {
    throw new Error('CRH_PI_CLI_MANIFEST environment variable is required');
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as PiCliManifest;
  let latestDrafts: NormalizedIssue[] = [];
  let latestCoverage: { readHunks: number; totalHunks: number } | undefined;

  const persistSessionState = () => {
    if (!manifest.statePath) return;
    const state: PiCliSessionState = {
      draftIssues: latestDrafts.length,
      drafts: latestDrafts,
      ...(latestCoverage ? { coverage: latestCoverage } : {}),
    };
    try {
      const tmpPath = `${manifest.statePath}.tmp`;
      writeFileSync(tmpPath, JSON.stringify(state), { encoding: 'utf8', mode: 0o600 });
      renameSync(tmpPath, manifest.statePath);
    } catch {
      // Best-effort state persistence.
    }
  };

  const session = await createPiToolSession(
    {
      workspacePath: manifest.workspacePath,
      diff: manifest.diff,
      changedFiles: manifest.changedFiles,
      skippedFiles: manifest.skippedFiles,
      diffIndex: manifest.diffIndex,
      limits: manifest.limits,
      codeGraph: manifest.codeGraph,
    },
    (report) => {
      const tmpPath = `${manifest.outputPath}.tmp`;
      writeFileSync(tmpPath, JSON.stringify(report), { encoding: 'utf8', mode: 0o600 });
      renameSync(tmpPath, manifest.outputPath);
    },
    {
      onDraftRecorded: (_count, drafts) => {
        latestDrafts = drafts;
        persistSessionState();
      },
      onCoverageChange: (coverage) => {
        latestCoverage = coverage;
        persistSessionState();
      },
    }
  );
  latestCoverage = session.getCoverage();
  persistSessionState();

  const mcpSession = await connectPiMcpTools(manifest.mcpServers, {
    cwd: manifest.workspacePath,
    maxChars: manifest.limits.toolChars,
  });

  const persistMcpStats = () => {
    if (!manifest.mcpStatsPath) return;
    const stats = mcpSession.getStats();
    if (Object.keys(stats).length === 0) return;
    try {
      const tmpPath = `${manifest.mcpStatsPath}.tmp`;
      writeFileSync(tmpPath, JSON.stringify(stats), { encoding: 'utf8', mode: 0o600 });
      renameSync(tmpPath, manifest.mcpStatsPath);
    } catch {
      // Best-effort stats persistence.
    }
  };

  const cleanup = () => {
    persistSessionState();
    persistMcpStats();
    mcpSession.dispose();
  };
  process.once('exit', cleanup);
  process.once('SIGTERM', cleanup);
  process.once('SIGINT', cleanup);

  for (const tool of [...session.tools, ...mcpSession.tools]) {
    pi.registerTool({
      name: tool.name,
      label: tool.label,
      description: tool.description,
      parameters: tool.parameters,
      execute: async (toolCallId, params, signal) => {
        const res = await tool.execute(toolCallId, params, signal);
        if (tool.name.startsWith('mcp__')) persistMcpStats();
        return res;
      },
    });
  }
}
