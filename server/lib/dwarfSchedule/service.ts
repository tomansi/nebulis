/**
 * Send a night of planned blocks to a DWARF as an on-device shooting schedule.
 *
 *   preview  → build + validate (build.ts), no network
 *   export   → preview, then: set the DWARF's clock, timezone and location from
 *              the active site (the schedule runs on the device's clock, and a
 *              wrong one is refused with -16301), then sync the schedule
 *              (16100), or replace (16105) on a confirmed time conflict
 *   list     → the schedules stored on the device (16102)
 *   delete   → remove one from the device (16108)
 *
 * The protocol is unofficial (DwarfLab spec as implemented by
 * stevejcl/dwarf_python_api); see messages.ts.
 */
import * as PlannedSessions from '../plannedSessions.js';
import { getProfileById, getAllProfiles, type TelescopeProfile } from '../telescopes.js';
import { getTransportsForProfile } from '../telescopeTransports.js';
import { getActiveSite } from '../observingSites.js';
import { getRig } from '../telescopeRig.js';
import { activeSiteTimeZone } from '../siteTimeZone.js';
import { log } from '../logger.js';
import { dwarfModelFor, gainsOf, type DwarfModel } from './models.js';
import { buildSchedule, toScheduleMsg, type BuildResult } from './build.js';
import { DwarfClient, DwarfConnectionError, type WebSocketCtor } from './client.js';
import {
  Cmd, Module, ScheduleErrorCode, ScheduleState, decodeCode, decodeGetAllReply, decodeIdCode, decodeReplaceReply,
  decodeSyncReply, encodeIdPassword, encodeScheduleRequest, encodeSetLocation, encodeSetTime,
  encodeSetTimezone, type ShootingScheduleMsg,
} from './messages.js';

export class DwarfExportError extends Error {
  constructor(
    readonly code: 'not-found' | 'not-dwarf' | 'no-host' | 'unreachable' | 'timeout' | 'device-error',
    message: string,
    readonly deviceCode?: number,
  ) {
    super(message);
    this.name = 'DwarfExportError';
  }
}

/** Test seam: the WebSocket constructor and clock. */
export interface ServiceDeps {
  WebSocketImpl?: WebSocketCtor;
  now?: () => number;
}

/** The device ids that worked, per profile, so later sends skip the wrong guess. */
const workingDeviceId = new Map<string, number>();

export interface DwarfTelescope {
  id: string;
  name: string;
  kind: string;
  modelLabel: string;
  host: string | null;
  exposures: number[];
  gainMin: number;
  gainMax: number;
  gainStep: number;
  /** Every gain the model accepts, for a drop-down. */
  gains: number[];
  /** Built-in filters (VIS / Astro / HO); empty for a model with none. */
  filters: string[];
  /** The owner's external filters for this telescope (its rig filters). */
  externalFilters: string[];
  /** The built-in filter used behind an external one, or null. */
  externalBase: string | null;
  /** False for a model no schedule has been sent to yet. */
  fieldTested: boolean;
}

function hostFor(profile: TelescopeProfile): string | null {
  if (profile.hostname?.trim()) return profile.hostname.trim();
  const t = getTransportsForProfile(profile.id).find(tr => tr.hostname?.trim());
  return t ? t.hostname.trim() : null;
}

function describe(profile: TelescopeProfile, model: DwarfModel): DwarfTelescope {
  return {
    id: profile.id,
    name: profile.name,
    kind: profile.kind,
    modelLabel: model.label,
    host: hostFor(profile),
    exposures: model.exposures.map(e => e.sec),
    gainMin: model.gainMin,
    gainMax: model.gainMax,
    gainStep: model.gainStep,
    gains: gainsOf(model),
    filters: model.filters.map(f => f.label),
    externalFilters: getRig(profile.id).filters,
    externalBase: model.externalBase?.label ?? null,
    fieldTested: model.fieldTested,
  };
}

/** Telescope profiles that can receive a schedule. */
export function listDwarfTelescopes(): DwarfTelescope[] {
  const out: DwarfTelescope[] = [];
  for (const p of getAllProfiles()) {
    if (p.archivedAt) continue;
    const model = dwarfModelFor(p.kind);
    if (model) out.push(describe(p, model));
  }
  return out;
}

function profileAndModel(telescopeId: string): { profile: TelescopeProfile; model: DwarfModel } {
  const profile = getProfileById(telescopeId);
  if (!profile) throw new DwarfExportError('not-found', 'Telescope not found');
  const model = dwarfModelFor(profile.kind);
  if (!model) throw new DwarfExportError('not-dwarf', `${profile.name} is not a DWARF that supports shooting schedules`);
  return { profile, model };
}

export interface PreviewInput {
  night: string;
  telescopeId: string;
  sessionIds: number[];
  focusMode?: 0 | 1;
}

export interface PreviewResult extends BuildResult {
  telescope: DwarfTelescope;
  siteName: string;
}

export function previewExport(input: PreviewInput, deps: ServiceDeps = {}): PreviewResult {
  const { profile, model } = profileAndModel(input.telescopeId);
  const site = getActiveSite();
  const blocks = input.sessionIds
    .map(id => PlannedSessions.getById(id))
    .filter((b): b is PlannedSessions.PlannedSession => b !== undefined);
  const built = buildSchedule({
    night: input.night,
    profileId: profile.id,
    model,
    site: { name: site.name, latitude: site.latitude, longitude: site.longitude, minAlt: site.minAlt },
    blocks,
    externalFilters: getRig(profile.id).filters,
    now: (deps.now ?? Date.now)(),
    focusMode: input.focusMode,
  });
  return { ...built, telescope: describe(profile, model), siteName: site.name };
}

/** UTC offset of `timeZone` at `at`, in hours, rounded to a quarter hour like the device's own client does. */
export function timezoneOffsetHours(timeZone: string, at: Date): number {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(at);
    const get = (t: string) => Number(parts.find(p => p.type === t)?.value);
    const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
    return Math.round(((asUtc - at.getTime()) / 3_600_000) * 4) / 4;
  } catch {
    return 0;
  }
}

async function withClient<T>(host: string, deps: ServiceDeps, fn: (c: DwarfClient) => Promise<T>): Promise<T> {
  let client: DwarfClient;
  try {
    client = await DwarfClient.connect(host, { WebSocketImpl: deps.WebSocketImpl });
  } catch (err) {
    if (err instanceof DwarfConnectionError) {
      throw new DwarfExportError(err.code === 'timeout' ? 'timeout' : 'unreachable', err.message);
    }
    throw err;
  }
  try {
    return await fn(client);
  } catch (err) {
    if (err instanceof DwarfConnectionError) {
      throw new DwarfExportError(err.code === 'timeout' ? 'timeout' : 'unreachable', err.message);
    }
    throw err;
  } finally {
    client.close();
  }
}

/** Set the device clock, timezone and location from the active site. Best-effort per step, logged. */
async function syncClockAndPlace(client: DwarfClient, nowMs: number): Promise<void> {
  const site = getActiveSite();
  const tz = activeSiteTimeZone();
  const steps: Array<[string, number, Buffer]> = [
    ['time', Cmd.SYSTEM_SET_TIME, encodeSetTime(Math.floor(nowMs / 1000), timezoneOffsetHours(tz, new Date(nowMs)))],
    ['timezone', Cmd.SYSTEM_SET_TIME_ZONE, encodeSetTimezone(tz)],
  ];
  if (site.latitude !== null && site.longitude !== null) {
    steps.push(['location', Cmd.SYSTEM_SET_LOCATION, encodeSetLocation({ latitude: site.latitude, longitude: site.longitude, city: site.name })]);
  }
  for (const [what, cmd, data] of steps) {
    try {
      const code = decodeCode(await client.request(Module.SYSTEM, cmd, data, 8000));
      if (code !== 0) log.warn({ what, code }, '[dwarf-schedule] the DWARF refused a clock/location setting');
    } catch (err) {
      log.warn({ what, err: err instanceof Error ? err.message : String(err) }, '[dwarf-schedule] no answer to a clock/location setting');
    }
  }
}

export type ExportResult =
  | { status: 'invalid'; preview: PreviewResult }
  | { status: 'conflict'; preview: PreviewResult; conflictScheduleIds: string[]; canReplace: boolean }
  | { status: 'sent'; preview: PreviewResult; scheduleId: string; deviceId: number; replaced: string[] }
  | { status: 'refused'; preview: PreviewResult; deviceCode: number };

export async function exportToDwarf(
  input: PreviewInput & { replace?: boolean },
  deps: ServiceDeps = {},
): Promise<ExportResult> {
  const preview = previewExport(input, deps);
  if (preview.errors.length > 0) return { status: 'invalid', preview };
  const host = preview.telescope.host;
  if (!host) throw new DwarfExportError('no-host', `${preview.telescope.name} has no IP address or hostname`);
  const { model } = profileAndModel(input.telescopeId);
  const now = deps.now ?? Date.now;

  return withClient(host, deps, async client => {
    await syncClockAndPlace(client, now());

    // The DWARF answers -1 to a sync whose schedule id it already holds
    // (field-tested, V1.5.5.1), so sending again means deleting the stored
    // copy first. Never while it is shooting.
    const stored = decodeGetAllReply(await client.request(Module.SHOOTING_SCHEDULE, Cmd.GET_ALL_SHOOTING_SCHEDULE, Buffer.alloc(0)));
    const previous = stored.code === 0 ? stored.schedules.find(s => s.scheduleId === preview.scheduleId) : undefined;
    if (previous) {
      if (previous.state === ScheduleState.SHOOTING) {
        return { status: 'refused', preview, deviceCode: ScheduleErrorCode.SHOOTING };
      }
      const del = decodeIdCode(await client.request(Module.SHOOTING_SCHEDULE, Cmd.DELETE_SHOOTING_SCHEDULE, encodeIdPassword(preview.scheduleId)));
      log.info({ scheduleId: preview.scheduleId, code: del.code }, '[dwarf-schedule] deleted stored copy before re-sending');
      if (del.code !== 0) return { status: 'refused', preview, deviceCode: del.code };
      PlannedSessions.clearExport(preview.scheduleId);
    }

    const known = workingDeviceId.get(input.telescopeId);
    const candidates = known !== undefined ? [known, ...model.scheduleDeviceIds.filter(d => d !== known)] : model.scheduleDeviceIds;

    for (const deviceId of candidates) {
      const msg: ShootingScheduleMsg = toScheduleMsg(preview, deviceId, Math.floor(now() / 1000));
      const reply = decodeSyncReply(await client.request(Module.SHOOTING_SCHEDULE, Cmd.SYNC_SHOOTING_SCHEDULE, encodeScheduleRequest(msg), 15_000));
      log.info({ scheduleId: msg.scheduleId, deviceId, code: reply.code, conflicts: reply.timeConflictScheduleIds, canReplace: reply.canReplace }, '[dwarf-schedule] sync reply');

      if (reply.code === ScheduleErrorCode.DEVICE_ID_NOT_MATCH) continue;

      const conflict = reply.timeConflictScheduleIds.filter(id => id !== msg.scheduleId);
      if (reply.code === ScheduleErrorCode.TIME_CONFLICT || (reply.code !== 0 && conflict.length > 0)) {
        workingDeviceId.set(input.telescopeId, deviceId);
        if (!input.replace || !reply.canReplace) {
          return { status: 'conflict', preview, conflictScheduleIds: conflict, canReplace: reply.canReplace };
        }
        const rep = decodeReplaceReply(await client.request(Module.SHOOTING_SCHEDULE, Cmd.REPLACE_SHOOTING_SCHEDULE, encodeScheduleRequest(msg), 15_000));
        if (rep.code !== 0) return { status: 'refused', preview, deviceCode: rep.code };
        PlannedSessions.markExported(preview.tasks.map(t => ({ id: t.blockId, hash: t.hash })), input.telescopeId, msg.scheduleId);
        return { status: 'sent', preview, scheduleId: msg.scheduleId, deviceId, replaced: rep.replacedIds };
      }

      if (reply.code !== 0) return { status: 'refused', preview, deviceCode: reply.code };

      workingDeviceId.set(input.telescopeId, deviceId);
      PlannedSessions.markExported(preview.tasks.map(t => ({ id: t.blockId, hash: t.hash })), input.telescopeId, msg.scheduleId);
      return { status: 'sent', preview, scheduleId: msg.scheduleId, deviceId, replaced: [] };
    }
    return { status: 'refused', preview, deviceCode: ScheduleErrorCode.DEVICE_ID_NOT_MATCH };
  });
}

export interface DeviceSchedule {
  scheduleId: string;
  name: string;
  state: number;
  result: number;
  startTime: string;
  endTime: string;
  locked: boolean;
  fromNebulis: boolean;
  tasks: Array<{ name: string; startTime: string | null; endTime: string | null; state: number }>;
}

export async function listDeviceSchedules(telescopeId: string, deps: ServiceDeps = {}): Promise<DeviceSchedule[]> {
  const { profile } = profileAndModel(telescopeId);
  const host = hostFor(profile);
  if (!host) throw new DwarfExportError('no-host', `${profile.name} has no IP address or hostname`);
  return withClient(host, deps, async client => {
    const r = decodeGetAllReply(await client.request(Module.SHOOTING_SCHEDULE, Cmd.GET_ALL_SHOOTING_SCHEDULE, Buffer.alloc(0)));
    if (r.code !== 0) throw new DwarfExportError('device-error', `The DWARF answered ${r.code}`, r.code);
    const iso = (s: number | undefined) => (s ? new Date(s * 1000).toISOString() : null);
    return r.schedules.map(s => ({
      scheduleId: s.scheduleId,
      name: s.scheduleName,
      state: s.state,
      result: s.result ?? 0,
      startTime: iso(s.startTime) ?? '',
      endTime: iso(s.endTime) ?? '',
      locked: s.lock === 1,
      fromNebulis: s.scheduleId.endsWith('.Nebulis'),
      tasks: s.shootingTasks.map(t => {
        let p: { name?: string; startTime?: number; endTime?: number } = {};
        try { p = JSON.parse(t.params) as typeof p; } catch { /* keep empty */ }
        return { name: p.name ?? '', startTime: iso(p.startTime), endTime: iso(p.endTime), state: t.state ?? 0 };
      }),
    }));
  });
}

export async function deleteDeviceSchedule(telescopeId: string, scheduleId: string, deps: ServiceDeps = {}): Promise<void> {
  const { profile } = profileAndModel(telescopeId);
  const host = hostFor(profile);
  if (!host) throw new DwarfExportError('no-host', `${profile.name} has no IP address or hostname`);
  await withClient(host, deps, async client => {
    const r = decodeIdCode(await client.request(Module.SHOOTING_SCHEDULE, Cmd.DELETE_SHOOTING_SCHEDULE, encodeIdPassword(scheduleId)));
    if (r.code !== 0) throw new DwarfExportError('device-error', `The DWARF refused to delete the schedule (${r.code})`, r.code);
  });
  PlannedSessions.clearExport(scheduleId);
}
