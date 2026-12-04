export interface ElectronMusicFolderEntry {
  path: string;
  name: string;
  role: 'music' | 'spots';
}

export interface ElectronDiskStatus {
  isElectron: boolean;
  available: boolean;
  outputDir: string;
  folderName: string;
  exists: boolean;
  customOutputDirs: Record<string, string>;
  musicFolders: Record<string, ElectronMusicFolderEntry>;
}

export interface ElectronScannedFileEntry {
  relativePath: string;
  fileName: string;
  size: number;
  lastModified: number;
}

export function isElectronRuntime(): boolean {
  return typeof navigator !== 'undefined' && /Electron/i.test(navigator.userAgent);
}

export async function getElectronDiskStatus(): Promise<ElectronDiskStatus> {
  if (!isElectronRuntime() || typeof window === 'undefined') {
    return {
      isElectron: false,
      available: false,
      outputDir: '',
      folderName: '',
      exists: false,
      customOutputDirs: {},
      musicFolders: {},
    };
  }
  try {
    const res = await fetch('/__electron-disk/status', {
      method: 'GET',
      cache: 'no-store',
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = (await res.json()) as {
      ok?: boolean;
      isElectron?: boolean;
      outputDir?: string;
      folderName?: string;
      exists?: boolean;
      customOutputDirs?: Record<string, string>;
      musicFolders?: Record<string, ElectronMusicFolderEntry>;
    };
    return {
      isElectron: true,
      available: Boolean(data.ok),
      outputDir: data.outputDir || '',
      folderName: data.folderName || '',
      exists: Boolean(data.exists),
      customOutputDirs: data.customOutputDirs || {},
      musicFolders: data.musicFolders || {},
    };
  } catch {
    return {
      isElectron: true,
      available: false,
      outputDir: '',
      folderName: '',
      exists: false,
      customOutputDirs: {},
      musicFolders: {},
    };
  }
}

export async function pickElectronOutputFolder(options?: {
  scope?: 'global' | 'task' | 'music';
  taskId?: string;
  folderId?: string;
  role?: 'music' | 'spots';
}): Promise<{
  ok: boolean;
  canceled?: boolean;
  folderId?: string;
  outputDir?: string;
  folderName?: string;
  error?: string;
}> {
  if (!isElectronRuntime()) {
    return { ok: false, error: 'Solo disponible en aplicación nativa Windows.' };
  }
  try {
    const res = await fetch('/__electron-disk/pick-folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(options || { scope: 'global' }),
    });
    return (await res.json()) as {
      ok: boolean;
      canceled?: boolean;
      folderId?: string;
      outputDir?: string;
      folderName?: string;
      error?: string;
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'No se pudo abrir el selector nativo de carpeta.',
    };
  }
}

export async function setElectronOutputFolder(
  outputDir: string,
  options?: {
    scope?: 'global' | 'task' | 'music';
    taskId?: string;
    folderId?: string;
    name?: string;
    role?: 'music' | 'spots';
  }
): Promise<{
  ok: boolean;
  outputDir?: string;
  folderName?: string;
  error?: string;
}> {
  if (!isElectronRuntime() || !outputDir.trim()) {
    return { ok: false };
  }
  try {
    const res = await fetch('/__electron-disk/set-folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ outputDir: outputDir.trim(), ...(options || {}) }),
    });
    return (await res.json()) as {
      ok: boolean;
      outputDir?: string;
      folderName?: string;
      error?: string;
    };
  } catch {
    return { ok: false };
  }
}

export async function registerElectronMusicFolder(
  folderId: string,
  dirPath: string,
  name: string,
  role: 'music' | 'spots'
): Promise<boolean> {
  if (!isElectronRuntime() || !folderId || !dirPath.trim()) return false;
  const res = await setElectronOutputFolder(dirPath.trim(), {
    scope: 'music',
    folderId,
    name,
    role,
  });
  return res.ok;
}

export async function scanElectronMusicFolder(dirPath: string): Promise<{
  ok: boolean;
  basePath?: string;
  folderName?: string;
  files?: ElectronScannedFileEntry[];
  error?: string;
}> {
  if (!isElectronRuntime() || !dirPath.trim()) {
    return { ok: false, error: 'Ruta no válida.' };
  }
  try {
    const res = await fetch('/__electron-disk/scan-folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dirPath: dirPath.trim() }),
    });
    return (await res.json()) as {
      ok: boolean;
      basePath?: string;
      folderName?: string;
      files?: ElectronScannedFileEntry[];
      error?: string;
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'No se pudo escanear la carpeta en Windows.',
    };
  }
}

export async function checkElectronFilesExist(
  basePath: string,
  relativePaths: string[]
): Promise<{ ok: boolean; rootExists: boolean; results: Record<string, boolean> }> {
  if (!isElectronRuntime() || !basePath.trim()) {
    return { ok: false, rootExists: false, results: {} };
  }
  try {
    const res = await fetch('/__electron-disk/check-files', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ basePath: basePath.trim(), relativePaths }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as {
      ok: boolean;
      rootExists: boolean;
      results: Record<string, boolean>;
    };
  } catch {
    return { ok: false, rootExists: false, results: {} };
  }
}

export async function fetchElectronTrackFile(
  basePath: string,
  relativePath: string,
  fileName: string,
  folderId?: string
): Promise<File | null> {
  if (!isElectronRuntime() || (!basePath.trim() && !folderId) || !relativePath) {
    return null;
  }
  try {
    const qs = new URLSearchParams({
      rel: relativePath,
      ...(basePath.trim() ? { basePath: basePath.trim() } : {}),
      ...(folderId ? { folderId } : {}),
    });
    const res = await fetch(`/__electron-disk/read-file?${qs.toString()}`, {
      method: 'GET',
      cache: 'no-store',
    });
    if (!res.ok) return null;
    const blob = await res.blob();
    const mtimeHeader = res.headers.get('X-File-Mtime');
    const lastModified = mtimeHeader && Number.isFinite(Number(mtimeHeader))
      ? Number(mtimeHeader)
      : Date.now();
    return new File([blob], fileName || relativePath.split(/[\\/]/).pop() || 'audio.mp3', {
      lastModified,
    });
  } catch {
    return null;
  }
}

export async function writePlaylistViaElectronDisk(
  fileName: string,
  content: string,
  targetDir?: string,
  taskId?: string
): Promise<{
  ok: boolean;
  code?: string;
  filePath?: string;
  folderName?: string;
  error?: string;
}> {
  if (!isElectronRuntime()) {
    return { ok: false, code: 'NOT_ELECTRON' };
  }
  try {
    const res = await fetch('/__electron-disk/write-file', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fileName,
        content,
        targetDir: targetDir || '',
        taskId: taskId || '',
      }),
    });
    return (await res.json()) as {
      ok: boolean;
      code?: string;
      filePath?: string;
      folderName?: string;
      error?: string;
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'No se pudo escribir archivo en disco Windows.',
    };
  }
}
