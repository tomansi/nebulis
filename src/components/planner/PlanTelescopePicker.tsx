import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Telescope, ChevronDown, Check } from 'lucide-react';
import { useClickOutside } from '../../hooks/useClickOutside';

export interface PlanTelescopeOption {
  id: string;
  name: string;
  color: string;
}

/**
 * The telescope the planner is planning for, beside the site picker. With
 * several telescope profiles each one has its own plan: the timeline, the
 * night strip and "Plan my night" show and change only that telescope's
 * blocks, and new blocks are assigned to it. Same pill and portaled menu as
 * SitePicker, so the two read as a pair.
 */
export function PlanTelescopePicker({
  isDark,
  telescopes,
  currentId,
  onSelect,
}: {
  isDark: boolean;
  telescopes: PlanTelescopeOption[];
  currentId: string | null;
  onSelect: (id: string) => void;
}) {
  const { t } = useTranslation('planner');
  const [open, setOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<{ top: number; right: number } | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLUListElement | null>(null);
  useClickOutside([wrapRef, menuRef], () => setOpen(false), { closeOnEscape: true });

  // Portaled to <body> like SitePicker's menu, so the hero panel's
  // overflow-hidden cannot clip it; follow the trigger while open.
  useLayoutEffect(() => {
    if (!open) return;
    const updatePosition = () => {
      const rect = wrapRef.current?.getBoundingClientRect();
      if (!rect) return;
      setMenuPos({ top: rect.bottom + 4, right: window.innerWidth - rect.right });
    };
    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [open]);

  const current = telescopes.find(tel => tel.id === currentId) ?? null;

  return (
    <div className="relative" ref={wrapRef}>
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        title={t('planTelescope.switch')}
        aria-label={t('planTelescope.label', { name: current?.name ?? '' })}
        className={`flex items-center gap-1.5 text-sm rounded-full pl-2 pr-2.5 py-1 border transition ${
          isDark
            ? 'bg-slate-800/60 border-slate-700 text-slate-200 hover:bg-slate-800 hover:border-slate-600'
            : 'bg-slate-100 border-slate-200 text-slate-700 hover:bg-slate-200/70 hover:border-slate-300'
        }`}
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        <Telescope className="w-4 h-4 shrink-0" style={{ color: current?.color }} />
        <span className="font-medium">{current?.name ?? '—'}</span>
        <ChevronDown
          className={`w-3.5 h-3.5 transition-transform ${open ? 'rotate-180' : ''} ${isDark ? 'text-slate-400' : 'text-slate-500'}`}
        />
      </button>
      {open && menuPos && createPortal(
        <ul
          ref={menuRef}
          role="listbox"
          style={{ position: 'fixed', top: menuPos.top, right: menuPos.right }}
          className={`z-20 min-w-[15rem] max-h-72 overflow-auto rounded-xl border shadow-lg py-1 ${
            isDark ? 'bg-slate-900 border-slate-700' : 'bg-white border-slate-200'
          }`}
        >
          <li className={`px-3 pt-1.5 pb-1 text-[0.6875rem] font-semibold uppercase tracking-wide ${isDark ? 'text-slate-500' : 'text-slate-400'}`}>
            {t('planTelescope.heading')}
          </li>
          {telescopes.map(tel => (
            <li key={tel.id} role="option" aria-selected={tel.id === currentId}>
              <button
                type="button"
                onClick={() => { onSelect(tel.id); setOpen(false); }}
                className={`w-full text-left px-3 py-2 flex items-center gap-2 text-sm transition-colors ${
                  tel.id === currentId
                    ? isDark ? 'bg-slate-800 text-white' : 'bg-slate-100 text-slate-900'
                    : isDark ? 'text-slate-300 hover:bg-slate-800' : 'text-slate-700 hover:bg-slate-50'
                }`}
              >
                {tel.id === currentId ? <Check className="w-3.5 h-3.5 shrink-0" /> : <span className="w-3.5 shrink-0" />}
                <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: tel.color }} />
                <span>{tel.name}</span>
              </button>
            </li>
          ))}
        </ul>,
        document.body,
      )}
    </div>
  );
}
