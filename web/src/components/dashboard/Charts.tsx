import { useEffect, useMemo, useRef, useState } from 'react';
import type { DashboardAuthorRow, DashboardTrendRow } from '../../api/client';

export interface DonutSlice {
  key: string;
  label: string;
  value: number;
  color: string;
}

interface DonutChartProps {
  title: string;
  subtitle?: string;
  slices: DonutSlice[];
  activeKeys?: string[];
  onSliceClick?: (key: string) => void;
  size?: number | string;
  emptyText?: string;
}

function polarToCartesian(cx: number, cy: number, r: number, angleDeg: number) {
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  return {
    x: cx + r * Math.cos(rad),
    y: cy + r * Math.sin(rad),
  };
}

function describeArc(cx: number, cy: number, outerR: number, innerR: number, startAngle: number, endAngle: number): string {
  const oStart = polarToCartesian(cx, cy, outerR, startAngle);
  const oEnd = polarToCartesian(cx, cy, outerR, endAngle);
  const iEnd = polarToCartesian(cx, cy, innerR, endAngle);
  const iStart = polarToCartesian(cx, cy, innerR, startAngle);
  const largeArc = endAngle - startAngle > 180 ? 1 : 0;
  return [
    `M ${oStart.x.toFixed(2)} ${oStart.y.toFixed(2)}`,
    `A ${outerR} ${outerR} 0 ${largeArc} 1 ${oEnd.x.toFixed(2)} ${oEnd.y.toFixed(2)}`,
    `L ${iEnd.x.toFixed(2)} ${iEnd.y.toFixed(2)}`,
    `A ${innerR} ${innerR} 0 ${largeArc} 0 ${iStart.x.toFixed(2)} ${iStart.y.toFixed(2)}`,
    'Z',
  ].join(' ');
}

export function DonutChart({
  title,
  subtitle,
  slices,
  activeKeys = [],
  onSliceClick,
  size = 160,
  emptyText = '暂无数据',
}: DonutChartProps) {
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const total = useMemo(() => slices.reduce((sum, s) => sum + Math.max(0, s.value), 0), [slices]);
  const nonZero = useMemo(() => slices.filter((s) => s.value > 0), [slices]);
  const activeSet = useMemo(() => new Set(activeKeys), [activeKeys]);

  const diameter = typeof size === 'number' ? size : 112;
  const cx = diameter / 2;
  const cy = diameter / 2;
  const outerR = diameter * 0.44;
  const innerR = diameter * 0.28;

  const segments = useMemo(() => {
    if (total === 0) return [];
    let angle = 0;
    return nonZero.map((slice) => {
      const span = (slice.value / total) * 360;
      const start = angle;
      const end = angle + span;
      angle = end;
      return {
        slice,
        start,
        end,
        pct: Math.round((slice.value / total) * 1000) / 10,
      };
    });
  }, [nonZero, total]);

  const hovered = hoveredKey ? segments.find((s) => s.slice.key === hoveredKey) : null;

  return (
    <section className="card dash-chart-card">
      <div className="dash-card-head">
        <div>
          <h3>{title}</h3>
          {subtitle && <p className="small muted">{subtitle}</p>}
        </div>
        {activeKeys.length > 0 && (
          <span className="tag category">已筛选 {activeKeys.length}</span>
        )}
      </div>
      {total === 0 ? (
        <div className="dash-chart-empty">{emptyText}</div>
      ) : (
        <div className="dash-donut-body">
          <div className="dash-donut-svg-wrap" style={{ width: size, height: size }}>
            <svg
              width="100%"
              height="100%"
              viewBox={`0 0 ${diameter} ${diameter}`}
              style={{ display: 'block' }}
              role="img"
              aria-label={title}
            >
              {segments.length === 1 ? (
                <>
                  <path
                    d={describeArc(cx, cy, outerR, innerR, 0, 180)}
                    fill={segments[0].slice.color}
                    style={{ cursor: onSliceClick ? 'pointer' : 'default' }}
                    onMouseEnter={() => setHoveredKey(segments[0].slice.key)}
                    onMouseLeave={() => setHoveredKey(null)}
                    onClick={() => onSliceClick?.(segments[0].slice.key)}
                  />
                  <path
                    d={describeArc(cx, cy, outerR, innerR, 180, 360)}
                    fill={segments[0].slice.color}
                    style={{ cursor: onSliceClick ? 'pointer' : 'default' }}
                    onMouseEnter={() => setHoveredKey(segments[0].slice.key)}
                    onMouseLeave={() => setHoveredKey(null)}
                    onClick={() => onSliceClick?.(segments[0].slice.key)}
                  />
                </>
              ) : (
                segments.map(({ slice, start, end }) => {
                  const isActive = activeSet.size === 0 || activeSet.has(slice.key);
                  const isHover = hoveredKey === slice.key;
                  const gap = end - start > 3 ? 1.2 : 0;
                  return (
                    <path
                      key={slice.key}
                      d={describeArc(
                        cx,
                        cy,
                        isHover ? outerR + 4 : outerR,
                        innerR,
                        start + gap / 2,
                        end - gap / 2
                      )}
                      fill={slice.color}
                      opacity={isActive ? (hoveredKey && !isHover ? 0.65 : 1) : 0.3}
                      style={{
                        cursor: onSliceClick ? 'pointer' : 'default',
                        transition: 'opacity 140ms ease',
                      }}
                      onMouseEnter={() => setHoveredKey(slice.key)}
                      onMouseLeave={() => setHoveredKey(null)}
                      onClick={() => onSliceClick?.(slice.key)}
                    >
                      <title>
                        {slice.label}: {slice.value} ({Math.round((slice.value / total) * 1000) / 10}%)
                      </title>
                    </path>
                  );
                })
              )}
            </svg>
            <div className="dash-donut-center">
              <div className="dash-donut-total">{hovered ? hovered.slice.value : total}</div>
              <div className="dash-donut-label">
                {hovered ? `${hovered.slice.label} · ${hovered.pct}%` : '总缺陷'}
              </div>
            </div>
          </div>
          <ul className="dash-donut-legend">
            {slices.map((slice) => {
              const pct = total > 0 ? Math.round((slice.value / total) * 1000) / 10 : 0;
              const isSelected = activeSet.has(slice.key);
              return (
                <li key={slice.key}>
                  <button
                    type="button"
                    className={`dash-legend-btn ${isSelected ? 'selected' : ''}`}
                    onMouseEnter={() => setHoveredKey(slice.key)}
                    onMouseLeave={() => setHoveredKey(null)}
                    onClick={() => onSliceClick?.(slice.key)}
                    disabled={!onSliceClick}
                  >
                    <span className="dash-legend-dot" style={{ background: slice.color }} />
                    <span className="dash-legend-name">{slice.label}</span>
                    <span className="dash-legend-val">{slice.value}</span>
                    <span className="dash-legend-pct">{pct}%</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
}

interface TrendChartProps {
  title: string;
  subtitle?: string;
  rows: DashboardTrendRow[];
  emptyText?: string;
}

export function TrendChart({
  title,
  subtitle,
  rows,
  emptyText = '所选时间范围内暂无缺陷记录',
}: TrendChartProps) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const hasRows = rows.length > 0;
  const wrap = useRef<HTMLDivElement>(null);
  const [{ width, height }, setSize] = useState({ width: 760, height: 230 });
  useEffect(() => {
    if (!wrap.current) return;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      if (width && height) setSize({ width, height });
    });
    observer.observe(wrap.current);
    return () => observer.disconnect();
  }, [hasRows]);
  const pad = { top: 12, right: 22, bottom: 26, left: 36 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const maxVal = useMemo(
    () => Math.max(4, ...rows.map((r) => Math.max(r.total, r.fixed, r.falsePositive))),
    [rows]
  );

  const xOf = (idx: number) =>
    rows.length <= 1 ? pad.left + plotW / 2 : pad.left + (idx / (rows.length - 1)) * plotW;
  const yOf = (val: number) => pad.top + plotH - (val / maxVal) * plotH;

  const polyline = (getter: (r: DashboardTrendRow) => number) =>
    rows.map((r, i) => `${xOf(i).toFixed(1)},${yOf(getter(r)).toFixed(1)}`).join(' ');

  const totals = polyline(r => r.total);
  const areaPoints = `${xOf(0)},${yOf(0)} ${totals} ${xOf(rows.length - 1)},${yOf(0)}`;

  const yTicks = [0, Math.round(maxVal / 2), maxVal];
  const stepX = Math.max(1, Math.ceil((rows.length - 1) / Math.max(1, Math.floor(plotW / 58))));
  const hitWidth = rows.length > 1 ? plotW / (rows.length - 1) : plotW;
  const hovered = hoverIdx !== null ? rows[hoverIdx] : null;

  return (
    <section className="card dash-chart-card">
      <div className="dash-card-head">
        <div>
          <h3>{title}</h3>
          {subtitle && <p className="small muted">{subtitle}</p>}
        </div>
        <div className="dash-trend-legend">
          <span><i style={{ background: '#38bdf8' }} />新增检出</span>
          <span><i style={{ background: '#34d399' }} />已修复</span>
          <span><i style={{ background: '#fbbf24' }} />误报</span>
        </div>
      </div>
      {rows.length === 0 ? (
        <div className="dash-chart-empty">{emptyText}</div>
      ) : (
        <div className="dash-trend-wrap" ref={wrap}>
          <svg
            viewBox={`0 0 ${width} ${height}`}
            className="dash-trend-svg"
            role="img"
            aria-label={title}
          >
            {yTicks.map((tick) => {
              const y = yOf(tick);
              return (
                <g key={tick}>
                  <line
                    x1={pad.left}
                    y1={y}
                    x2={width - pad.right}
                    y2={y}
                    stroke="currentColor"
                    strokeOpacity="0.1"
                    strokeDasharray="3 4"
                  />
                  <text
                    x={pad.left - 8}
                    y={y + 4}
                    textAnchor="end"
                    fontSize="11"
                    fill="currentColor"
                    opacity="0.6"
                  >
                    {tick}
                  </text>
                </g>
              );
            })}
            <polygon points={areaPoints} fill="#38bdf8" fillOpacity="0.14" />
            <polyline
              fill="none"
              stroke="#38bdf8"
              strokeWidth="2.4"
              strokeLinejoin="round"
              strokeLinecap="round"
              points={totals}
            />
            <polyline
              fill="none"
              stroke="#34d399"
              strokeWidth="2"
              strokeLinejoin="round"
              strokeLinecap="round"
              points={polyline((r) => r.fixed)}
            />
            <polyline
              fill="none"
              stroke="#fbbf24"
              strokeWidth="1.8"
              strokeDasharray="5 4"
              strokeLinejoin="round"
              strokeLinecap="round"
              points={polyline((r) => r.falsePositive)}
            />
            {rows.map((row, idx) => {
              const x = xOf(idx);
              const showLabel = idx === rows.length - 1 || (idx % stepX === 0 && xOf(rows.length - 1) - x >= 45);
              return (
                <g key={row.date}>
                  {hoverIdx === idx && (
                    <line
                      x1={x}
                      y1={pad.top}
                      x2={x}
                      y2={pad.top + plotH}
                      stroke="#38bdf8"
                      strokeOpacity="0.45"
                    />
                  )}
                  <circle
                    cx={x}
                    cy={yOf(row.total)}
                    r={hoverIdx === idx ? 5 : 3}
                    fill="#38bdf8"
                  />
                  <rect
                    x={x - hitWidth / 2}
                    y={pad.top}
                    width={hitWidth}
                    height={plotH}
                    fill="transparent"
                    onMouseEnter={() => setHoverIdx(idx)}
                    onMouseLeave={() => setHoverIdx(null)}
                  />
                  {showLabel && (
                    <text
                      x={x}
                      y={height - 10}
                      textAnchor="middle"
                      fontSize="11"
                      fill="currentColor"
                      opacity="0.65"
                    >
                      {row.date.slice(5)}
                    </text>
                  )}
                </g>
              );
            })}
          </svg>
          {hovered && (
            <div className="dash-trend-tooltip">
              <strong>{hovered.date}</strong>
              <span>检出 {hovered.total}</span>
              <span>待处理 {hovered.pending}</span>
              <span>已修复 {hovered.fixed}</span>
              <span>误报 {hovered.falsePositive}</span>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

interface AuthorStackedBarChartProps {
  title: string;
  subtitle?: string;
  rows: DashboardAuthorRow[];
  selectedAuthors?: string[];
  onAuthorClick?: (author: string) => void;
  onExportPng?: () => void;
  emptyText?: string;
}

const STACK_COLORS = {
  pending: '#f87171',
  fixed: '#34d399',
  falsePositive: '#fbbf24',
  wontFix: '#94a3b8',
};

export function AuthorStackedBarChart({
  title,
  subtitle,
  rows,
  selectedAuthors = [],
  onAuthorClick,
  onExportPng,
  emptyText = '当前筛选下暂无人员缺陷数据',
}: AuthorStackedBarChartProps) {
  const maxIssues = useMemo(() => Math.max(1, ...rows.map((r) => r.issues)), [rows]);
  const selectedSet = useMemo(() => new Set(selectedAuthors), [selectedAuthors]);

  return (
    <section className="card dash-chart-card">
      <div className="dash-card-head">
        <div>
          <h3>{title}</h3>
          {subtitle && <p className="small muted">{subtitle}</p>}
        </div>
        <div className="dash-bar-tools">
          <div className="dash-trend-legend">
            <span><i style={{ background: STACK_COLORS.pending }} />待处理</span>
            <span><i style={{ background: STACK_COLORS.fixed }} />已修复</span>
            <span><i style={{ background: STACK_COLORS.falsePositive }} />误报</span>
            <span><i style={{ background: STACK_COLORS.wontFix }} />不修复</span>
          </div>
          {onExportPng && rows.length > 0 && (
            <button type="button" className="secondary small" onClick={onExportPng}>
              保存柱状图 PNG
            </button>
          )}
        </div>
      </div>
      {rows.length === 0 ? (
        <div className="dash-chart-empty">{emptyText}</div>
      ) : (
        <div className="dash-author-bars">
          {rows.slice(0, 16).map((row) => {
            const widthPct = Math.max(4, (row.issues / maxIssues) * 100);
            const active = selectedSet.size === 0 || selectedSet.has(row.author);
            return (
              <button
                key={row.author}
                type="button"
                className={`dash-bar-row ${selectedSet.has(row.author) ? 'selected' : ''}`}
                style={{ opacity: active ? 1 : 0.45 }}
                onClick={() => onAuthorClick?.(row.author)}
              >
                <span className="dash-bar-author" title={row.author}>
                  {row.author}
                </span>
                <span className="dash-bar-track">
                  <span className="dash-bar-fill" style={{ width: `${widthPct}%` }}>
                    {row.pending > 0 && (
                      <span
                        className="dash-bar-seg"
                        style={{ flexGrow: row.pending, background: STACK_COLORS.pending }}
                        title={`待处理 ${row.pending}`}
                      />
                    )}
                    {row.fixed > 0 && (
                      <span
                        className="dash-bar-seg"
                        style={{ flexGrow: row.fixed, background: STACK_COLORS.fixed }}
                        title={`已修复 ${row.fixed}`}
                      />
                    )}
                    {row.falsePositive > 0 && (
                      <span
                        className="dash-bar-seg"
                        style={{ flexGrow: row.falsePositive, background: STACK_COLORS.falsePositive }}
                        title={`误报 ${row.falsePositive}`}
                      />
                    )}
                    {row.wontFix > 0 && (
                      <span
                        className="dash-bar-seg"
                        style={{ flexGrow: row.wontFix, background: STACK_COLORS.wontFix }}
                        title={`不修复 ${row.wontFix}`}
                      />
                    )}
                  </span>
                </span>
                <span className="dash-bar-meta">
                  <strong>{row.issues}</strong>
                  <span className="muted">
                    待 {row.pending} / 修 {row.fixed}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
}

/** Render a crisp 2x HiDPI stacked bar chart PNG and trigger browser download. */
export function exportAuthorChartPng(
  rows: DashboardAuthorRow[],
  meta: { title: string; scopeText: string; isLight: boolean }
): void {
  const list = rows.slice(0, 20);
  if (list.length === 0) return;

  const dpr = 2;
  const width = 920;
  const headerH = 104;
  const rowH = 38;
  const footerH = 44;
  const height = headerH + list.length * rowH + footerH;

  const canvas = document.createElement('canvas');
  canvas.width = width * dpr;
  canvas.height = height * dpr;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.scale(dpr, dpr);

  const bg = meta.isLight ? '#ffffff' : '#0f151f';
  const border = meta.isLight ? '#dde4ee' : 'rgba(148, 184, 230, 0.18)';
  const fg = meta.isLight ? '#111827' : '#f1f5f9';
  const muted = meta.isLight ? '#606f80' : '#94a3b8';
  const track = meta.isLight ? '#eef2f7' : 'rgba(148, 184, 230, 0.08)';

  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, width, height);
  ctx.strokeStyle = border;
  ctx.lineWidth = 1;
  ctx.strokeRect(0.5, 0.5, width - 1, height - 1);

  ctx.fillStyle = fg;
  ctx.font = 'bold 20px system-ui, "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.fillText(meta.title, 28, 38);

  ctx.fillStyle = muted;
  ctx.font = '13px system-ui, "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.fillText(meta.scopeText, 28, 62);

  // Legend
  const legendItems = [
    { label: '待处理', color: STACK_COLORS.pending },
    { label: '已修复', color: STACK_COLORS.fixed },
    { label: '误报', color: STACK_COLORS.falsePositive },
    { label: '不修复', color: STACK_COLORS.wontFix },
  ];
  let lx = 28;
  for (const item of legendItems) {
    ctx.fillStyle = item.color;
    ctx.fillRect(lx, 76, 12, 12);
    ctx.fillStyle = fg;
    ctx.font = '12px system-ui, "PingFang SC", "Microsoft YaHei", sans-serif';
    ctx.fillText(item.label, lx + 18, 86);
    lx += 76;
  }

  const labelX = 28;
  const barX = 180;
  const barMaxW = 540;
  const maxIssues = Math.max(1, ...list.map((r) => r.issues));

  list.forEach((row, idx) => {
    const y = headerH + idx * rowH;
    const midY = y + 20;

    ctx.fillStyle = fg;
    ctx.font = '13px system-ui, "PingFang SC", "Microsoft YaHei", sans-serif';
    const name = row.author.length > 16 ? `${row.author.slice(0, 15)}…` : row.author;
    ctx.fillText(name, labelX, midY);

    ctx.fillStyle = track;
    ctx.fillRect(barX, y + 6, barMaxW, 20);

    const totalW = Math.max(6, (row.issues / maxIssues) * barMaxW);
    let cursor = barX;
    const parts = [
      { count: row.pending, color: STACK_COLORS.pending },
      { count: row.fixed, color: STACK_COLORS.fixed },
      { count: row.falsePositive, color: STACK_COLORS.falsePositive },
      { count: row.wontFix, color: STACK_COLORS.wontFix },
    ];
    for (const part of parts) {
      if (part.count <= 0) continue;
      const segW = (part.count / row.issues) * totalW;
      ctx.fillStyle = part.color;
      ctx.fillRect(cursor, y + 6, segW, 20);
      cursor += segW;
    }

    ctx.fillStyle = fg;
    ctx.font = 'bold 13px system-ui, "PingFang SC", "Microsoft YaHei", sans-serif';
    ctx.fillText(`${row.issues} 条`, barX + barMaxW + 14, midY);
    ctx.fillStyle = muted;
    ctx.font = '12px system-ui, "PingFang SC", "Microsoft YaHei", sans-serif';
    ctx.fillText(`待 ${row.pending} · 修 ${row.fixed} · 误 ${row.falsePositive}`, barX + barMaxW + 66, midY);
  });

  ctx.fillStyle = muted;
  ctx.font = '12px system-ui, "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.fillText(`code-review-hub · 生成时间 ${new Date().toLocaleString()}`, 28, height - 16);

  const link = document.createElement('a');
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  link.download = `crh-author-defects-${stamp}.png`;
  link.href = canvas.toDataURL('image/png');
  document.body.appendChild(link);
  link.click();
  link.remove();
}
