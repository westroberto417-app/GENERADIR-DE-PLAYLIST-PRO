import Dexie, { type Table } from 'dexie';
import {
  DEFAULT_AUTO_CURVE_SCHEDULE,
  type ActivityLogEntry,
  type AppSettings,
  type FolderHandleRecord,
  type GeneratorProfile,
  type LinkedFolder,
  type SavedPlaylist,
  type ScheduledTask,
  type TrackRecord,
  type UsageHistoryEntry,
} from '../types/studio';

export const DEFAULT_SETTINGS: AppSettings = {
  id: 'default',
  antiRepeatHours: 24,
  artistSeparation: 4,
  defaultFormat: 'm3u8',
  defaultPathMode: 'multi-drive',
  storageRootPath: 'D:\\SMART PLAYLIST AI',
  globalFallbackPrefix: 'D:\\SMART PLAYLIST AI\\Biblioteca\\',
  organizeByYear: true,
  organizeByMonth: true,
  organizeByYearMonth: true,
  defaultExportSubfolder: 'Playlists',
  rmsThresholds: {
    verySoftMax: -24,
    softMax: -18,
    mediumMax: -13,
    highMax: -9,
  },
  customGenres: [
    'Pop',
    'Rock',
    'Dance',
    'House',
    'Techno',
    'Disco',
    'Latino',
    'Reggaeton',
    'Tropical',
    'Jazz',
    'Clásicos',
  ],
  genreWeights: {},
  artistVoices: {},
  autoCurveSchedule: DEFAULT_AUTO_CURVE_SCHEDULE,
  desktopBridgeUrl: 'http://127.0.0.1:8765',
  autoBackgroundAnalysis: true,
  defaultAnalysisMode: 'fast-metadata-bpm',
  schedulerOutputFolderName: '',
  schedulerOutputWindowsPath: '',
};

class SmartPlaylistDatabase extends Dexie {
  tracks!: Table<TrackRecord, string>;
  folders!: Table<LinkedFolder, string>;
  folderHandles!: Table<FolderHandleRecord, string>;
  playlists!: Table<SavedPlaylist, string>;
  generatorProfiles!: Table<GeneratorProfile, string>;
  usageHistory!: Table<UsageHistoryEntry, string>;
  schedules!: Table<ScheduledTask, string>;
  activityLogs!: Table<ActivityLogEntry, string>;
  settings!: Table<AppSettings, string>;

  constructor() {
    super('SmartPlaylistAIStudioDB');
    this.version(1).stores({
      tracks: 'id, folderId, genre, artist, decade, analysisStatus, accessible, duplicateKey, isSpotFolder, updatedAt',
      folders: 'id, role, name, lastScannedAt',
      folderHandles: 'folderId',
      playlists: 'id, name, createdAt, updatedAt',
      usageHistory: 'id, trackId, artistNormalized, playlistId, usedAt',
      schedules: 'id, enabled, frequency, time',
      activityLogs: 'id, timestamp, category, level',
      settings: 'id',
    });
    this.version(2).stores({
      tracks: 'id, folderId, genre, artist, decade, analysisStatus, accessible, duplicateKey, isSpotFolder, updatedAt',
      folders: 'id, role, name, lastScannedAt',
      folderHandles: 'folderId',
      playlists: 'id, name, createdAt, updatedAt',
      generatorProfiles: 'id, name, createdAt',
      usageHistory: 'id, trackId, artistNormalized, playlistId, usedAt',
      schedules: 'id, enabled, frequency, time',
      activityLogs: 'id, timestamp, category, level',
      settings: 'id',
    });
  }
}

export const db = new SmartPlaylistDatabase();

// Ephemeral in-memory registry of File objects for the active browser session
export const sessionFileRegistry = new Map<string, File>();

export function normalizeAppSettings(raw?: Partial<AppSettings> | null): AppSettings {
  const src = raw && typeof raw === 'object' ? raw : {};
  const customGenres =
    Array.isArray(src.customGenres) && src.customGenres.length > 0
      ? src.customGenres.map((g) => String(g || '').trim()).filter(Boolean)
      : [...DEFAULT_SETTINGS.customGenres];

  const autoCurveSchedule =
    Array.isArray(src.autoCurveSchedule) && src.autoCurveSchedule.length > 0
      ? src.autoCurveSchedule.map((slot, idx) => ({
          startHour:
            typeof slot?.startHour === 'number' && Number.isFinite(slot.startHour)
              ? Math.max(0, Math.min(23, Math.round(slot.startHour)))
              : DEFAULT_AUTO_CURVE_SCHEDULE[idx % DEFAULT_AUTO_CURVE_SCHEDULE.length].startHour,
          preset:
            slot?.preset ||
            DEFAULT_AUTO_CURVE_SCHEDULE[idx % DEFAULT_AUTO_CURVE_SCHEDULE.length].preset,
        }))
      : DEFAULT_AUTO_CURVE_SCHEDULE.map((s) => ({ ...s }));

  return {
    ...DEFAULT_SETTINGS,
    ...src,
    id: 'default',
    antiRepeatHours:
      typeof src.antiRepeatHours === 'number' && Number.isFinite(src.antiRepeatHours)
        ? src.antiRepeatHours
        : DEFAULT_SETTINGS.antiRepeatHours,
    artistSeparation:
      typeof src.artistSeparation === 'number' && Number.isFinite(src.artistSeparation)
        ? src.artistSeparation
        : DEFAULT_SETTINGS.artistSeparation,
    rmsThresholds: {
      ...DEFAULT_SETTINGS.rmsThresholds,
      ...(src.rmsThresholds && typeof src.rmsThresholds === 'object' ? src.rmsThresholds : {}),
    },
    customGenres: customGenres.length > 0 ? customGenres : [...DEFAULT_SETTINGS.customGenres],
    genreWeights:
      src.genreWeights && typeof src.genreWeights === 'object' && !Array.isArray(src.genreWeights)
        ? { ...src.genreWeights }
        : {},
    artistVoices:
      src.artistVoices && typeof src.artistVoices === 'object' && !Array.isArray(src.artistVoices)
        ? { ...src.artistVoices }
        : {},
    autoCurveSchedule,
  };
}

export async function getSettings(): Promise<AppSettings> {
  const existing = await db.settings.get('default');
  if (existing) {
    return normalizeAppSettings(existing);
  }
  await db.settings.put(DEFAULT_SETTINGS);
  return DEFAULT_SETTINGS;
}

export async function saveSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
  const current = await getSettings();
  const next = normalizeAppSettings({ ...current, ...patch, id: 'default' });
  next.organizeByYearMonth = next.organizeByYear || next.organizeByMonth;
  await db.settings.put(next);
  return next;
}

export async function addActivityLog(
  category: ActivityLogEntry['category'],
  level: ActivityLogEntry['level'],
  title: string,
  detail: string
): Promise<void> {
  await db.activityLogs.add({
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    timestamp: Date.now(),
    category,
    level,
    title,
    detail,
  });
}

export interface StudioBackupPayload {
  schemaVersion: number;
  exportedAt: string;
  app: 'SMART PLAYLIST AI STUDIO';
  data: {
    tracks: TrackRecord[];
    folders: LinkedFolder[];
    playlists: SavedPlaylist[];
    generatorProfiles?: GeneratorProfile[];
    usageHistory: UsageHistoryEntry[];
    schedules: ScheduledTask[];
    activityLogs: ActivityLogEntry[];
    settings: AppSettings;
  };
}

export async function readTextFileSafely(file: File): Promise<string> {
  if (typeof file.text === 'function') {
    try {
      return await file.text();
    } catch {
      // Fallback to FileReader below
    }
  }
  return await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(reader.error || new Error('No se pudo leer el archivo seleccionado.'));
    reader.readAsText(file, 'utf-8');
  });
}

function asArrayOfRecords<T extends Record<string, unknown>>(val: unknown): T[] {
  if (!Array.isArray(val)) return [];
  return val.filter((item): item is T => Boolean(item && typeof item === 'object' && !Array.isArray(item)));
}

export function parseBackupJsonText(rawText: string): StudioBackupPayload {
  const cleaned = String(rawText || '').replace(/^\uFEFF/, '').trim();
  if (!cleaned) {
    throw new Error('El archivo seleccionado está vacío.');
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(cleaned) as Record<string, unknown>;
  } catch {
    throw new Error('El archivo no tiene un formato JSON válido.');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Archivo de respaldo inválido o dañado.');
  }

  const candidateData =
    parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data)
      ? (parsed.data as Record<string, unknown>)
      : parsed;

  const hasKnownSection =
    Array.isArray(candidateData.tracks) ||
    Array.isArray(candidateData.folders) ||
    Array.isArray(candidateData.playlists) ||
    Array.isArray(candidateData.schedules) ||
    Array.isArray(candidateData.generatorProfiles) ||
    Array.isArray(candidateData.usageHistory) ||
    Boolean(candidateData.settings && typeof candidateData.settings === 'object');

  if (!hasKnownSection) {
    throw new Error(
      'Archivo incompatible: selecciona un respaldo .json exportado por SMART PLAYLIST AI STUDIO.'
    );
  }

  const now = Date.now();

  const tracks = asArrayOfRecords<TrackRecord & Record<string, unknown>>(candidateData.tracks).map(
    (t, idx) => ({
      ...t,
      id: typeof t.id === 'string' && t.id ? t.id : `restored_trk_${idx}_${now}`,
      updatedAt: typeof t.updatedAt === 'number' && Number.isFinite(t.updatedAt) ? t.updatedAt : now,
    })
  );

  const folders = asArrayOfRecords<LinkedFolder & Record<string, unknown>>(candidateData.folders).map(
    (f, idx) => ({
      ...f,
      id: typeof f.id === 'string' && f.id ? f.id : `restored_fld_${idx}_${now}`,
      lastScannedAt:
        typeof f.lastScannedAt === 'number' && Number.isFinite(f.lastScannedAt)
          ? f.lastScannedAt
          : now,
    })
  );

  const playlists = asArrayOfRecords<SavedPlaylist & Record<string, unknown>>(
    candidateData.playlists
  ).map((p, idx) => ({
    ...p,
    id: typeof p.id === 'string' && p.id ? p.id : `restored_pl_${idx}_${now}`,
    createdAt: typeof p.createdAt === 'number' && Number.isFinite(p.createdAt) ? p.createdAt : now,
    updatedAt: typeof p.updatedAt === 'number' && Number.isFinite(p.updatedAt) ? p.updatedAt : now,
  }));

  const generatorProfiles = asArrayOfRecords<GeneratorProfile & Record<string, unknown>>(
    candidateData.generatorProfiles
  ).map((gp, idx) => ({
    ...gp,
    id: typeof gp.id === 'string' && gp.id ? gp.id : `restored_gp_${idx}_${now}`,
    createdAt:
      typeof gp.createdAt === 'number' && Number.isFinite(gp.createdAt) ? gp.createdAt : now,
  }));

  const usageHistory = asArrayOfRecords<UsageHistoryEntry & Record<string, unknown>>(
    candidateData.usageHistory
  ).map((u, idx) => ({
    ...u,
    id: typeof u.id === 'string' && u.id ? u.id : `restored_use_${idx}_${now}`,
    usedAt: typeof u.usedAt === 'number' && Number.isFinite(u.usedAt) ? u.usedAt : now,
  }));

  const schedules = asArrayOfRecords<ScheduledTask & Record<string, unknown>>(
    candidateData.schedules
  ).map((s, idx) => ({
    ...s,
    id: typeof s.id === 'string' && s.id ? s.id : `restored_sch_${idx}_${now}`,
  }));

  const activityLogs = asArrayOfRecords<ActivityLogEntry & Record<string, unknown>>(
    candidateData.activityLogs
  ).map((l, idx) => ({
    ...l,
    id: typeof l.id === 'string' && l.id ? l.id : `restored_log_${idx}_${now}`,
    timestamp:
      typeof l.timestamp === 'number' && Number.isFinite(l.timestamp) ? l.timestamp : now,
  }));

  const normalizedSettings = normalizeAppSettings(
    (candidateData.settings as Partial<AppSettings> | undefined) || null
  );

  return {
    schemaVersion: typeof parsed.schemaVersion === 'number' ? parsed.schemaVersion : 2,
    exportedAt: typeof parsed.exportedAt === 'string' ? parsed.exportedAt : new Date().toISOString(),
    app: 'SMART PLAYLIST AI STUDIO',
    data: {
      tracks,
      folders,
      playlists,
      generatorProfiles,
      usageHistory,
      schedules,
      activityLogs,
      settings: normalizedSettings,
    },
  };
}

export async function exportFullBackup(): Promise<StudioBackupPayload> {
  const [tracks, folders, playlists, generatorProfiles, usageHistory, schedules, activityLogs, settings] =
    await Promise.all([
      db.tracks.toArray(),
      db.folders.toArray(),
      db.playlists.toArray(),
      db.generatorProfiles.toArray(),
      db.usageHistory.toArray(),
      db.schedules.toArray(),
      db.activityLogs.toArray(),
      getSettings(),
    ]);

  await addActivityLog(
    'backup',
    'success',
    'Respaldo JSON exportado',
    `${tracks.length} canciones y ${playlists.length} playlists respaldadas.`
  );

  return {
    schemaVersion: 2,
    exportedAt: new Date().toISOString(),
    app: 'SMART PLAYLIST AI STUDIO',
    data: {
      tracks,
      folders,
      playlists,
      generatorProfiles,
      usageHistory,
      schedules,
      activityLogs,
      settings,
    },
  };
}

async function bulkPutChunked<T>(table: Table<T, string>, rows: T[], chunkSize = 1000): Promise<void> {
  for (let i = 0; i < rows.length; i += chunkSize) {
    await table.bulkPut(rows.slice(i, i + chunkSize));
  }
}

export async function importFullBackup(
  payload: StudioBackupPayload
): Promise<{
  tracks: number;
  playlists: number;
  schedules: number;
  folders: number;
  settings: AppSettings;
}> {
  const normalized = parseBackupJsonText(JSON.stringify(payload));
  const {
    tracks,
    folders,
    playlists,
    generatorProfiles = [],
    usageHistory,
    schedules,
    activityLogs,
    settings,
  } = normalized.data;

  await db.transaction(
    'rw',
    [
      db.tracks,
      db.folders,
      db.playlists,
      db.generatorProfiles,
      db.usageHistory,
      db.schedules,
      db.activityLogs,
      db.settings,
    ],
    async () => {
      await db.tracks.clear();
      await db.folders.clear();
      await db.playlists.clear();
      await db.generatorProfiles.clear();
      await db.usageHistory.clear();
      await db.schedules.clear();
      await db.activityLogs.clear();

      if (tracks.length) await bulkPutChunked(db.tracks, tracks);
      if (folders.length) await bulkPutChunked(db.folders, folders);
      if (playlists.length) await bulkPutChunked(db.playlists, playlists);
      if (generatorProfiles.length) await bulkPutChunked(db.generatorProfiles, generatorProfiles);
      if (usageHistory.length) await bulkPutChunked(db.usageHistory, usageHistory);
      if (schedules.length) await bulkPutChunked(db.schedules, schedules);
      if (activityLogs.length) await bulkPutChunked(db.activityLogs, activityLogs);
      await db.settings.put(settings);
    }
  );

  await addActivityLog(
    'backup',
    'success',
    'Respaldo JSON restaurado',
    `Importados ${tracks.length} registros de audio, ${folders.length} carpetas, ${playlists.length} playlists y configuración guardada.`
  );
  return {
    tracks: tracks.length,
    playlists: playlists.length,
    schedules: schedules.length,
    folders: folders.length,
    settings,
  };
}
