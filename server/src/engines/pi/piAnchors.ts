import { reportPath } from './piPaths.js';

/**
 * Per-file review anchors for one patch chunk, plus the same chunk rendered
 * with a line number behind every hunk-line marker.
 */
export interface FileAnchors {
  /** Inclusive new-file line ranges covered by the hunks of this chunk. */
  ranges: Array<[number, number]>;
  /** Old line number of each removed line → the new-file line that stands next to it. */
  removed: Map<number, number>;
  /** The file no longer exists at the reviewed node (whole-file deletion). */
  deleted: boolean;
}

export interface ChunkView {
  files: Map<string, FileAnchors>;
  /** The chunk with `N:` inserted after the marker of every hunk line. */
  numbered: string;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const SVN_TARGET = /^(.*?)\s+\(revision /;

/** Unquote a C-quoted Git diff path (handles spaces, `\"`, `\\`, `\t`, and UTF-8 octal escapes). */
export function unquoteGitPath(token: string): string {
  const trimmed = token.trim();
  if (!trimmed.startsWith('"') || !trimmed.endsWith('"') || trimmed.length < 2) return trimmed;
  const inner = trimmed.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch !== '\\' || i + 1 >= inner.length) {
      bytes.push(...Buffer.from(ch, 'utf8'));
      continue;
    }
    const next = inner[i + 1];
    if (next >= '0' && next <= '7') {
      let oct = next;
      let step = 1;
      while (step < 3 && i + 1 + step < inner.length && inner[i + 1 + step] >= '0' && inner[i + 1 + step] <= '7') {
        oct += inner[i + 1 + step];
        step += 1;
      }
      bytes.push(parseInt(oct, 8) & 0xff);
      i += step;
      continue;
    }
    i += 1;
    const map: Record<string, number> = { n: 10, r: 13, t: 9, b: 8, f: 12, '\\': 92, '"': 34 };
    if (next in map) bytes.push(map[next]);
    else bytes.push(...Buffer.from(next, 'utf8'));
  }
  return Buffer.from(bytes).toString('utf8');
}

function stripDiffPrefix(p: string, prefix: 'a/' | 'b/'): string | undefined {
  return p.startsWith(prefix) ? p.slice(2) : undefined;
}

/**
 * Extract the raw repository-relative path from a unified diff file header line
 * (`diff --git ...` including quoted paths with spaces or renames, or `Index: ...`).
 */
export function parseDiffFileHeader(rawLine: string): string | undefined {
  const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
  if (line.startsWith('Index: ')) {
    const svnPath = line.slice('Index: '.length);
    return svnPath || undefined;
  }
  if (!line.startsWith('diff --git ')) return undefined;
  const rest = line.slice('diff --git '.length).trim();

  // Case 1: quoted tokens `"a/..." "b/..."` (or mixed quoted/unquoted)
  if (rest.includes('"')) {
    const tokens: string[] = [];
    let idx = 0;
    while (idx < rest.length && tokens.length < 3) {
      while (idx < rest.length && rest[idx] === ' ') idx += 1;
      if (idx >= rest.length) break;
      if (rest[idx] === '"') {
        let end = idx + 1;
        while (end < rest.length) {
          if (rest[end] === '\\') { end += 2; continue; }
          if (rest[end] === '"') { end += 1; break; }
          end += 1;
        }
        tokens.push(unquoteGitPath(rest.slice(idx, end)));
        idx = end;
      } else {
        let end = rest.indexOf(' ', idx);
        if (end === -1) end = rest.length;
        tokens.push(rest.slice(idx, end));
        idx = end;
      }
    }
    if (tokens.length === 2) {
      const bPath = stripDiffPrefix(tokens[1], 'b/');
      const aPath = stripDiffPrefix(tokens[0], 'a/');
      return bPath ?? aPath;
    }
  }

  // Case 2: unquoted identical path `a/<p> b/<p>` (handles unquoted spaces too!)
  const sameMatch = /^a\/(.+) b\/\1$/.exec(rest);
  if (sameMatch) return sameMatch[1];

  // Case 3: unquoted rename `a/<old> b/<new>`
  const bMarker = rest.indexOf(' b/');
  if (rest.startsWith('a/') && bMarker > 2) {
    return rest.slice(bMarker + 3);
  }
  return undefined;
}

function inRanges(ranges: Array<[number, number]>, line: number): boolean {
  return ranges.some(([start, end]) => line >= start && line <= end);
}

/** Merge overlapping or adjacent ranges so the list stays short and ordered. */
function compress(ranges: Array<[number, number]>): Array<[number, number]> {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const range of sorted) {
    const last = merged.at(-1);
    if (last && range[0] <= last[1] + 1) last[1] = Math.max(last[1], range[1]);
    else merged.push([range[0], range[1]]);
  }
  return merged;
}

export function parseChunk(diff: string): ChunkView {
  const files = new Map<string, FileAnchors>();
  const out: string[] = [];
  let current: FileAnchors | undefined;
  let currentName: string | undefined;
  let hunk:
    | { oldLine: number; newLine: number; oldLeft: number; newLeft: number; newStart: number; newCount: number }
    | undefined;
  const open = (name: string | undefined): FileAnchors | undefined => {
    hunk = undefined;
    if (!name) return undefined;
    currentName = name;
    let anchors = files.get(name);
    if (!anchors) files.set(name, (anchors = { ranges: [], removed: new Map(), deleted: false }));
    return anchors;
  };

  for (const raw of diff.split('\n')) {
    const cr = raw.endsWith('\r');
    const line = cr ? raw.slice(0, -1) : raw;
    let rendered = line;

    const headerPath = parseDiffFileHeader(line);
    const hunkHeader = headerPath !== undefined ? undefined : line.match(HUNK_HEADER);
    if (headerPath !== undefined) {
      current = open(reportPath(headerPath));
    } else if (hunkHeader) {
      if (!current) current = open(currentName);
      const newStart = Number(hunkHeader[3]);
      const newCount = hunkHeader[4] === undefined ? 1 : Number(hunkHeader[4]);
      if (current && newCount > 0) current.ranges.push([newStart, newStart + newCount - 1]);
      hunk = {
        oldLine: Number(hunkHeader[1]),
        newLine: newStart,
        oldLeft: hunkHeader[2] === undefined ? 1 : Number(hunkHeader[2]),
        newLeft: newCount,
        newStart,
        newCount,
      };
    } else if (hunk) {
      const marker = line[0];
      const text = line.slice(1);
      const context = marker === ' ' || (line === '' && hunk.oldLeft > 0 && hunk.newLeft > 0);
      if (marker === '+' && hunk.newLeft > 0) {
        rendered = `+${hunk.newLine}:${text}`;
        hunk.newLine += 1;
        hunk.newLeft -= 1;
      } else if (marker === '-' && hunk.oldLeft > 0) {
        rendered = `-${hunk.oldLine}:${text}`;
        const adjacent = hunk.newLeft > 0
          ? hunk.newLine
          : hunk.newCount > 0
            ? hunk.newLine - 1
            : Math.max(1, hunk.newStart);
        if (current && !current.deleted) current.removed.set(hunk.oldLine, adjacent);
        hunk.oldLine += 1;
        hunk.oldLeft -= 1;
      } else if (context) {
        rendered = ` ${hunk.newLine}:${text}`;
        hunk.oldLine += 1;
        hunk.newLine += 1;
        hunk.oldLeft -= 1;
        hunk.newLeft -= 1;
      }
      if (hunk.oldLeft <= 0 && hunk.newLeft <= 0) hunk = undefined;
    } else if (line.startsWith('+++ ')) {
      const target = unquoteGitPath(line.slice(4));
      if ((target === '/dev/null' || target.endsWith('(nonexistent)')) && current) current.deleted = true;
      else if (!current) {
        const svnTarget = target.match(SVN_TARGET);
        const name = svnTarget ? svnTarget[1] : target.startsWith('b/') ? target.slice(2) : undefined;
        current = open(name === undefined ? undefined : reportPath(name));
      }
    }
    out.push(cr ? `${rendered}\r` : rendered);
  }

  for (const anchors of files.values()) anchors.ranges = compress(anchors.ranges);
  return { files, numbered: out.join('\n') };
}

export type AnchorLine = { ok: true; line: number } | { ok: false; reason: string };

function describe(anchors: FileAnchors): string {
  const shown = anchors.ranges.slice(0, 12).map(([start, end]) => (start === end ? `${start}` : `${start}-${end}`));
  const more = anchors.ranges.length > 12 ? `, … (${anchors.ranges.length} ranges)` : '';
  return `valid new-file lines for this chunk: ${shown.join(', ') || 'none'}${more}`;
}

export function resolveAnchorLine(anchors: FileAnchors, line: number): AnchorLine {
  if (inRanges(anchors.ranges, line)) return { ok: true, line };
  const beside = anchors.removed.get(line);
  if (beside !== undefined) return { ok: true, line: beside };
  return { ok: false, reason: describe(anchors) };
}
