import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { PrepareContext } from '../types.js';
import { parseChunk } from './piAnchors.js';
import { validatePiReport } from './piTools.js';
import { PiDiffError, preparePiReview, splitPiDiff } from './piDiff.js';

const roots: string[] = [];
afterEach(() => { for (const p of roots.splice(0)) rmSync(p, { recursive: true, force: true }); });
function tempRoot(): string { const p = mkdtempSync(join(tmpdir(), 'pi-diff-test-')); roots.push(p); return p; }
function git(cwd: string, ...args: string[]): string { return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim(); }
function svn(...args: string[]): string { return execFileSync('svn', args, { encoding: 'utf8' }).trim(); }

describe('Pi diff collection', () => {
  it('collects a first-parent commit patch in the slot work copy', async () => {
    const root = tempRoot();
    const source = join(root, 'source'); mkdirSync(source);
    git(source, 'init', '-b', 'main'); git(source, 'config', 'user.email', 'test@example.invalid'); git(source, 'config', 'user.name', 'Test');
    writeFileSync(join(source, 'base.txt'), 'before\n'); git(source, 'add', '.'); git(source, 'commit', '-m', 'root');
    writeFileSync(join(source, 'base.txt'), 'after\n');
    writeFileSync(join(source, '中文 file.txt'), 'new path\n'); git(source, 'add', '.'); git(source, 'commit', '-m', 'change');
    const target = git(source, 'rev-parse', 'HEAD');
    const ctx = {
      task: { id: 1, repoId: 17, sourceVersion: 2, workspaceSlot: 3, node: target, trigger: 'manual', status: 'running', createdAt: '' },
      auth: { type: 'git', url: source, branch: 'main' }, onSpawn: () => {},
    } as PrepareContext;
    const result = await preparePiReview(join(root, 'data'), ctx);
    expect(result.workspacePath).toContain('17-v2-slot-3');
    expect(result.changedFiles).toEqual(['base.txt', '中文 file.txt']);
    expect(result.chunks.map((c) => c.diff).join('')).toContain('-before');
    expect(result.chunks.map((c) => c.diff).join('')).toContain('+after');
    expect(result.chunks.map((c) => c.diff).join('')).toContain('中文 file.txt');
  });

  it('reviews a merge relative to the first parent, preserving multi-byte text', async () => {
    const root = tempRoot();
    const source = join(root, 'merge');
    mkdirSync(source);
    git(source, 'init', '-b', 'main');
    git(source, 'config', 'user.email', 'test@example.invalid');
    git(source, 'config', 'user.name', 'Test');
    const add = (file: string, content: string) => {
      writeFileSync(join(source, file), content);
      git(source, 'add', file);
      git(source, 'commit', '-m', file);
    };
    add('initial.txt', 'v1');
    git(source, 'checkout', '-q', '-b', 'other');
    add('branch.txt', '第二父提交');
    git(source, 'checkout', '-q', 'main');
    add('main.txt', '第一父提交');
    git(source, 'merge', '--no-ff', '-m', 'merge', 'other');
    const ctx: PrepareContext = {
      task: { id: 3, repoId: 9, node: git(source, 'rev-parse', 'HEAD'), trigger: 'manual', status: 'running', createdAt: '' },
      auth: { type: 'git', url: pathToFileURL(source).href, branch: 'main' }, onSpawn: () => {},
    };
    const result = await preparePiReview(join(root, 'data'), ctx);
    expect(result.changedFiles).toEqual(['branch.txt']);
    expect(result.chunks.map((c) => c.diff).join('')).toContain('第二父提交');
    expect(result.chunks.map((c) => c.diff).join('')).not.toContain('第一父提交');
  });

  it('repeats the header across chunks without losing hunks or corrupting UTF-8', () => {
    const header = 'diff --git a/file b/file\n--- a/file\n+++ b/file\n';
    const hunks = [1, 2, 3].map((n) => `@@ -${n} +${n} @@\n-a\n+${'中'.repeat(7000)}\n`);
    const { chunks } = splitPiDiff(header + hunks.join(''), { chunkBytes: 32 * 1024 });
    expect(chunks).toEqual(hunks.map((hunk) => ({ diff: header + hunk, changedFiles: ['file'] })));
    expect(chunks.every((chunk) => Buffer.byteLength(chunk.diff) <= 32 * 1024)).toBe(true);
  });

  it('collects an SVN change patch with repository-relative paths', async () => {
    const root = tempRoot();
    const repo = join(root, 'svnrepo'); execFileSync('svnadmin', ['create', repo]);
    const url = pathToFileURL(repo).href;
    const checkout = join(root, 'checkout'); svn('checkout', url, checkout);
    writeFileSync(join(checkout, 'note.txt'), 'before\n'); svn('add', join(checkout, 'note.txt')); svn('commit', '-m', 'root', checkout);
    writeFileSync(join(checkout, 'note.txt'), 'after\n');
    writeFileSync(join(checkout, 'new file.txt'), 'added\n'); svn('add', join(checkout, 'new file.txt')); svn('commit', '-m', 'change', checkout);
    const ctx = {
      task: { id: 2, repoId: 8, sourceVersion: 1, workspaceSlot: 0, node: '2', trigger: 'manual', status: 'running', createdAt: '' },
      auth: { type: 'svn', url }, onSpawn: () => {},
    } as PrepareContext;
    const result = await preparePiReview(join(root, 'data'), ctx);
    expect(result.changedFiles).toEqual(['new file.txt', 'note.txt']);
    expect(result.chunks.map((c) => c.diff).join('')).not.toContain(join(root, 'data'));
    expect(result.chunks.map((c) => c.diff).join('')).toContain('+after');
  });

  it('splits at hunk boundaries, preserves every hunk, and rejects oversized hunks', () => {
    const hunk = (n: number) => `@@ -${n},1 +${n},1 @@\n-old${n}\n+new${n}\n`;
    const input = `diff --git a/a.ts b/a.ts\nindex 123..456 100644\n--- a/a.ts\n+++ b/a.ts\n${hunk(1)}${hunk(2)}`;
    const result = splitPiDiff(input);
    expect(result.chunks).toHaveLength(1);
    expect(result.chunks.map((c) => c.diff).join('')).toBe(input);
    expect(() => splitPiDiff(`diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n${'+'.repeat(600_000)}\n`)).toThrow(PiDiffError);
    expect(() => splitPiDiff('diff --git a/x b/x\nGIT binary patch\nAAAA')).toThrow(/二进制/);
    expect(() => splitPiDiff('')).toThrow(/没有可评审/);
    expect(() => splitPiDiff('diff --git a/.env b/.env\n--- a/.env\n+++ b/.env\n@@ -1 +1 @@\n-old\n+secret')).toThrow(/敏感文件/);
    const manyFiles = Array.from({ length: 8 }, (_, i) => `diff --git a/f${i}.txt b/f${i}.txt\n--- a/f${i}.txt\n+++ b/f${i}.txt\n@@ -1 +1 @@\n-old\n+new\n`).join('');
    expect(splitPiDiff(manyFiles).chunks).toHaveLength(1);
  });

  it('fails instead of returning an empty diff when the diff exceeds its limit', () => {
    expect(() => splitPiDiff(`diff --git a/x b/x\n${'x'.repeat(4 * 1024 * 1024)}`)).toThrow(/3200 KiB/);
  });
});

describe('Pi diff policies', () => {
  const header = 'diff --git a/big.txt b/big.txt\n--- a/big.txt\n+++ b/big.txt\n';
  const hunkHeaders = (diff: string) => diff.split('\n').filter((line) => line.startsWith('@@ '));

  it('cuts at a function boundary, retaining adjacent evidence without granting extra report anchors', () => {
    const start = ['+int first(void) {', ...Array.from({ length: 60 }, (_, i) => `+  value += ${i}; // item`), '+  return value;', '+}'];
    const next = ['+int second(void) {', ...Array.from({ length: 40 }, (_, i) => `+  other += ${i}; // item`), '+  return other;', '+}'];
    const lines = start.concat(next);
    const { chunks } = splitPiDiff(header + `@@ -0,0 +1,${lines.length} @@\n` + lines.join('\n') + '\n', { chunkBytes: 2048 });
    expect(chunks).toHaveLength(2);
    expect(chunks[0].diff.endsWith(start.join('\n') + '\n')).toBe(true);
    expect(chunks[1].diff.endsWith(next.join('\n') + '\n')).toBe(true);
    expect(chunks[0].boundaryContext).toContain('+int second(void)');
    expect(chunks[1].boundaryContext).toContain('+  return value;');
    const anchors = parseChunk(chunks[0].diff).files;
    const issue = { file: 'big.txt', startLine: start.length + 1, description: 'belongs to second piece' };
    const report = { summary: 'test', issues: [issue] };
    expect(() => validatePiReport(report, ['big.txt'], { anchors, deleted: new Set() })).toThrow(/outside the reviewed patch/);
    expect(validatePiReport(report, ['big.txt'], { anchors: parseChunk(chunks[1].diff).files, deleted: new Set() }).issues).toHaveLength(1);
  });

  it('handles 32–62 KiB without splitting by default and respects file and patch caps independently', () => {
    const data = header + '@@ -0,0 +1,800 @@\n' + '+一二三四五六七八九十 一二三四五六七八九十\n'.repeat(800);
    expect(Buffer.byteLength(data)).toBeGreaterThan(32768);
    expect(splitPiDiff(data).chunks.map((part) => part.diff)).toEqual([data]);
    expect(() => splitPiDiff(data, { maxPatchKiB: 48 })).toThrow(/48 KiB/);
    const pieces = splitPiDiff(data, { maxPatchKiB: 50, chunkBytes: 32768, maxChunks: 2 }).chunks;
    expect(pieces).toHaveLength(2);
    expect(() => splitPiDiff(data, { chunkBytes: 32768, maxChunks: 1 })).toThrow(/超过 1 块/);
    for (const part of pieces) expect(Buffer.byteLength(part.diff)).toBeLessThanOrEqual(32768);
  });

  it('honors raised limits above the original 100 chunks and 3200 KiB', () => {
    const file = header + '@@ -0,0 +1,101 @@\n' + ('+' + 'a'.repeat(1800) + '\n').repeat(101);
    expect(() => splitPiDiff(file, { chunkBytes: 2048 })).toThrow(/超过 100 块/);
    expect(splitPiDiff(file, { chunkBytes: 2048, maxChunks: 101 }).chunks).toHaveLength(101);
    const diff = header + '@@ -0,0 +1,3400 @@\n' + ('+' + 'a'.repeat(1000) + '\n').repeat(3400);
    expect(() => splitPiDiff(diff)).toThrow(/3200 KiB/);
    const { chunks } = splitPiDiff(diff, { maxPatchKiB: 4096 });
    expect(chunks.flatMap((piece) => piece.diff.match(/^\+a/gm) ?? [])).toHaveLength(3400);
  });

  it('never copies protected paths or content into boundary excerpts', () => {
    const data = header + '@@ -0,0 +1,300 @@\n' + '+int size = 100;\n'.repeat(300);
    const secret = 'diff --git a/.env b/.env\n--- a/.env\n+++ b/.env\n@@ -0,0 +1 @@\n+PRIVATE_SENTINEL\n';
    const { chunks, skipped } = splitPiDiff(data + secret, { unreviewable: 'skip', chunkBytes: 2048 });
    expect(skipped).toEqual(['.env']);
    expect(chunks.length).toBeGreaterThan(1);
    expect(JSON.stringify(chunks)).not.toMatch(/PRIVATE_SENTINEL|\.env/);
  });

  it('splits an oversized hunk by lines without losing a line or a line number', () => {
    const added = Array.from({ length: 600 }, (_, i) => `+line ${i} value`);
    const whole = `${header}@@ -0,0 +1,600 @@\n${added.join('\n')}\n`;
    expect(() => splitPiDiff(whole, { chunkBytes: 4096, largeHunks: 'fail' })).toThrow(/单个补丁段超过 4 KiB/);
    const { chunks } = splitPiDiff(whole, { chunkBytes: 4096, largeHunks: 'split' });
    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) expect(Buffer.byteLength(chunk.diff)).toBeLessThanOrEqual(4096);
    // Every added line appears once, in order, across the pieces.
    const body = chunks.flatMap((chunk) => chunk.diff.split('\n').filter((line) => /^\+line \d+ value$/.test(line)));
    expect(body).toEqual(added);
    // The new-side ranges are consecutive and cover 1..600 exactly.
    let next = 1;
    for (const [start, count] of chunks.flatMap((chunk) => hunkHeaders(chunk.diff))
      .map((line) => /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@$/.exec(line)!.slice(1).map(Number))) {
      expect(start).toBe(count === 0 ? next - 1 : next);
      next += count;
    }
    expect(next).toBe(601);
    // A later chunk repeats the file header so each piece stands on its own.
    for (const chunk of chunks.slice(1)) expect(chunk.diff.startsWith(header)).toBe(true);
  });

  it('writes a zero-length side in the unified diff convention when splitting', () => {
    const lines = Array.from({ length: 300 }, (_, i) => `+${'y'.repeat(30)}${i}`).join('\n');
    const { chunks } = splitPiDiff(`${header}@@ -0,0 +1,300 @@\n${lines}\n`, { chunkBytes: 2048, largeHunks: 'split' });
    const first = hunkHeaders(chunks[0].diff)[0];
    const second = hunkHeaders(chunks[1].diff)[0];
    expect(first).toMatch(/^@@ -0,0 \+1,\d+ @@$/);
    // The second piece has no old-side lines: it is "after old line 0".
    expect(second).toMatch(/^@@ -0,0 \+\d+,\d+ @@$/);
  });

  it('budgets real git hunks with long function context by rendered byte size', () => {
    const root = tempRoot();
    git(root, 'init', '-b', 'main');
    git(root, 'config', 'user.email', 'test@example.invalid');
    git(root, 'config', 'user.name', 'Test');
    git(root, 'config', 'diff.c.xfuncname', '^int .+\\{$');
    const functionName = 'veryLongFunctionName'.repeat(3);
    const signature = `int ${functionName}(int ${'argument'.repeat(5)}) {`;
    expect(Buffer.byteLength(signature)).toBeGreaterThan(80);
    const source = (version: 'old' | 'new') => [signature,
      ...Array.from({ length: 200 }, (_, i) => `  int ${version}Value${String(i).padStart(3, '0')} = ${version === 'old' ? 0 : 1}; // value`),
      '  return 0;', '}'].join('\n') + '\n';
    writeFileSync(join(root, 'src.c'), source('old'));
    git(root, 'add', 'src.c');
    git(root, 'commit', '-m', 'base');
    writeFileSync(join(root, 'src.c'), source('new'));
    const realDiff = execFileSync('git', ['diff', '--unified=0'], { cwd: root, encoding: 'utf8' });
    expect(realDiff).toMatch(new RegExp(`@@ .*${functionName}`));
    expect(realDiff.split('\n').filter((line) => /^[+-] {2}int (?:old|new)Value/.test(line))).toHaveLength(400);

    for (const chunkBytes of [2048, 4096]) {
      const { chunks } = splitPiDiff(realDiff, { chunkBytes, largeHunks: 'split' });
      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks.every((chunk) => Buffer.byteLength(chunk.diff) <= chunkBytes)).toBe(true);
      const pieces = chunks.map((chunk) => chunk.diff.slice(chunk.diff.indexOf('@@ ')));
      const body = pieces.flatMap((piece) => piece.split('\n').filter((line) => /^[+-] {2}int (?:old|new)Value\d{3}/.test(line)));
      expect(body).toEqual([
        ...Array.from({ length: 200 }, (_, i) => `-  int oldValue${String(i).padStart(3, '0')} = 0; // value`),
        ...Array.from({ length: 200 }, (_, i) => `+  int newValue${String(i).padStart(3, '0')} = 1; // value`),
      ]);
      let oldNext: number | undefined;
      let newNext: number | undefined;
      for (const range of pieces.flatMap((piece) => piece.split('\n').filter((line) => line.startsWith('@@ ')))) {
        const match = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@/.exec(range)!;
        oldNext ??= Number(match[1]) + (Number(match[2]) === 0 ? 1 : 0);
        newNext ??= Number(match[3]) + (Number(match[4]) === 0 ? 1 : 0);
        expect(Number(match[1])).toBe(Number(match[2]) === 0 ? oldNext - 1 : oldNext);
        expect(Number(match[3])).toBe(Number(match[4]) === 0 ? newNext - 1 : newNext);
        oldNext += Number(match[2]);
        newNext += Number(match[4]);
      }
      expect(oldNext).toBe(202);
      expect(newNext).toBe(202);
    }
  });

  it('keeps mixed line endings and no-newline markers with their lines under a UTF-8 byte limit', () => {
    const context = ' 函数'.repeat(15);
    const marker = '\\ No newline at end of file\n';
    const body = ` 旧上下文\r\n-${'旧'.repeat(42)}\n${marker}+${'新'.repeat(42)}\n${marker}`;
    const { chunks } = splitPiDiff(`${header}@@ -99,2 +99,2 @@${context}\n${body}`, { chunkBytes: 350, largeHunks: 'split' });
    expect(chunks.length).toBeGreaterThan(1);
    const bodies = chunks.map(({ diff }) => {
      expect(Buffer.byteLength(diff)).toBeLessThanOrEqual(350);
      expect(diff).toContain(`@@${context}\n`);
      const content = diff.slice(diff.indexOf('\n', header.length) + 1);
      expect(content.startsWith('\\')).toBe(false);
      return content;
    });
    expect(bodies.join('')).toBe(body);
  });

  it('still fails on a single line that cannot fit a chunk', () => {
    const whole = `${header}@@ -0,0 +1 @@\n+${'x'.repeat(5000)}\n`;
    expect(() => splitPiDiff(whole, { chunkBytes: 4096, largeHunks: 'split' })).toThrow(/单个补丁行/);
  });

  it('leaves binary and protected-path files out under the skip policy and lists them', () => {
    const code = 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n';
    const secret = 'diff --git a/.env b/.env\n--- a/.env\n+++ b/.env\n@@ -1 +1 @@\n-A\n+B\n';
    const image = 'diff --git a/logo.png b/logo.png\nindex 111..222 100644\nBinary files a/logo.png and b/logo.png differ\n';
    expect(() => splitPiDiff(code + secret)).toThrow(/敏感文件/);
    expect(() => splitPiDiff(code + image)).toThrow(/二进制/);
    const result = splitPiDiff(code + secret + image, { unreviewable: 'skip' });
    expect(result.files).toEqual(['src/a.ts']);
    expect(result.skipped).toEqual(['.env', 'logo.png']);
    expect(result.chunks).toHaveLength(1);
    expect(result.chunks[0].diff).not.toContain('logo.png');
    expect(() => splitPiDiff(secret + image, { unreviewable: 'skip' })).toThrow(/没有可评审/);
  });

  it('packs to a smaller chunk size for a narrow context window', () => {
    const files = Array.from({ length: 6 }, (_, i) =>
      `diff --git a/f${i}.txt b/f${i}.txt\n--- a/f${i}.txt\n+++ b/f${i}.txt\n@@ -0,0 +1 @@\n+${'z'.repeat(600)}\n`).join('');
    expect(splitPiDiff(files).chunks).toHaveLength(1);
    const { chunks } = splitPiDiff(files, { chunkBytes: 2048 });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(Buffer.byteLength(chunk.diff)).toBeLessThanOrEqual(2048);
  });

  it('reviews a commit on a non-main branch when the repository names that branch', async () => {
    const root = tempRoot();
    const source = join(root, 'feature'); mkdirSync(source);
    git(source, 'init', '-b', 'develop'); git(source, 'config', 'user.email', 'test@example.invalid'); git(source, 'config', 'user.name', 'Test');
    writeFileSync(join(source, 'note.txt'), 'before\n'); git(source, 'add', '.'); git(source, 'commit', '-m', 'root');
    writeFileSync(join(source, 'note.txt'), 'after\n'); git(source, 'commit', '-am', 'change');
    git(source, 'checkout', '-q', '-b', 'feature/x');
    writeFileSync(join(source, 'feature.txt'), 'on the feature branch\n'); git(source, 'add', '.'); git(source, 'commit', '-m', 'feature');
    const ctx = {
      task: { id: 4, repoId: 21, sourceVersion: 1, workspaceSlot: 0, node: git(source, 'rev-parse', 'HEAD'), trigger: 'manual', status: 'running', createdAt: '' },
      auth: { type: 'git', url: source, branch: 'feature/x' }, onSpawn: () => {},
    } as PrepareContext;
    const result = await preparePiReview(join(root, 'data'), ctx);
    expect(result.changedFiles).toEqual(['feature.txt']);
    expect(result.chunks[0].diff).toContain('+on the feature branch');
  });
});
