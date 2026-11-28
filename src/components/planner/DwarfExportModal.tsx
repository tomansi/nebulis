/**
 * "Send the plan to a telescope": the night's blocks assigned to one telescope,
 * as an on-device shooting schedule. Only DWARF models take one.
 *
 * Each block names its telescope (set in the planner). The user picks the
 * telescope here, can assign it the night's unassigned blocks, and sets each
 * block's exposure and gain (saved on the block); the server builds and
 * validates the schedule (preview, no network),
 * and only a schedule with no errors can be sent. A time conflict with another
 * schedule on the device is shown and needs an explicit "Replace".
 * Server side: server/lib/dwarfSchedule/.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { formatHm } from '../../lib/timeFormat';
import { useTranslation } from 'react-i18next';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, Loader2, Send, Telescope, X, XCircle } from 'lucide-react';
import { Modal } from '../ui/Modal';
import { useTheme } from '../../hooks/useTheme';
import {
  listDwarfTelescopes, previewDwarfExport, sendDwarfExport, updatePlannedSession,
  type DwarfExportResult, type DwarfIssue, type DwarfTelescope, type PlannedSession,
} from '../../lib/api/plannedSessions';

interface DwarfExportModalProps {
  /** All the night's blocks, as the timeline shows them; only those
   *  assigned to the chosen telescope are sent. */
  sessions: PlannedSession[];
  /** Observing night, YYYY-MM-DD. */
  night: string;
  timeZone: string;
  onClose: () => void;
}

/** The device filter (VIS / Astro / HO) a block's free-text filter names,
 *  mirroring filterFor() in server/lib/dwarfSchedule/models.ts. Null when it
 *  names none of them (or none is set). */
const FILTER_ALIASES: Record<string, string> = {
  vis: 'VIS', visfilter: 'VIS', uvir: 'VIS', uvircut: 'VIS', ircut: 'VIS',
  astro: 'Astro', astrofilter: 'Astro', irpass: 'Astro',
  ho: 'HO', duoband: 'HO', duobandfilter: 'HO', dualband: 'HO', hao3: 'HO', hoiii: 'HO',
};
const filterKey = (name: string) => name.trim().toLowerCase().replace(/[\s_-]+/g, '');
function deviceFilter(filter: string | null | undefined): string | null {
  const key = filterKey(filter ?? '');
  return key ? FILTER_ALIASES[key] ?? null : null;
}

/** What the block's Filter drop-down shows: one of the telescope's external
 *  filters, a built-in one, or the planner's own text when it is neither. */
function shownFilter(filter: string | null | undefined, telescope: DwarfTelescope | null): string | null {
  if (!filter) return null;
  const ext = telescope?.externalFilters.find(e => filterKey(e) === filterKey(filter));
  return ext ?? deviceFilter(filter) ?? filter;
}

type BlockPatch = Parameters<typeof updatePlannedSession>[1];

/** Values for whatever a block is missing, so every drop-down has a real
 *  value: the last ones used when the telescope has them, else 60 s / gain 60
 *  (or the nearest the model has), and the built-in filter its band suggests. */
function defaultsFor(b: PlannedSession, telescope: DwarfTelescope): BlockPatch {
  const patch: BlockPatch = {};
  const last = readLastSettings();
  if (b.exposureSec == null && telescope.exposures.length) {
    patch.exposureSec = last.exposureSec && telescope.exposures.includes(last.exposureSec)
      ? last.exposureSec
      : telescope.exposures.includes(60) ? 60 : telescope.exposures[telescope.exposures.length - 1];
  }
  if (b.gain == null && telescope.gains.length) {
    patch.gain = last.gain && telescope.gains.includes(last.gain) ? last.gain : telescope.gains.includes(60) ? 60 : telescope.gains[0];
  }
  if (!b.filter && telescope.filters.length) {
    const label = b.filterBand === 'narrowband' && telescope.filters.includes('HO')
      ? 'HO'
      : telescope.filters.includes('Astro') ? 'Astro' : telescope.filters[0];
    patch.filter = label;
    patch.filterBand = label === 'HO' ? 'narrowband' : 'broadband';
  }
  return patch;
}

const LAST_SETTINGS_KEY = 'nebulis.dwarfExport.lastSettings';

function readLastSettings(): { exposureSec?: number; gain?: number } {
  try {
    const raw = localStorage.getItem(LAST_SETTINGS_KEY);
    return raw ? (JSON.parse(raw) as { exposureSec?: number; gain?: number }) : {};
  } catch {
    return {};
  }
}

function writeLastSettings(v: { exposureSec?: number; gain?: number }): void {
  try { localStorage.setItem(LAST_SETTINGS_KEY, JSON.stringify(v)); } catch { /* private mode */ }
}

export function DwarfExportModal({ sessions, night, timeZone, onClose }: DwarfExportModalProps) {
  const { t } = useTranslation('planner');
  const { isDark } = useTheme();
  const queryClient = useQueryClient();

  const telescopesQuery = useQuery({ queryKey: ['dwarf-telescopes'], queryFn: listDwarfTelescopes });
  const telescopes = useMemo(() => telescopesQuery.data ?? [], [telescopesQuery.data]);

  const allBlocks = useMemo(
    () => [...sessions].sort((a, b) => a.startTime.localeCompare(b.startTime)),
    [sessions],
  );

  // The user's pick, else the telescope with the most blocks tonight, else the first one.
  const [chosenTelescopeId, setTelescopeId] = useState<string>('');
  const busiest = useMemo(() => {
    const counts = new Map<string, number>();
    for (const b of allBlocks) {
      if (b.telescopeId && telescopes.some(s => s.id === b.telescopeId)) counts.set(b.telescopeId, (counts.get(b.telescopeId) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  }, [allBlocks, telescopes]);
  const telescopeId = chosenTelescopeId || busiest || telescopes[0]?.id || '';
  const telescope = telescopes.find(s => s.id === telescopeId) ?? null;
  const name = telescope?.name ?? '';

  const blocks = useMemo(() => allBlocks.filter(b => b.telescopeId === telescopeId), [allBlocks, telescopeId]);
  const unassigned = useMemo(() => allBlocks.filter(b => !b.telescopeId), [allBlocks]);
  const otherCount = allBlocks.length - blocks.length - unassigned.length;
  const sessionIds = useMemo(() => blocks.map(b => b.id), [blocks]);

  const [result, setResult] = useState<DwarfExportResult | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);

  // The preview is rebuilt whenever a block or the telescope changes.
  const versionKey = blocks.map(b => `${b.id}:${b.updatedAt}:${b.filter}:${b.exposureSec}:${b.gain}`).join('|');
  const previewQuery = useQuery({
    queryKey: ['dwarf-export-preview', night, telescopeId, versionKey],
    queryFn: () => previewDwarfExport({ night, telescopeId, sessionIds }),
    enabled: Boolean(telescopeId) && sessionIds.length > 0,
  });
  const preview = previewQuery.data ?? null;

  const patchMut = useMutation({
    mutationFn: (vars: { id: number; patch: Parameters<typeof updatePlannedSession>[1] }) =>
      updatePlannedSession(vars.id, vars.patch),
    onSuccess: () => {
      setResult(null);
      void queryClient.invalidateQueries({ queryKey: ['planned-sessions'] });
    },
  });

  const sendMut = useMutation({
    mutationFn: (replace: boolean) => sendDwarfExport({ night, telescopeId, sessionIds, replace }),
    onMutate: () => { setSendError(null); },
    onSuccess: r => {
      setResult(r);
      if (r.status === 'sent') void queryClient.invalidateQueries({ queryKey: ['planned-sessions'] });
    },
    onError: err => setSendError(err instanceof Error ? err.message : String(err)),
  });

  const fmtTime = (iso: string) => formatHm(new Date(iso), timeZone);

  // A block missing a filter, exposure or gain gets one as soon as it is shown
  // for a telescope (once per block and telescope), so no drop-down is empty.
  const { mutate: patchBlock } = patchMut;
  const filled = useRef(new Set<string>());
  useEffect(() => {
    if (!telescope) return;
    for (const b of blocks) {
      const key = `${telescope.id}:${b.id}`;
      if (filled.current.has(key)) continue;
      filled.current.add(key);
      const patch = defaultsFor(b, telescope);
      if (Object.keys(patch).length) patchBlock({ id: b.id, patch });
    }
  }, [blocks, telescope, patchBlock]);

  // HO is the narrowband (dual-band) filter; VIS and Astro are broadband. An
  // external filter keeps the block's band as the planner set it.
  const setFilter = (b: PlannedSession, value: string) => {
    if (telescope?.filters.includes(value)) {
      patchMut.mutate({ id: b.id, patch: { filter: value, filterBand: value === 'HO' ? 'narrowband' : 'broadband' } });
    } else {
      patchMut.mutate({ id: b.id, patch: { filter: value } });
    }
  };
  const filterOptions = [...(telescope?.filters ?? []), ...(telescope?.externalFilters ?? [])];

  const setBlock = (b: PlannedSession, patch: { exposureSec?: number | null; gain?: number | null }) => {
    const last = readLastSettings();
    writeLastSettings({ ...last, ...(patch.exposureSec ? { exposureSec: patch.exposureSec } : {}), ...(patch.gain ? { gain: patch.gain } : {}) });
    patchMut.mutate({ id: b.id, patch });
  };

  const assignUnassigned = () => {
    for (const b of unassigned) patchMut.mutate({ id: b.id, patch: { telescopeId } });
  };

  const issueText = (i: DwarfIssue) => t(`dwarfExport.issue.${i.code}`, {
    name,
    ...(i.data ?? {}),
    allowed: Array.isArray(i.data?.allowed) ? (i.data!.allowed as unknown[]).join(', ') : undefined,
    defaultValue: i.code,
  });
  const issuesFor = (list: DwarfIssue[] | undefined, blockId: number) => (list ?? []).filter(i => i.blockId === blockId);
  const globalIssues = (list: DwarfIssue[] | undefined) => (list ?? []).filter(i => i.blockId === undefined);

  const taskFor = (blockId: number) => preview?.tasks.find(x => x.blockId === blockId) ?? null;
  const sendState = (b: PlannedSession): 'sent' | 'changed' | null => {
    if (!b.dwarfExportHash) return null;
    const task = taskFor(b.id);
    return task && task.hash === b.dwarfExportHash ? 'sent' : 'changed';
  };

  const canSend = Boolean(preview && preview.errors.length === 0 && preview.tasks.length > 0 && telescope?.host) && !sendMut.isPending;
  const muted = isDark ? 'text-slate-400' : 'text-slate-500';
  const border = isDark ? 'border-slate-800' : 'border-slate-200';
  const field = `rounded-md border px-2 py-1 text-sm ${isDark ? 'border-slate-700 bg-slate-900 text-slate-100' : 'border-slate-300 bg-white text-slate-900'}`;

  return (
    <Modal
      isOpen
      onClose={onClose}
      title={t('dwarfExport.title')}
      className={`flex max-h-[92vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl shadow-2xl ${isDark ? 'bg-slate-950 text-slate-100' : 'bg-slate-50 text-slate-900'}`}
    >
      <div className={`flex items-center gap-3 border-b px-5 py-4 ${border}`}>
        <Telescope className={`h-5 w-5 ${muted}`} />
        <div className="min-w-0 flex-1">
          <h2 className="font-display text-lg font-semibold leading-tight">{t('dwarfExport.title')}</h2>
          <p className={`text-xs ${muted}`}>{t('dwarfExport.subtitle', { night, name: name || '—' })}</p>
        </div>
        <button onClick={onClose} className={`rounded-lg p-2 transition ${isDark ? 'hover:bg-slate-800' : 'hover:bg-slate-200'}`} aria-label={t('dwarfExport.close')}>
          <X className="h-5 w-5" />
        </button>
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
        {telescopesQuery.isLoading ? (
          <p className={`text-sm ${muted}`}><Loader2 className="mr-1 inline h-4 w-4 animate-spin" />{t('dwarfExport.loading')}</p>
        ) : telescopes.length === 0 ? (
          <p className="text-sm">{t('dwarfExport.noTelescopes')}</p>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-3">
              <label className="text-sm font-medium" htmlFor="dwarf-export-telescope">{t('dwarfExport.telescope')}</label>
              <select
                id="dwarf-export-telescope"
                className={field}
                value={telescopeId}
                onChange={e => { setTelescopeId(e.target.value); setResult(null); }}
              >
                {telescopes.map(s => (
                  <option key={s.id} value={s.id}>{s.name} · {s.modelLabel}{s.host ? ` · ${s.host}` : ''}</option>
                ))}
              </select>
              {telescope && !telescope.host && <span className="text-xs text-amber-500">{t('dwarfExport.noHost')}</span>}
            </div>
            {telescope && (
              <p className={`text-xs ${muted}`}>
                {telescope.externalFilters.length === 0
                  ? t('dwarfExport.externalNone')
                  : telescope.externalBase
                    ? t('dwarfExport.externalHint', { name, base: telescope.externalBase })
                    : t('dwarfExport.externalHintNoBase')}
              </p>
            )}

            {telescope && !telescope.fieldTested && (
              <p className="flex items-start gap-1 text-xs text-amber-500"><AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />{t('dwarfExport.untested', { model: telescope.modelLabel })}</p>
            )}

            {unassigned.length > 0 && (
              <div className={`rounded-xl border px-3 py-2.5 text-xs ${border}`}>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-amber-500">{t('dwarfExport.unassigned', { count: unassigned.length })}</span>
                  <span className={muted}>{unassigned.map(b => b.objectName).join(', ')}</span>
                  <button
                    type="button"
                    onClick={assignUnassigned}
                    disabled={!telescopeId || patchMut.isPending}
                    className="ml-auto rounded-md bg-indigo-600 px-2.5 py-1 font-semibold text-white hover:bg-indigo-500 disabled:opacity-40"
                  >
                    {t('dwarfExport.assignHere', { count: unassigned.length, name })}
                  </button>
                </div>
              </div>
            )}
            {otherCount > 0 && <p className={`text-xs ${muted}`}>{t('dwarfExport.otherTelescopes', { count: otherCount })}</p>}
            {blocks.length === 0 && <p className="text-sm">{t('dwarfExport.noBlocksHere', { name })}</p>}

            {blocks.length > 0 && <div className={`overflow-hidden rounded-xl border ${border}`}>
              {blocks.map(b => {
                const errs = issuesFor(preview?.errors, b.id);
                const warns = issuesFor(preview?.warnings, b.id);
                const state = sendState(b);
                return (
                  <div key={b.id} className={`border-b px-3 py-2.5 last:border-b-0 ${border}`}>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                      <div className="min-w-[9rem] flex-1">
                        <div className="text-sm font-medium">{b.objectName}</div>
                        <div className={`text-xs tabular-nums ${muted}`}>
                          {fmtTime(b.startTime)}–{fmtTime(b.endTime)}
                          {taskFor(b.id) ? ` · ${t('dwarfExport.frames', { count: taskFor(b.id)!.count })}` : ''}
                        </div>
                      </div>
                      {(filterOptions.length > 0 || b.filter) && (() => {
                        const shown = shownFilter(b.filter, telescope);
                        return (
                          <label className="flex items-center gap-1.5 text-xs">
                            {t('dwarfExport.filter')}
                            <select
                              className={field}
                              value={shown ?? ''}
                              onChange={e => setFilter(b, e.target.value)}
                            >
                              {filterOptions.map(f => <option key={f} value={f}>{f}</option>)}
                              {/* A filter from the planner this telescope does not have: listed so it shows, and can be changed. */}
                              {shown && !filterOptions.includes(shown) && <option value={shown}>{shown}</option>}
                            </select>
                          </label>
                        );
                      })()}
                      <label className="flex items-center gap-1.5 text-xs">
                        {t('dwarfExport.exposure')}
                        <select
                          className={field}
                          value={b.exposureSec ?? ''}
                          onChange={e => setBlock(b, { exposureSec: Number(e.target.value) })}
                        >
                          {(telescope?.exposures ?? []).map(sec => <option key={sec} value={sec}>{sec} s</option>)}
                          {b.exposureSec != null && !(telescope?.exposures ?? []).includes(b.exposureSec) && <option value={b.exposureSec}>{b.exposureSec} s</option>}
                        </select>
                      </label>
                      <label className="flex items-center gap-1.5 text-xs">
                        {t('dwarfExport.gain')}
                        <select
                          className={field}
                          value={b.gain ?? ''}
                          onChange={e => setBlock(b, { gain: Number(e.target.value) })}
                        >
                          {(telescope?.gains ?? []).map(g => <option key={g} value={g}>{g}</option>)}
                          {b.gain != null && !(telescope?.gains ?? []).includes(b.gain) && <option value={b.gain}>{b.gain}</option>}
                        </select>
                      </label>
                      {state === 'sent' && <span className="text-xs text-emerald-500">{t('dwarfExport.sentAt', { time: fmtTime(b.dwarfExportedAt!) })}</span>}
                      {state === 'changed' && <span className="text-xs text-amber-500">{t('dwarfExport.changedSinceSent')}</span>}
                    </div>
                    {errs.map((i, k) => <p key={`e${k}`} className="mt-1 flex items-start gap-1 text-xs text-red-500"><XCircle className="mt-0.5 h-3 w-3 shrink-0" />{issueText(i)}</p>)}
                    {warns.map((i, k) => <p key={`w${k}`} className="mt-1 flex items-start gap-1 text-xs text-amber-500"><AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />{issueText(i)}</p>)}
                  </div>
                );
              })}
            </div>}

            {blocks.length > 0 && [...globalIssues(preview?.errors)].map((i, k) => (
              <p key={`ge${k}`} className="flex items-start gap-1 text-sm text-red-500"><XCircle className="mt-0.5 h-4 w-4 shrink-0" />{issueText(i)}</p>
            ))}

            <p className={`text-xs ${muted}`}>{t('dwarfExport.closeAppHint', { name })}</p>

            {sendError && <p className="flex items-start gap-1 text-sm text-red-500"><XCircle className="mt-0.5 h-4 w-4 shrink-0" />{sendError}</p>}
            {result?.status === 'sent' && (
              <p className="flex items-start gap-1 text-sm text-emerald-500">
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
                {t('dwarfExport.sent', { count: result.preview.tasks.length, name: result.preview.telescope.name })}
              </p>
            )}
            {result?.status === 'conflict' && (
              <div className="space-y-2 text-sm text-amber-500">
                <p className="flex items-start gap-1">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                  {t(result.canReplace ? 'dwarfExport.conflictReplace' : 'dwarfExport.conflictNoReplace', { name, ids: result.conflictScheduleIds.join(', ') })}
                </p>
                {result.canReplace && (
                  <button
                    type="button"
                    onClick={() => sendMut.mutate(true)}
                    className="rounded-md bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-500"
                  >
                    {t('dwarfExport.replace')}
                  </button>
                )}
              </div>
            )}
            {result?.status === 'refused' && (
              <p className="flex items-start gap-1 text-sm text-red-500">
                <XCircle className="mt-0.5 h-4 w-4 shrink-0" />
                {t(`dwarfExport.deviceCode.${result.deviceCode}`, { name, defaultValue: t('dwarfExport.deviceCodeUnknown', { name, code: result.deviceCode }) })}
              </p>
            )}
            {result?.status === 'invalid' && <p className="text-sm text-red-500">{t('dwarfExport.fixErrors')}</p>}
          </>
        )}
      </div>

      <div className={`flex items-center justify-end gap-2 border-t px-5 py-3 ${border}`}>
        {previewQuery.isFetching && <Loader2 className={`h-4 w-4 animate-spin ${muted}`} />}
        <button onClick={onClose} className={`rounded-lg px-3 py-1.5 text-sm ${isDark ? 'hover:bg-slate-800' : 'hover:bg-slate-200'}`}>
          {t('dwarfExport.close')}
        </button>
        <button
          type="button"
          disabled={!canSend}
          onClick={() => sendMut.mutate(false)}
          className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-semibold text-white transition hover:bg-indigo-500 disabled:opacity-40"
        >
          {sendMut.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
          {t('dwarfExport.send')}
        </button>
      </div>
    </Modal>
  );
}
