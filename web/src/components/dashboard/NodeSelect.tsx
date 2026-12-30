import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { api, type DashboardNodeOption } from '../../api/client';

interface NodeSelectProps {
  repoIds: string[];
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  ariaLabel: string;
}

function formatShortNode(node: string, repoType: string): string {
  if (repoType === 'git' || (node.length > 12 && /^[0-9a-f]+$/i.test(node))) {
    return node.slice(0, 10);
  }
  return node;
}

function formatShortDate(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso.slice(0, 10);
  const d = new Date(ms);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${m}-${day}`;
}

/**
 * Editable searchable dropdown for selecting a reviewed commit node
 * (SVN revision or Git SHA) from `/api/dashboard/nodes`.
 */
export function NodeSelect({
  repoIds,
  value,
  onChange,
  placeholder,
  ariaLabel,
}: NodeSelectProps) {
  const [open, setOpen] = useState(false);
  const [inputVal, setInputVal] = useState(value);
  const [options, setOptions] = useState<DashboardNodeOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [hasLoaded, setHasLoaded] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const requestSeq = useRef(0);
  const listId = useId();
  const repoKey = repoIds.join(',');

  // Keep input text synced when parent clears or resets the node value.
  const [syncedValue, setSyncedValue] = useState(value);
  if (syncedValue !== value) {
    setSyncedValue(value);
    setInputVal(value);
  }

  // Clear cached list when repo selection changes so stale nodes never flash.
  const [syncedRepoKey, setSyncedRepoKey] = useState(repoKey);
  if (syncedRepoKey !== repoKey) {
    setSyncedRepoKey(repoKey);
    setOptions([]);
    setHasLoaded(false);
  }

  const fetchNodes = useCallback(
    async (query: string) => {
      const seq = ++requestSeq.current;
      setLoading(true);
      try {
        const p = new URLSearchParams({ limit: '60' });
        if (repoKey) p.set('repoIds', repoKey);
        if (query.trim()) p.set('q', query.trim());
        const res = await api.get<{ items: DashboardNodeOption[] }>(`/api/dashboard/nodes?${p.toString()}`);
        if (seq !== requestSeq.current) return;
        setOptions(Array.isArray(res?.items) ? res.items : []);
        setHasLoaded(true);
      } catch {
        if (seq !== requestSeq.current) return;
        setOptions([]);
        setHasLoaded(true);
      } finally {
        if (seq === requestSeq.current) setLoading(false);
      }
    },
    [repoKey]
  );

  // Outside click / Escape dismissal.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
        if (inputVal.trim() !== value) {
          onChange(inputVal.trim());
        }
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, inputVal, value, onChange]);

  // Debounced fetch while dropdown is open and user types or repos change.
  useEffect(() => {
    if (!open) return;
    const timer = setTimeout(() => {
      void fetchNodes(inputVal);
    }, 180);
    return () => clearTimeout(timer);
  }, [open, inputVal, fetchNodes]);

  const selectOption = (opt: DashboardNodeOption) => {
    setInputVal(opt.node);
    setSyncedValue(opt.node);
    onChange(opt.node);
    setOpen(false);
  };

  const clearValue = () => {
    setInputVal('');
    setSyncedValue('');
    onChange('');
    if (open) void fetchNodes('');
  };

  const showRepoBadge = repoIds.length !== 1;

  return (
    <div className="dash-node-select" ref={wrapRef}>
      <div className={`dash-node-input-wrap ${open ? 'open' : ''} ${value ? 'has-value' : ''}`}>
        <input
          type="text"
          role="combobox"
          aria-label={ariaLabel}
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          placeholder={placeholder}
          value={inputVal}
          onFocus={() => setOpen(true)}
          onChange={(e) => {
            setInputVal(e.target.value);
            if (!open) setOpen(true);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              onChange(inputVal.trim());
              setOpen(false);
            }
          }}
        />
        {inputVal && (
          <button
            type="button"
            className="dash-node-clear"
            aria-label={`清除${ariaLabel}`}
            onClick={clearValue}
          >
            ×
          </button>
        )}
        <button
          type="button"
          className="dash-node-toggle"
          aria-label={`展开${ariaLabel}列表`}
          tabIndex={-1}
          onMouseDown={(e) => {
            e.preventDefault();
            setOpen((prev) => !prev);
          }}
        >
          <svg width="13" height="13" viewBox="0 0 14 14" fill="none" aria-hidden="true">
            <path d="M3.5 5.25 7 8.75l3.5-3.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      </div>

      {open && (
        <div className="dash-node-popover" id={listId} role="listbox" aria-label={ariaLabel}>
          <div className="dash-node-pop-head">
            <span className="small muted">
              {loading ? '检索节点中…' : `已评审节点（${options.length}）`}
            </span>
            {value && (
              <button type="button" className="link small" onClick={clearValue}>
                清除选择
              </button>
            )}
          </div>
          <div className="dash-node-list">
            {!hasLoaded && loading ? (
              <div className="dash-ms-empty">加载中…</div>
            ) : options.length === 0 ? (
              <div className="dash-ms-empty">
                {inputVal.trim() ? '无匹配节点（回车可直接按输入值筛选）' : '暂无已评审节点'}
              </div>
            ) : (
              options.map((opt) => {
                const isSelected = value === opt.node;
                const shortNode = formatShortNode(opt.node, opt.repoType);
                return (
                  <button
                    key={`${opt.repoId}:${opt.node}`}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    className={`dash-node-opt ${isSelected ? 'selected' : ''}`}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => selectOption(opt)}
                  >
                    <div className="dash-node-opt-top">
                      <span className="mono dash-node-code" title={opt.node}>
                        {shortNode}
                      </span>
                      {showRepoBadge && (
                        <span className="dash-node-repo">{opt.repoName}</span>
                      )}
                      <span className="dash-node-meta">
                        {opt.author ? `${opt.author} · ` : ''}
                        {formatShortDate(opt.commitDate)}
                      </span>
                      <span className={`dash-node-count ${opt.issueCount > 0 ? 'has-issues' : ''}`}>
                        {opt.issueCount} 缺陷
                      </span>
                    </div>
                    {opt.commitMessage && (
                      <div className="dash-node-msg" title={opt.commitMessage}>
                        {opt.commitMessage}
                      </div>
                    )}
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}
