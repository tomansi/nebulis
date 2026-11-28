/**
 * "Plan set on the telescope": the shooting schedules stored on the planner's
 * DWARF right now, read from the device (GET dwarf-schedules), with each task's
 * filter, exposure, gain and frame count. One can be loaded back into the
 * planner (Cargar: it becomes the telescope's blocks of its night), and
 * schedules can be deleted, whether Nebulis or the DWARFLAB app made them;
 * one being shot cannot.
 * The send side is DwarfExportModal. Server side: server/lib/dwarfSchedule/.
 */
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, ChevronDown, Download, Loader2, Telescope, Trash2, X, XCircle } from 'lucide-react';
import { Modal } from '../ui/Modal';
import { ApiRequestError } from '../../lib/api/client';
import { useTheme } from '../../hooks/useTheme';
import { formatHm } from '../../lib/timeFormat';
import {
  deleteDwarfDeviceSchedule, listDwarfDeviceSchedules, listDwarfTelescopes, loadDwarfDeviceSchedule,
  type DwarfDeviceSchedule,
} from '../../lib/api/plannedSessions';

/** ScheduleState in server/lib/dwarfSchedule/messages.ts. */
const SHOOTING = 2;

interface DwarfDeviceScheduleModalProps {
  /** The planner's telescope. */
  telescopeId: string;
  timeZone: string;
  onClose: () => void;
  /** After Cargar: the night (YYYY-MM-DD) the schedule was put on. */
  onLoaded: (night: string) => void;
}

export function DwarfDeviceScheduleModal({ telescopeId, timeZone, onClose, onLoaded }: DwarfDeviceScheduleModalProps) {
  const { t, i18n } = useTranslation('planner');
  const { isDark } = useTheme();
  const queryClient = useQueryClient();

  const telescopesQuery = useQuery({ queryKey: ['dwarf-telescopes'], queryFn: listDwarfTelescopes });
  const telescope = (telescopesQuery.data ?? []).find(s => s.id === telescopeId) ?? null;
  const name = telescope?.name ?? '';

  const schedulesQuery = useQuery({
    queryKey: ['dwarf-device-schedules', telescopeId],
    queryFn: () => listDwarfDeviceSchedules(telescopeId),
    enabled: Boolean(telescope?.host),
    retry: false,
    staleTime: 0,
  });
  const schedules = useMemo(
    () => [...(schedulesQuery.data ?? [])].sort((a, b) => a.startTime.localeCompare(b.startTime)),
    [schedulesQuery.data],
  );

  // Every schedule is ticked unless the user unticks it. Borrar acts on the
  // ticked ones except one being shot; Cargar on the ticked one, when only one is.
  const [unticked, setUnticked] = useState<Set<string>>(() => new Set());
  const ticked = schedules.filter(s => !unticked.has(s.scheduleId));
  const selected = ticked.filter(s => s.state !== SHOOTING);
  const toLoad = ticked.length === 1 ? ticked[0] : null;
  const toggle = (id: string) => setUnticked(prev => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const [confirming, setConfirming] = useState<'delete' | 'load' | null>(null);
  const [deletedCount, setDeletedCount] = useState<number | null>(null);

  const errorText = (err: unknown): string => {
    if (err instanceof ApiRequestError) {
      if (err.code === 'DWARF_OCCUPIED') return t('dwarfExport.occupied', { name });
      if (err.code === 'DWARF_UNREACHABLE' || err.code === 'DWARF_TIMEOUT') return t('dwarfExport.connectionError', { name });
      const code = /\[(-?\d+)\]$/.exec(err.message)?.[1];
      if (code) return t(`dwarfExport.deviceCode.${code}`, { name, defaultValue: t('dwarfSchedule.deleteRefused', { name, code }) });
    }
    return err instanceof Error ? err.message : String(err);
  };

  const deleteMut = useMutation({
    // One at a time: the DWARF takes one request per connection.
    mutationFn: async (ids: string[]) => {
      for (const id of ids) await deleteDwarfDeviceSchedule(telescopeId, id);
      return ids.length;
    },
    onMutate: () => setDeletedCount(null),
    onSuccess: n => setDeletedCount(n),
    onSettled: () => {
      setConfirming(null);
      setUnticked(new Set());
      void queryClient.invalidateQueries({ queryKey: ['dwarf-device-schedules', telescopeId] });
      // Deleting clears the blocks' "sent" mark.
      void queryClient.invalidateQueries({ queryKey: ['planned-sessions'] });
    },
  });

  const loadMut = useMutation({
    mutationFn: (scheduleId: string) => loadDwarfDeviceSchedule(telescopeId, scheduleId),
    onSuccess: r => {
      void queryClient.invalidateQueries({ queryKey: ['planned-sessions'] });
      onLoaded(r.night);
    },
    onSettled: () => setConfirming(null),
  });

  const onDelete = () => {
    if (confirming !== 'delete') { setConfirming('delete'); setDeletedCount(null); loadMut.reset(); return; }
    deleteMut.mutate(selected.map(s => s.scheduleId));
  };
  // Loading replaces the telescope's blocks of that night, so it asks first too.
  const onLoad = () => {
    if (!toLoad) return;
    if (confirming !== 'load') { setConfirming('load'); setDeletedCount(null); deleteMut.reset(); return; }
    loadMut.mutate(toLoad.scheduleId);
  };

  const fmtTime = (iso: string | null) => (iso ? formatHm(new Date(iso), timeZone) : '—');
  const fmtDay = (iso: string) => {
    const opts: Intl.DateTimeFormatOptions = { weekday: 'short', day: 'numeric', month: 'short' };
    // An unknown zone name makes Intl throw; fall back to the browser's.
    try {
      return new Intl.DateTimeFormat(i18n.language, { ...opts, timeZone }).format(new Date(iso));
    } catch {
      return new Intl.DateTimeFormat(i18n.language, opts).format(new Date(iso));
    }
  };
  const stateLabel = (s: DwarfDeviceSchedule) => t(`dwarfSchedule.state.${s.state}`, { defaultValue: '' });

  const muted = isDark ? 'text-slate-400' : 'text-slate-500';
  const border = isDark ? 'border-slate-800' : 'border-slate-200';
  const value = `rounded-md border px-2 py-1 text-sm tabular-nums ${isDark ? 'border-slate-800 bg-slate-900/60 text-slate-200' : 'border-slate-200 bg-white text-slate-800'}`;
  const busy = deleteMut.isPending || loadMut.isPending;

  return (
    <Modal
      isOpen
      onClose={onClose}
      title={t('dwarfSchedule.title')}
      className={`flex max-h-[92vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl shadow-2xl ${isDark ? 'bg-slate-950 text-slate-100' : 'bg-slate-50 text-slate-900'}`}
    >
      <div className={`flex items-center gap-3 border-b px-5 py-4 ${border}`}>
        <span className={`inline-flex items-center ${muted}`}>
          <Telescope className="h-5 w-5" />
          <ChevronDown className="-ml-0.5 h-3.5 w-3.5" />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="font-display text-lg font-semibold leading-tight">{t('dwarfSchedule.title')}</h2>
          <p className={`text-xs ${muted}`}>{t('dwarfSchedule.subtitle', { name })}</p>
        </div>
        <button onClick={onClose} className={`rounded-lg p-2 transition ${isDark ? 'hover:bg-slate-800' : 'hover:bg-slate-200'}`} aria-label={t('dwarfExport.close')}>
          <X className="h-5 w-5" />
        </button>
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
        {telescopesQuery.isLoading ? (
          <p className={`text-sm ${muted}`}><Loader2 className="mr-1 inline h-4 w-4 animate-spin" />{t('dwarfExport.loading')}</p>
        ) : !telescope ? (
          <p className="text-sm">{t('dwarfExport.noTelescopes')}</p>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <span className="font-medium">{t('dwarfExport.telescope')}</span>
              <span>{telescope.name} · {telescope.modelLabel}{telescope.host ? ` · ${telescope.host}` : ''}</span>
              {!telescope.host && <span className="text-xs text-amber-500">{t('dwarfExport.noHost')}</span>}
            </div>

            {schedulesQuery.isLoading && (
              <p className={`text-sm ${muted}`}><Loader2 className="mr-1 inline h-4 w-4 animate-spin" />{t('dwarfSchedule.reading', { name })}</p>
            )}
            {schedulesQuery.isError && (
              <p className="flex items-start gap-1 text-sm text-red-500"><XCircle className="mt-0.5 h-4 w-4 shrink-0" />{errorText(schedulesQuery.error)}</p>
            )}
            {schedulesQuery.isSuccess && schedules.length === 0 && (
              <p className="text-sm">{t('dwarfSchedule.empty', { name })}</p>
            )}

            {schedules.map(s => {
              const shooting = s.state === SHOOTING;
              const isTicked = !unticked.has(s.scheduleId);
              const label = stateLabel(s);
              return (
                <div key={s.scheduleId} className={`overflow-hidden rounded-xl border ${border}`}>
                  <div className={`flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-3 py-2 ${border} ${isDark ? 'bg-slate-900/50' : 'bg-slate-100'}`}>
                    {schedules.length > 1 && (
                      <input
                        type="checkbox"
                        checked={isTicked}
                        disabled={busy}
                        onChange={() => { toggle(s.scheduleId); setConfirming(null); }}
                        aria-label={t('dwarfSchedule.select', { name: s.name || s.scheduleId })}
                        className="h-4 w-4 accent-red-600"
                      />
                    )}
                    <span className="text-sm font-medium">{s.name || s.scheduleId}</span>
                    <span className={`text-xs tabular-nums ${muted}`}>
                      {s.startTime ? `${fmtDay(s.startTime)} · ${fmtTime(s.startTime)}–${fmtTime(s.endTime)}` : ''}
                    </span>
                    {label && <span className={`rounded-full px-2 py-0.5 text-[0.6875rem] ${shooting ? 'bg-emerald-600/20 text-emerald-500' : isDark ? 'bg-slate-800 text-slate-300' : 'bg-slate-200 text-slate-600'}`}>{label}</span>}
                    {!s.fromNebulis && <span className={`text-xs ${muted}`}>{t('dwarfSchedule.fromApp')}</span>}
                    {s.locked && <span className="text-xs text-amber-500">{t('dwarfSchedule.locked')}</span>}
                  </div>
                  {s.tasks.length === 0 && <p className={`px-3 py-2.5 text-xs ${muted}`}>{t('dwarfSchedule.noTasks')}</p>}
                  {s.tasks.map((task, k) => (
                    <div key={k} className={`flex flex-wrap items-center gap-x-3 gap-y-2 border-b px-3 py-2.5 last:border-b-0 ${border}`}>
                      <div className="min-w-[9rem] flex-1">
                        <div className="text-sm font-medium">{task.name || '—'}</div>
                        <div className={`text-xs tabular-nums ${muted}`}>
                          {fmtTime(task.startTime)}–{fmtTime(task.endTime)}
                          {task.count != null ? ` · ${t('dwarfExport.frames', { count: task.count })}` : ''}
                        </div>
                      </div>
                      {task.filter && (
                        <span className="flex items-center gap-1.5 text-xs">{t('dwarfExport.filter')}<span className={value}>{task.filter}</span></span>
                      )}
                      <span className="flex items-center gap-1.5 text-xs">{t('dwarfExport.exposure')}<span className={value}>{task.exposureSec != null ? `${task.exposureSec} s` : '—'}</span></span>
                      <span className="flex items-center gap-1.5 text-xs">{t('dwarfExport.gain')}<span className={value}>{task.gain ?? '—'}</span></span>
                    </div>
                  ))}
                  {shooting && <p className="px-3 py-2 text-xs text-amber-500">{t('dwarfSchedule.shootingNoDelete', { name })}</p>}
                </div>
              );
            })}

            <p className={`text-xs ${muted}`}>{t('dwarfSchedule.closeAppHint', { name })}</p>

            {confirming === 'delete' && selected.length > 0 && (
              <p className="flex items-start gap-1 text-sm text-red-500">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                {t('dwarfSchedule.confirmDelete', { count: selected.length, name })}
              </p>
            )}
            {confirming === 'load' && toLoad && (
              <p className="flex items-start gap-1 text-sm text-amber-500">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                {t('dwarfSchedule.confirmLoad', { name, day: toLoad.startTime ? fmtDay(toLoad.startTime) : '' })}
              </p>
            )}
            {loadMut.isError && (
              <p className="flex items-start gap-1 text-sm text-red-500"><XCircle className="mt-0.5 h-4 w-4 shrink-0" />{errorText(loadMut.error)}</p>
            )}
            {deleteMut.isError && (
              <p className="flex items-start gap-1 text-sm text-red-500"><XCircle className="mt-0.5 h-4 w-4 shrink-0" />{errorText(deleteMut.error)}</p>
            )}
            {deletedCount != null && (
              <p className="flex items-start gap-1 text-sm text-emerald-500">
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
                {t('dwarfSchedule.deleted', { count: deletedCount, name })}
              </p>
            )}
          </>
        )}
      </div>

      <div className={`flex items-center justify-end gap-2 border-t px-5 py-3 ${border}`}>
        {schedulesQuery.isFetching && !schedulesQuery.isLoading && <Loader2 className={`h-4 w-4 animate-spin ${muted}`} />}
        <button onClick={onClose} className={`rounded-lg px-3 py-1.5 text-sm ${isDark ? 'hover:bg-slate-800' : 'hover:bg-slate-200'}`}>
          {t('dwarfExport.close')}
        </button>
        <button
          type="button"
          disabled={!toLoad || busy}
          onClick={onLoad}
          title={ticked.length > 1 ? t('dwarfSchedule.loadOne') : t('dwarfSchedule.loadTitle', { name })}
          className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-semibold text-white transition hover:bg-indigo-500 disabled:opacity-40"
        >
          {loadMut.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
          {confirming === 'load' ? t('dwarfSchedule.loadConfirm') : t('dwarfSchedule.load')}
        </button>
        <button
          type="button"
          disabled={selected.length === 0 || busy}
          onClick={onDelete}
          className="inline-flex items-center gap-1.5 rounded-lg bg-red-600 px-3 py-1.5 text-sm font-semibold text-white transition hover:bg-red-500 disabled:opacity-40"
        >
          {deleteMut.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
          {confirming === 'delete' ? t('dwarfSchedule.deleteConfirm') : t('dwarfSchedule.delete')}
        </button>
      </div>
    </Modal>
  );
}
