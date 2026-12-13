import { reportPath } from './piPaths.js';

/**
 * Per-file review anchors for one patch chunk, plus the same chunk rendered
 * with a line number behind every hunk-line marker.
 *
 * Added and context lines carry their new-file line number, removed lines
 * carry the old one. Models copy these numbers instead of counting diff lines,
 * which they do unreliably.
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

const GIT_HEADER = /^diff --git a\/(.+) b\/\1$/;
const SVN_HEADER = /^Index: (.+)$/;
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const SVN_TARGET = /^(.*?)\s+\(revision /;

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
  // `current` is the file whose hunks are being read. Hunk state is dropped at
  // every file header so a chunk that repeats the header for each file is safe.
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

    // Line-pattern matching only; nothing here runs a command.
    const git = line.match(GIT_HEADER);
    const svn = git ? undefined : line.match(SVN_HEADER);
    const hunkHeader = git || svn ? undefined : line.match(HUNK_HEADER);
    if (git || svn) {
      current = open(reportPath((git ?? svn)![1]));
    } else if (hunkHeader) {
      // Fall back to the `+++` name for patches without a file header.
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
      // Some tools strip the leading space of an empty context line.
      const context = marker === ' ' || (line === '' && hunk.oldLeft > 0 && hunk.newLeft > 0);
      if (marker === '+' && hunk.newLeft > 0) {
        rendered = `+${hunk.newLine}:${text}`;
        hunk.newLine += 1;
        hunk.newLeft -= 1;
      } else if (marker === '-' && hunk.oldLeft > 0) {
        rendered = `-${hunk.oldLine}:${text}`;
        // The deletion points at the new-file line that follows it, or at the
        // last line of the hunk when nothing follows, or at the line before a
        // deletion-only hunk (the first remaining line at the top of a file).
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
      // Anything else ("\ No newline at end of file", a property diff) leaves the line as is.
      if (hunk.oldLeft <= 0 && hunk.newLeft <= 0) hunk = undefined;
    } else if (line.startsWith('+++ ')) {
      const target = line.slice(4);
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

/**
 * Map a reported line to a new-file line of this chunk. A line that names a
 * removed line (by its old number) is moved to the new-file line beside it.
 */
export function resolveAnchorLine(anchors: FileAnchors, line: number): AnchorLine {
  if (inRanges(anchors.ranges, line)) return { ok: true, line };
  const beside = anchors.removed.get(line);
  if (beside !== undefined) return { ok: true, line: beside };
  return { ok: false, reason: describe(anchors) };
}
