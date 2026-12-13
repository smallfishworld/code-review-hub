import { describe, expect, it } from 'vitest';
import { parseChunk, resolveAnchorLine } from './piAnchors.js';

const header = ['diff --git a/src/a.ts b/src/a.ts', 'index 123..456 100644', '--- a/src/a.ts', '+++ b/src/a.ts'];

describe('Pi patch anchors', () => {
  it('numbers new-file lines and remembers removed ones for a Git hunk', () => {
    const diff = [...header, '@@ -10,4 +10,3 @@ class A:',
      ' def one()', '-        validate()', '-        save()', '+    skip()', ' def two()', ''].join('\n');
    const view = parseChunk(diff);
    expect(view.files.get('src/a.ts')).toMatchObject({ ranges: [[10, 12]], deleted: false });
    expect([...view.files.get('src/a.ts')!.removed]).toEqual([[11, 11], [12, 11]]);
    // The diff marker stays in column 0; the line number replaces nothing else.
    expect(view.numbered).toBe([...header, '@@ -10,4 +10,3 @@ class A:',
      ' 10:def one()', '-11:        validate()', '-12:        save()', '+11:    skip()', ' 12:def two()', ''].join('\n'));
  });

  it('reads the SVN format, including a tab before the revision marker', () => {
    const diff = ['Index: src/a.ts', '===', '--- src/a.ts\t(revision 1)', '+++ src/a.ts\t(working copy)',
      '@@ -1 +1 @@', '-old', '+new', ''].join('\n');
    const view = parseChunk(diff);
    expect(view.files.get('src/a.ts')?.ranges).toEqual([[1, 1]]);
    expect(view.numbered).toContain('+1:new');
    expect(view.numbered).toContain('-1:old');
  });

  it('keeps anchors separate when a later chunk repeats the file header', () => {
    const first = parseChunk([...header, '@@ -1,2 +1,2 @@', ' a', '-b', '+c', ''].join('\n'));
    const second = parseChunk([...header, '@@ -40 +41 @@', ' d', '+e', ''].join('\n'));
    expect(first.files.get('src/a.ts')?.ranges).toEqual([[1, 2]]);
    expect(second.files.get('src/a.ts')?.ranges).toEqual([[41, 41]]);
    expect(second.files.get('src/a.ts')?.removed.size).toBe(0);
  });

  it('points removed lines at the following new line, the last hunk line, or the line before', () => {
    const removed = (hunk: string[], body: string[]) => [...parseChunk([...header, ...hunk, ...body].join('\n'))
      .files.get('src/a.ts')!.removed];
    // Deletion at the end of a mixed hunk: nothing follows inside the hunk.
    expect(removed(['@@ -10,3 +10,2 @@'], [' a', ' b', '-z'])).toEqual([[12, 11]]);
    // Deletion-only hunk in the middle of a file: the line before it.
    expect(removed(['@@ -5,3 +4,0 @@'], ['-a', '-b', '-c'])).toEqual([[5, 4], [6, 4], [7, 4]]);
    // Deletion-only hunk at the top of a file: the first remaining line.
    expect(removed(['@@ -1,2 +0,0 @@'], ['-a', '-b'])).toEqual([[1, 1], [2, 1]]);
  });

  it('marks whole-file deletions and gives them no line anchors', () => {
    const git = parseChunk(['diff --git a/old.py b/old.py', 'deleted file mode 100644', '--- a/old.py', '+++ /dev/null',
      '@@ -1,2 +0,0 @@', '-a', '-b', ''].join('\n'));
    expect(git.files.get('old.py')).toMatchObject({ ranges: [], deleted: true, removed: new Map() });
    const svn = parseChunk(['Index: old.py', '--- old.py\t(revision 3)', '+++ old.py\t(nonexistent)',
      '@@ -1,2 +0,0 @@', '-a', '-b', ''].join('\n'));
    expect(svn.files.get('old.py')).toMatchObject({ ranges: [], deleted: true });
  });

  it('preserves CRLF endings and passes non-hunk lines through unchanged', () => {
    const diff = [...header, '@@ -1,2 +1,2 @@', ' a', '-b', '\\ No newline at end of file', '+c', ''].join('\r\n');
    const view = parseChunk(diff);
    expect(view.numbered).toContain(' 1:a\r\n-2:b\r\n\\ No newline at end of file\r\n+2:c');
    expect(view.numbered.endsWith('\r\n')).toBe(true);
  });

  it('falls back to the +++ name, skips unsafe paths and tolerates sections without hunks', () => {
    const synthetic = parseChunk('--- /dev/null\n+++ b/example.txt\n@@ -0,0 +1 @@\n+hello\n');
    expect(synthetic.files.get('example.txt')?.ranges).toEqual([[1, 1]]);
    expect(synthetic.numbered).toBe('--- /dev/null\n+++ b/example.txt\n@@ -0,0 +1 @@\n+1:hello\n');
    expect(parseChunk('diff --git a/.env b/.env\n--- a/.env\n+++ b/.env\n@@ -1 +1 @@\n-a\n+b\n').files.size).toBe(0);
    const modeOnly = parseChunk('diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n');
    expect(modeOnly.files.get('run.sh')).toMatchObject({ ranges: [], deleted: false });
    expect(parseChunk('+first').files.size).toBe(0);
  });

  it('merges adjacent ranges and treats stripped empty context lines as context', () => {
    const view = parseChunk([...header, '@@ -1,2 +1,2 @@', ' a', '', '@@ -3 +3 @@', ' b', ''].join('\n'));
    expect(view.files.get('src/a.ts')?.ranges).toEqual([[1, 3]]);
    expect(view.numbered).toContain(' 2:');
  });
});

describe('Pi anchor resolution', () => {
  const anchors = parseChunk([...header, '@@ -10,4 +10,3 @@', ' a', '-b', '-c', '+d', ' e', '',
    '@@ -30,2 +29,0 @@', '-f', '-g', ''].join('\n')).files.get('src/a.ts')!;

  it('accepts lines inside a hunk and moves a removed line number next to it', () => {
    expect(resolveAnchorLine(anchors, 12)).toEqual({ ok: true, line: 12 });
    expect(resolveAnchorLine(anchors, 11)).toEqual({ ok: true, line: 11 });
    // Old line 30 was removed by a deletion-only hunk after new line 29.
    expect(resolveAnchorLine(anchors, 31)).toEqual({ ok: true, line: 29 });
  });

  it('explains the valid lines when a reported line is outside every hunk', () => {
    const result = resolveAnchorLine(anchors, 5000);
    expect(result.ok).toBe(false);
    expect(result.ok ? '' : result.reason).toBe('valid new-file lines for this chunk: 10-12');
  });
});
