import { useEffect, useId, useMemo, useRef, useState } from 'react';

export interface MultiSelectOption {
  value: string;
  label: string;
  sublabel?: string;
}

interface MultiSelectProps {
  label: string;
  options: MultiSelectOption[];
  selected: string[];
  onChange: (next: string[]) => void;
  placeholder?: string;
  searchable?: boolean;
  allText?: string;
  clearText?: string;
  emptyText?: string;
}

export function MultiSelect({
  label,
  options,
  selected,
  onChange,
  placeholder = '全部',
  searchable = false,
  allText = '全选',
  clearText = '清空',
  emptyText = '无匹配项',
}: MultiSelectProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const wrapRef = useRef<HTMLDivElement>(null);
  const btnId = useId();
  const listId = useId();

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
        setQuery('');
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        setQuery('');
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter(
      (opt) =>
        opt.label.toLowerCase().includes(q) ||
        opt.value.toLowerCase().includes(q) ||
        (opt.sublabel ?? '').toLowerCase().includes(q)
    );
  }, [options, query]);

  const selectedSet = useMemo(() => new Set(selected), [selected]);

  const summary = useMemo(() => {
    if (selected.length === 0) return placeholder;
    if (selected.length === 1) {
      return options.find((o) => o.value === selected[0])?.label ?? selected[0];
    }
    return `已选 ${selected.length} 项`;
  }, [options, placeholder, selected]);

  const toggle = (value: string) => {
    const next = new Set(selectedSet);
    if (next.has(value)) next.delete(value);
    else next.add(value);
    onChange(Array.from(next));
  };

  return (
    <div className="dash-ms" ref={wrapRef}>
      <span className="dash-ms-label" id={btnId}>
        {label}
      </span>
      <button
        type="button"
        className={`dash-ms-trigger ${selected.length > 0 ? 'has-value' : ''}`}
        aria-labelledby={btnId}
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="dash-ms-text">{summary}</span>
        {selected.length > 0 && <span className="dash-ms-badge">{selected.length}</span>}
        <svg className="dash-ms-chevron" width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
          <path d="M3.5 5.25 7 8.75l3.5-3.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open && (
        <div className="dash-ms-popover" id={listId} role="group" aria-label={label}>
          {searchable && (
            <input
              type="search"
              className="dash-ms-search"
              placeholder={`搜索${label}…`}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              autoFocus
            />
          )}
          <div className="dash-ms-actions">
            <button
              type="button"
              className="link small"
              onClick={() => onChange(filtered.map((o) => o.value))}
              disabled={filtered.length === 0}
            >
              {allText}
            </button>
            <button
              type="button"
              className="link small"
              onClick={() => onChange([])}
              disabled={selected.length === 0}
            >
              {clearText}
            </button>
          </div>
          <div className="dash-ms-list">
            {filtered.length === 0 ? (
              <div className="dash-ms-empty">{emptyText}</div>
            ) : (
              filtered.map((opt) => {
                const checked = selectedSet.has(opt.value);
                return (
                  <label key={opt.value} className={`dash-ms-option ${checked ? 'checked' : ''}`}>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggle(opt.value)}
                    />
                    <span className="dash-ms-opt-label">{opt.label}</span>
                    {opt.sublabel && <span className="dash-ms-opt-sub">{opt.sublabel}</span>}
                  </label>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}
