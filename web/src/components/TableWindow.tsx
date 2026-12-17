import type { ReactNode } from 'react';

/** Arrow keys and Page Down must work even on read-only tables without links. */
export function TableWindow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="table-wrap" tabIndex={0} role="region" aria-label={label}>
      {children}
    </div>
  );
}
