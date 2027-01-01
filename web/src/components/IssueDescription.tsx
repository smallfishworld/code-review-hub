import { useMemo, useState, type ReactNode } from 'react';

interface IssueSection {
  label: string;
  body: string;
  kind: 'problem' | 'cause' | 'fix';
}

const SECTION_TAG_MAP: Record<string, { label: string; kind: IssueSection['kind'] }> = {
  '问题': { label: '问题', kind: 'problem' },
  '原因': { label: '原因', kind: 'cause' },
  '影响': { label: '影响', kind: 'cause' },
  '触发': { label: '触发', kind: 'cause' },
  '建议': { label: '建议', kind: 'fix' },
  '修复': { label: '修复', kind: 'fix' },
  '改法': { label: '改法', kind: 'fix' },
  problem: { label: 'Problem', kind: 'problem' },
  cause: { label: 'Cause', kind: 'cause' },
  fix: { label: 'Fix', kind: 'fix' },
};

const COLLAPSE_CHARS = 260;
const COLLAPSE_LINES = 6;
const HEADLINE_SENTENCE_MAX = 80;

/**
 * Match section markers either across multiple lines or inline separated by `；`/`;`.
 * - Full-width Chinese bracket forms (`【问题】`, `【原因】`) may appear anywhere, including compact single-line outputs without separators.
 * - ASCII bracket forms (`[原因]`) require line start, `；`/`;`, or whitespace.
 * - Plain-word forms (`问题：`, `Problem:`) require line start or `；`/`;` to avoid false matches in prose.
 */
const SECTION_MARKER_RE =
  /(?:【(问题|原因|影响|触发|建议|修复|改法)】|(?:^|[\n；;]\s*|\s+)\[(问题|原因|影响|触发|建议|修复|改法)\]|(?:^|[\n；;]\s*)(?:(问题|原因|影响|触发|建议|修复|改法)\s*[：:]|(Problem|Cause|Fix)\s*[:：]))\s*/gi;

function parseStructuredSections(raw: string): IssueSection[] | null {
  const matches = [...raw.matchAll(SECTION_MARKER_RE)];
  if (matches.length < 2) return null;

  const sections: IssueSection[] = [];
  let hasProblem = false;
  for (let i = 0; i < matches.length; i += 1) {
    const m = matches[i];
    const token = (m[1] || m[2] || m[3] || m[4] || '').trim();
    const mapped = SECTION_TAG_MAP[token] ?? SECTION_TAG_MAP[token.toLowerCase()];
    if (!mapped) continue;
    const start = (m.index ?? 0) + m[0].length;
    const end = i + 1 < matches.length ? (matches[i + 1].index ?? raw.length) : raw.length;
    const body = raw.slice(start, end).trim().replace(/[；;]+\s*$/, '').trim();
    if (!body) continue;
    if (mapped.kind === 'problem') hasProblem = true;
    sections.push({ label: mapped.label, kind: mapped.kind, body });
  }
  return hasProblem && sections.length >= 2 ? sections : null;
}

/**
 * Render backtick-wrapped inline code spans safely as React nodes.
 * Unclosed backticks stay plain text; never uses `dangerouslySetInnerHTML`.
 */
function renderInlineCode(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /`([^`\n]+)`/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    nodes.push(
      <code key={`c-${key++}`} className="issue-inline-code">
        {match[1]}
      </code>
    );
    lastIndex = pattern.lastIndex;
  }
  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

function splitFallbackLead(text: string): { lead: string; rest: string } {
  const trimmed = text.trim();
  if (!trimmed) return { lead: '', rest: '' };

  const nlIndex = trimmed.indexOf('\n');
  if (nlIndex > 0) {
    const firstLine = trimmed.slice(0, nlIndex).trim();
    const remaining = trimmed.slice(nlIndex + 1).trim();
    if (firstLine && firstLine.length <= 120 && remaining) {
      return { lead: firstLine, rest: remaining };
    }
  }

  const sentenceMatch = /^([^。！？\n]{6,80}[。！？])\s*([\s\S]+)$/.exec(trimmed);
  if (sentenceMatch) {
    return { lead: sentenceMatch[1].trim(), rest: sentenceMatch[2].trim() };
  }
  return { lead: '', rest: trimmed };
}

function previewText(text: string): string {
  const lines = text.split('\n');
  const slicedLines = lines.length > COLLAPSE_LINES ? lines.slice(0, COLLAPSE_LINES).join('\n') : text;
  if (slicedLines.length <= COLLAPSE_CHARS) return slicedLines;
  return slicedLines.slice(0, COLLAPSE_CHARS).trimEnd() + '…';
}

export function IssueDescription({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);

  const parsed = useMemo(() => {
    const normalized = text.replace(/\r\n/g, '\n').trim();
    if (!normalized) return { mode: 'empty' as const };
    const sections = parseStructuredSections(normalized);
    if (sections) {
      const headline = sections.find((s) => s.kind === 'problem');
      const details = sections.filter((s) => s !== headline);
      return { mode: 'structured' as const, headline, details };
    }
    const { lead, rest } = splitFallbackLead(normalized);
    const shouldCollapse =
      rest.length > COLLAPSE_CHARS || rest.split('\n').length > COLLAPSE_LINES;
    const isLongLeadOnly = !lead && normalized.length > HEADLINE_SENTENCE_MAX;
    return {
      mode: 'fallback' as const,
      lead,
      rest: isLongLeadOnly ? normalized : rest,
      shouldCollapse,
    };
  }, [text]);

  if (parsed.mode === 'empty') {
    return <span className="muted">—</span>;
  }

  if (parsed.mode === 'structured') {
    return (
      <div className="issue-desc">
        {parsed.headline && (
          <div className="issue-headline">{renderInlineCode(parsed.headline.body)}</div>
        )}
        {parsed.details.length > 0 && (
          <div className="issue-detail-list">
            {parsed.details.map((item, idx) => (
              <div className="issue-detail-row" key={`${item.kind}-${idx}`}>
                <span className={`issue-field-tag issue-field-${item.kind}`}>{item.label}</span>
                <span className="issue-detail-body prewrap">{renderInlineCode(item.body)}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

  const displayBody = parsed.shouldCollapse && !expanded ? previewText(parsed.rest) : parsed.rest;
  return (
    <div className="issue-desc">
      {parsed.lead && <div className="issue-headline">{renderInlineCode(parsed.lead)}</div>}
      {displayBody && (
        <div className="issue-fallback-body prewrap">{renderInlineCode(displayBody)}</div>
      )}
      {parsed.shouldCollapse && (
        <button
          type="button"
          className="link small issue-expand-btn"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? '收起' : '展开全文'}
        </button>
      )}
    </div>
  );
}
