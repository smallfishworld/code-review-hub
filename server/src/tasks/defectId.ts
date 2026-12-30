/**
 * Human-readable defect ID helpers (`CRH-<id>`).
 *
 * Derived directly from `report_issue.id` (SQLite AUTOINCREMENT primary key),
 * so historical issues automatically have stable IDs without backfilling or
 * altering the review write path.
 */

const DEFECT_ID_RE = /^(?:crh[-\s]?|#)?(\d{1,15})$/i;

export function formatDefectId(id: number): string {
  return `CRH-${id}`;
}

export function parseDefectIdQuery(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = DEFECT_ID_RE.exec(trimmed);
  if (!match) return null;
  const n = Number(match[1]);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}
