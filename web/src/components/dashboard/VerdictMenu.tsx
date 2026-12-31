import { useEffect, useId, useRef, useState } from 'react';
import type { DefectVerdict } from '../../api/client';

type Verdict = Exclude<DefectVerdict, 'pending'>;

const choices: [Verdict, string][] = [
  ['fixed', '已修复'],
  ['wont_fix', '不修复'],
  ['false_positive', '误报'],
];

export function VerdictMenu({ disabled, onSelect }: {
  disabled: boolean;
  onSelect: (value: Verdict) => void;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    const close = () => menu.current?.hidePopover();
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [open]);

  if (!('showPopover' in HTMLElement.prototype)) {
    return (
      <select aria-label="标记为" disabled={disabled} value="" onChange={e => onSelect(e.target.value as Verdict)}>
        <option value="" disabled>标记为</option>
        {choices.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
    );
  }

  // 使用顶层弹出框，避免被表格滚动容器或宽屏对话框裁切。
  return (
    <>
      <button ref={trigger} type="button" className="secondary small" disabled={disabled}
        popoverTarget={id} aria-expanded={open}>
        标记为 ▾
      </button>
      <div ref={menu} id={id} popover="auto" className="dash-verdict-menu" role="group" aria-label="标记为"
        onToggle={e => {
          const shown = e.newState === 'open';
          setOpen(shown);
          if (!shown || !trigger.current) return;
          const box = trigger.current.getBoundingClientRect();
          const panel = e.currentTarget;
          const above = box.bottom + panel.offsetHeight + 12 > window.innerHeight;
          panel.style.top = Math.max(4, above ? box.top - panel.offsetHeight - 5 : box.bottom + 5) + 'px';
          panel.style.left = Math.max(4, Math.min(box.right, window.innerWidth - 8) - panel.offsetWidth) + 'px';
        }}>
        {choices.map(([value, label]) => (
          <button type="button" key={value} disabled={disabled} onClick={() => {
            menu.current?.hidePopover();
            onSelect(value);
          }}>
            <span className={'dash-verdict-' + value} />{label}
          </button>
        ))}
      </div>
    </>
  );
}
