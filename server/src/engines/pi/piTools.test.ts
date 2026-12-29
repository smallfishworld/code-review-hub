import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseChunk } from './piAnchors.js';
import { piLimitsFor } from './piLimits.js';
import { createPiTools, createPiToolSession, mergePiIssues, reportPath, validatePiReport } from './piTools.js';
import { indexPiDiff } from './piDiff.js';

let directories: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  directories.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of directories) rmSync(dir, { recursive: true, force: true });
  directories = [];
});

function toolByName(tools: Awaited<ReturnType<typeof createPiTools>>, name: string) {
  const tool = tools.find((item) => item.name === name);
  if (!tool) throw new Error(`Missing test tool: ${name}`);
  return tool;
}

describe('Pi report validation', () => {
  it('accepts an empty issue list and normalizes only standard labels', () => {
    expect(validatePiReport({ summary: 'No findings', issues: [] })).toEqual({
      summary: 'No findings',
      issues: [],
    });

    expect(validatePiReport({
      summary: 'Reviewed',
      issues: [{
        file: 'src/a.ts',
        startLine: 4,
        endLine: 5,
        severity: 'HIGH',
        category: 'unsafe-custom-category',
        description: 'This branch drops the value.',
      }],
    }, ['src/a.ts']).issues).toEqual([{
      file: 'src/a.ts',
      startLine: 4,
      endLine: 5,
      severity: 'high',
      description: 'This branch drops the value.',
    }]);
  });

  it('drops damaged issues individually but rejects an entirely damaged report', () => {
    const report = validatePiReport({
      summary: 'Found one valid finding',
      issues: [
        { file: '../outside.ts', description: 'Unsafe path' },
        { file: 'src/changed.ts', startLine: 8, endLine: 3, description: 'Invalid line range' },
        { file: 'src/changed.ts', startLine: 7, description: 'Valid issue' },
      ],
    }, ['src/changed.ts']);
    expect(report.issues).toEqual([{
      file: 'src/changed.ts',
      startLine: 7,
      description: 'Valid issue',
    }]);

    expect(() => validatePiReport({
      summary: 'Damaged',
      issues: [{ file: '.env', description: 'Expose a secret' }],
    })).toThrow(/all invalid/i);
  });

  it('rejects a mixed valid and malformed submission when patch context is present', () => {
    const anchors = parseChunk('--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n').files;
    const ctx = { anchors, deleted: new Set<string>() };
    for (const invalid of [
      { file: 'a.ts', startLine: 1, endLine: 0, description: 'bad range' },
      { file: 'a.ts', startLine: 1, description: '   ' },
      { file: 'a.ts', startLine: 1, description: 'issue', severity: 'unknown' },
      { file: 'a.ts', startLine: 1, description: 'issue', category: 'unknown' },
    ]) {
      expect(() => validatePiReport({ summary: 'Review', issues: [
        { file: 'a.ts', startLine: 1, description: 'valid' }, invalid,
      ] }, ['a.ts'], ctx)).toThrow(/Review rejected/);
    }
  });

  it('rejects missing report structure, unsafe changed-file lists, and unsafe paths', () => {
    expect(() => validatePiReport({ summary: 'Missing issues' })).toThrow();
    expect(() => validatePiReport({ summary: 'Review', issues: [] }, ['../outside.ts'])).toThrow(/unsafe/i);
    expect(reportPath('/etc/passwd')).toBeUndefined();
    expect(reportPath('src/../../outside.ts')).toBeUndefined();
    expect(reportPath('.svn/entries')).toBeUndefined();
    expect(reportPath('config/private.pem')).toBeUndefined();
  });
});

describe('Pi workspace tools', () => {
  it('exposes exactly the five bounded review tools and reads a selected line range', async () => {
    const workspace = tempDir('pi-tools-workspace-');
    writeFileSync(join(workspace, 'sample.ts'), 'first\nsecond\nthird\nfourth\n');
    mkdirSync(join(workspace, '.git'));
    writeFileSync(join(workspace, '.git', 'config'), 'sensitive');
    const submitted: unknown[] = [];
    const tools = await createPiTools({
      workspacePath: workspace,
      diff: 'diff content',
      changedFiles: ['sample.ts'],
    }, (report) => submitted.push(report));

    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'get_diff', 'list_files', 'read_file', 'search_code', 'submit_review',
    ]);

    const read = await toolByName(tools, 'read_file').execute('call-1', {
      path: 'sample.ts', startLine: 2, endLine: 3,
    });
    expect(read.content[0].text).toContain('2: second');
    expect(read.content[0].text).toContain('3: third');
    expect(read.content[0].text).not.toContain('1: first');

    const listed = await toolByName(tools, 'list_files').execute('call-2', { path: '.' });
    expect(listed.content[0].text).toContain('sample.ts');
    expect(listed.content[0].text).not.toContain('.git/config');

    const search = await toolByName(tools, 'search_code').execute('call-3', { query: 'sec', path: '.' });
    expect(search.content[0].text).toContain('sample.ts:2: second');
  });

  it('limits implicit ranges and keeps sensitive paths and host locations out of tool results', async () => {
    const workspacePath = tempDir('pi-tools-workspace-');
    writeFileSync(join(workspacePath, 'lines.txt'), 'a\n'.repeat(500));
    writeFileSync(join(workspacePath, '.npmrc'), 'test-value');
    const tools = await createPiTools({ workspacePath, diff: '', changedFiles: [] }, () => {});
    const read = toolByName(tools, 'read_file');
    const lines = await read.execute('1', { path: 'lines.txt' });
    expect(lines.details).toMatchObject({ truncated: true });
    expect(lines.content[0].text).toContain('400: a');
    expect(lines.content[0].text).not.toContain('401: a');
    await expect(read.execute('2', { path: 'missing.ts' })).rejects.toThrow('Workspace path is missing or inaccessible');
    await expect(read.execute('3', { path: '.npmrc' })).rejects.toThrow(/sensitive/i);
    expect(reportPath('src/Secrets.ts')).toBe('src/Secrets.ts');
    expect(reportPath('config.json:alternate')).toBeUndefined();
    expect(reportPath('.codegraph/db')).toBeUndefined();
  });

  it('rejects paths whose symlink target escapes the workspace', async () => {
    const workspace = tempDir('pi-tools-workspace-');
    const outside = tempDir('pi-tools-outside-');
    writeFileSync(join(outside, 'fixture.txt'), 'outside fixture');
    symlinkSync(outside, join(workspace, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    const tools = await createPiTools({
      workspacePath: workspace,
      diff: '',
      changedFiles: [],
    }, () => {});

    await expect(toolByName(tools, 'read_file').execute('call-1', { path: 'linked/fixture.txt' }))
      .rejects.toThrow(/outside/i);
    await expect(toolByName(tools, 'list_files').execute('call-2', { path: 'linked' }))
      .rejects.toThrow(/outside/i);
  });

  it('excludes skipped paths from every workspace file tool, including internal aliases and Windows separators', async () => {
    const workspace = tempDir('pi-tools-workspace-');
    mkdirSync(join(workspace, 'binary-dir'));
    writeFileSync(join(workspace, 'binary-dir', 'payload.dat'), 'secret marker');
    writeFileSync(join(workspace, 'visible.txt'), 'visible marker');
    symlinkSync(join(workspace, 'binary-dir'), join(workspace, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
    const tools = await createPiTools({
      workspacePath: workspace, diff: '', changedFiles: [], skippedFiles: ['binary-dir\\payload.dat'],
    }, () => {});

    await expect(toolByName(tools, 'read_file').execute('1', { path: 'binary-dir/payload.dat' }))
      .rejects.toThrow(/excluded from review/i);
    await expect(toolByName(tools, 'read_file').execute('2', { path: 'alias/payload.dat' }))
      .rejects.toThrow(/excluded from review/i);
    const listed = await toolByName(tools, 'list_files').execute('3', {});
    expect(listed.content[0].text).not.toContain('binary-dir/payload.dat');
    expect(listed.content[0].text).not.toContain('alias/payload.dat');
    const searched = await toolByName(tools, 'search_code').execute('4', { query: 'secret marker' });
    expect(searched.content[0].text).not.toContain('payload.dat');
    expect(searched.content[0].text).not.toContain('secret marker');
  });

  it('caps file reads and accepts only one direct structured submission', async () => {
    const workspace = tempDir('pi-tools-workspace-');
    writeFileSync(join(workspace, 'huge.txt'), `${'a'.repeat(80)}\n`.repeat(20_000));
    const submitted: unknown[] = [];
    const tools = await createPiTools({
      workspacePath: workspace,
      diff: '',
      changedFiles: ['huge.txt'],
    }, (report) => submitted.push(report));

    const result = await toolByName(tools, 'read_file').execute('call-1', {
      path: 'huge.txt', startLine: 1, endLine: 20_000,
    });
    expect(result.content[0].text.length).toBeLessThan(15_000);
    expect(result.details).toMatchObject({ truncated: true });

    const submit = toolByName(tools, 'submit_review');
    const report = { summary: 'No issues', issues: [] };
    const accepted = await submit.execute('call-2', report);
    expect(accepted.terminate).toBe(true);
    expect(accepted.content[0].text).toContain('submitted');
    expect(submitted).toEqual([{ summary: 'No issues', issues: [] }]);
    await expect(submit.execute('call-3', report)).rejects.toThrow(/already submitted/i);
  });
});

describe('Pi report location validation', () => {
  const patch = [
    '--- a/src/a.ts', '+++ b/src/a.ts', '@@ -10,4 +10,3 @@',
    ' keep', '-        validate()', '-        save()', '+    skip()', ' next',
    '@@ -40,2 +39,0 @@', '-gone1', '-gone2', '',
  ].join('\n');
  const view = parseChunk(patch);
  const context = () => ({ anchors: new Map(view.files), deleted: new Set<string>() });
  const issue = (extra: object) => ({ file: 'src/a.ts', startLine: 11, description: 'finding', ...extra });
  const submit = (issues: unknown[]) => validatePiReport({ summary: 'Reviewed', issues }, ['src/a.ts'], context());

  it('keeps lines inside a hunk and moves a removed line number next to it', () => {
    expect(submit([issue({ startLine: 12 })]).issues).toEqual([expect.objectContaining({ startLine: 12 })]);
    // Old lines 40 and 41 were removed after new line 39.
    expect(submit([issue({ startLine: 40, endLine: 41 })]).issues)
      .toEqual([expect.objectContaining({ startLine: 39, endLine: 39 })]);
  });

  it('rejects the whole submission when a line is past the file end or outside every hunk', () => {
    expect(() => submit([issue({ startLine: 5000 })]))
      .toThrow(/line 5000 is outside the reviewed patch \(valid new-file lines for this chunk: 10-12\)/);
    expect(() => submit([issue({ startLine: 10, endLine: 20 })])).toThrow(/line 20 is outside/);
    // A valid finding beside it is not published on its own.
    expect(() => submit([issue({ startLine: 11 }), issue({ startLine: 5000 })])).toThrow(/1 invalid issue\(s\)/);
  });

  it('collapses a range that reverses once removed lines are mapped, and rejects files outside the chunk', () => {
    // Old line 39 was removed; it moves to new line 44, past the requested end at 43.
    const shifted = parseChunk(['--- a/src/a.ts', '+++ b/src/a.ts', '@@ -38,4 +43,3 @@', ' a', '-x', ' b', ' c', ''].join('\n'));
    const report = validatePiReport(
      { summary: 'Reviewed', issues: [issue({ startLine: 39, endLine: 43 })] },
      ['src/a.ts'], { anchors: shifted.files, deleted: new Set() }
    );
    expect(report.issues).toEqual([expect.objectContaining({ startLine: 44, endLine: 44 })]);
    expect(() => submit([{ file: 'src/other.ts', startLine: 1, description: 'elsewhere' }]))
      .toThrow(/file must be one of the changed files/);
    expect(() => submit([{ file: 'src/a.ts', description: 'no line' }])).toThrow(/needs a startLine/);
  });

  it.each([{}, { startLine: 1 }])('keeps a deleted-file finding without an anchor for input %j', (position) => {
    const deletion = parseChunk('diff --git a/old.py b/old.py\n--- a/old.py\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-a\n-b\n');
    const report = validatePiReport(
      { summary: 'Removed', issues: [{ file: 'old.py', ...position, description: 'still imported' }] },
      ['old.py'], { anchors: deletion.files, deleted: new Set() }
    );
    expect(report.issues).toEqual([{ file: 'old.py', description: 'still imported' }]);
  });

});

describe('Pi issue merging', () => {
  it('keeps the highest severity and fills missing labels for a repeated finding', () => {
    expect(mergePiIssues([
      { file: 'a.ts', startLine: 3, endLine: 4, severity: 'low', description: 'Drops  the value' },
      { file: 'a.ts', startLine: 3, endLine: 4, severity: 'critical', category: 'bug', description: 'drops the   value' },
      { file: 'a.ts', startLine: 3, endLine: 4, description: 'DROPS THE VALUE', suggestion: 'fix' },
      { file: 'a.ts', startLine: 5, description: 'Drops  the value' },
    ])).toEqual([
      { file: 'a.ts', startLine: 3, endLine: 4, severity: 'critical', description: 'Drops  the value', category: 'bug', suggestion: 'fix' },
      { file: 'a.ts', startLine: 5, description: 'Drops  the value' },
    ]);
  });
});

describe('Pi tool limits and anchors', () => {
  it('returns the numbered patch and caps tool text by the declared context window', async () => {
    const workspace = tempDir('pi-tools-limits-');
    writeFileSync(join(workspace, 'sample.ts'), `${'x'.repeat(2950)}\n`.repeat(3));
    const diff = '--- a/sample.ts\n+++ b/sample.ts\n@@ -0,0 +1,3 @@\n+aaa\n+bbb\n+ccc\n';
    const tools = await createPiTools({
      workspacePath: workspace, changedFiles: ['sample.ts'], diff, limits: piLimitsFor(4096),
    }, () => {});
    expect((await toolByName(tools, 'get_diff').execute('1', {})).content[0].text)
      .toBe('--- a/sample.ts\n+++ b/sample.ts\n@@ -0,0 +1,3 @@\n+1:aaa\n+2:bbb\n+3:ccc\n');
    const read = await toolByName(tools, 'read_file').execute('2', { path: 'sample.ts' });
    expect(read.content[0].text.length).toBeLessThanOrEqual(piLimitsFor(4096).toolChars);
    expect(read.content[0].text).toMatch(/\[truncated\]$/);
    expect(read.details).toMatchObject({ truncated: true });
  });

  it('rejects a misplaced issue and then accepts the corrected submission', async () => {
    const workspace = tempDir('pi-tools-anchor-');
    writeFileSync(join(workspace, 'sample.ts'), 'hello\n');
    const submitted: unknown[] = [];
    const tools = await createPiTools({
      workspacePath: workspace, changedFiles: ['sample.ts'],
      diff: '--- a/sample.ts\n+++ b/sample.ts\n@@ -0,0 +1 @@\n+hello\n',
    }, (report) => submitted.push(report));
    const submit = toolByName(tools, 'submit_review');
    await expect(submit.execute('1', { summary: 's', issues: [{ file: 'sample.ts', startLine: 9, description: 'off' }] }))
      .rejects.toThrow(/line 9 is outside the reviewed patch/);
    expect(submitted).toEqual([]);
    await submit.execute('2', { summary: 's', issues: [{ file: 'sample.ts', startLine: 1, description: 'ok' }] });
    expect(submitted).toEqual([{ summary: 's', issues: [{ file: 'sample.ts', startLine: 1, description: 'ok' }] }]);
  });

  it('supports record_issue -> retract_issue with monotonic draft IDs', async () => {
    const workspace = tempDir('pi-tools-retract-');
    writeFileSync(join(workspace, 'a.ts'), 'const a = 1;\nconst b = 2;\nconst c = 3;\n');
    const diff = [
      'diff --git a/a.ts b/a.ts',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -1,3 +1,3 @@',
      ' const a = 1;',
      '-const b = 2;',
      '+const b = 20;',
      ' const c = 3;',
    ].join('\n');
    const { diffIndex, files } = indexPiDiff(diff, { unreviewable: 'skip' });
    const draftCounts: number[] = [];
    const submitted: unknown[] = [];

    const session = await createPiToolSession(
      { workspacePath: workspace, diff, changedFiles: files, diffIndex },
      (report) => submitted.push(report),
      { onDraftRecorded: (count) => draftCounts.push(count) }
    );
    const record = toolByName(session.tools, 'record_issue');
    const retract = toolByName(session.tools, 'retract_issue');
    const submit = toolByName(session.tools, 'submit_review');

    const r1 = await record.execute('1', { file: 'a.ts', startLine: 2, severity: 'high', description: 'issue 1' });
    expect(r1.details).toMatchObject({ issueId: 'D1', totalDrafts: 1 });
    const r2 = await record.execute('2', { file: 'a.ts', startLine: 3, severity: 'low', description: 'issue 2' });
    expect(r2.details).toMatchObject({ issueId: 'D2', totalDrafts: 2 });

    await expect(retract.execute('3', { issueId: 'D99' })).rejects.toThrow(/Active drafts: D1, D2/);

    const ret = await retract.execute('4', { issueId: ' d1 ', reason: 'caller guards it' });
    expect(ret.details).toMatchObject({ issueId: 'D1', retracted: true, remainingDrafts: 1 });
    expect(session.formatDraftSummary()).toContain('D2');
    expect(session.formatDraftSummary()).not.toContain('D1');

    // IDs are monotonic and never reuse D1.
    const r3 = await record.execute('5', { file: 'a.ts', startLine: 1, severity: 'medium', description: 'issue 3' });
    expect(r3.details).toMatchObject({ issueId: 'D3', totalDrafts: 2 });
    expect(draftCounts).toEqual([1, 2, 1, 2]);

    await submit.execute('6', { summary: 'done', issues: [] });
    expect(submitted).toHaveLength(1);
    const report = submitted[0] as { issues: { description: string }[] };
    expect(report.issues.map((i) => i.description)).toEqual(['issue 2', 'issue 3']);
  });
});
