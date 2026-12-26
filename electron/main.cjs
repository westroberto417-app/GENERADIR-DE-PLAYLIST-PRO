const { app, BrowserWindow, Menu, dialog, powerSaveBlocker, session, shell } = require('electron');
const http = require('http');
const fs = require('fs');
const path = require('path');

const APP_PORT = 45820;
const DIST_DIR = path.join(__dirname, '..', 'dist');
const CONFIG_FILE = () => path.join(app.getPath('userData'), 'electron-disk-config.json');

const AUDIO_EXTENSIONS = new Set(['.mp3', '.flac', '.wav', '.m4a', '.aac', '.ogg', '.wma', '.opus']);

// Prevent Chromium/Windows from suspending Web Workers & timers when minimized or monitor sleeps
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

let mainWindow = null;
let localServer = null;
let activePort = APP_PORT;
let powerBlockerId = null;

function readDiskConfig() {
  const fallback = { outputDir: '', customOutputDirs: {}, musicFolders: {} };
  try {
    const cfgPath = CONFIG_FILE();
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        return {
          outputDir: typeof parsed.outputDir === 'string' ? parsed.outputDir : '',
          customOutputDirs:
            parsed.customOutputDirs && typeof parsed.customOutputDirs === 'object'
              ? parsed.customOutputDirs
              : {},
          musicFolders:
            parsed.musicFolders && typeof parsed.musicFolders === 'object'
              ? parsed.musicFolders
              : {},
        };
      }
    }
  } catch {
    // ignore corrupt config
  }
  return fallback;
}

function writeDiskConfig(patch) {
  const prev = readDiskConfig();
  const next = {
    outputDir: typeof patch.outputDir === 'string' ? patch.outputDir : prev.outputDir,
    customOutputDirs: patch.customOutputDirs
      ? { ...prev.customOutputDirs, ...patch.customOutputDirs }
      : prev.customOutputDirs,
    musicFolders: patch.musicFolders
      ? { ...prev.musicFolders, ...patch.musicFolders }
      : prev.musicFolders,
  };
  try {
    fs.mkdirSync(path.dirname(CONFIG_FILE()), { recursive: true });
    fs.writeFileSync(CONFIG_FILE(), JSON.stringify(next, null, 2), 'utf8');
  } catch {
    // ignore disk config write errors
  }
  return next;
}

function isPathInsideBase(baseDir, relPath) {
  if (!baseDir || !relPath) return null;
  const resolvedBase = path.resolve(baseDir);
  const cleanRel = String(relPath).replace(/^[\\/]+/, '');
  const resolvedTarget = path.resolve(resolvedBase, cleanRel);
  const relCheck = path.relative(resolvedBase, resolvedTarget);
  if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    return null;
  }
  return resolvedTarget;
}

function walkAudioDirectory(rootDir) {
  const results = [];
  const stack = [{ absDir: rootDir, relPrefix: '' }];

  while (stack.length > 0) {
    const { absDir, relPrefix } = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      const name = entry.name;
      const fullPath = path.join(absDir, name);
      const relPath = relPrefix ? `${relPrefix}/${name}` : name;

      if (entry.isDirectory()) {
        stack.push({ absDir: fullPath, relPrefix: relPath });
      } else if (entry.isFile()) {
        const ext = path.extname(name).toLowerCase();
        if (!AUDIO_EXTENSIONS.has(ext)) continue;
        try {
          const st = fs.statSync(fullPath);
          results.push({
            relativePath: relPath,
            fileName: name,
            size: st.size,
            lastModified: Math.round(st.mtimeMs),
          });
        } catch {
          // skip unreadable file entry
        }
      }
    }
  }
  return results;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 20 * 1024 * 1024) {
        reject(new Error('Payload demasiado grande'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function handleNativeDiskApi(req, res, pathname, reqUrl) {
  const hostHeader = String(req.headers.host || '');
  if (!hostHeader.startsWith('127.0.0.1:') && !hostHeader.startsWith('localhost:')) {
    sendJson(res, 403, { ok: false, error: 'Acceso denegado' });
    return;
  }

  if (pathname === '/__electron-disk/status' && req.method === 'GET') {
    const cfg = readDiskConfig();
    const exists = Boolean(cfg.outputDir && fs.existsSync(cfg.outputDir));
    sendJson(res, 200, {
      ok: true,
      isElectron: true,
      outputDir: cfg.outputDir,
      folderName: cfg.outputDir ? path.basename(cfg.outputDir) || cfg.outputDir : '',
      exists,
      customOutputDirs: cfg.customOutputDirs,
      musicFolders: cfg.musicFolders,
    });
    return;
  }

  if (pathname === '/__electron-disk/pick-folder' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const scope = body.scope === 'task' || body.scope === 'music' ? body.scope : 'global';
    const taskId = typeof body.taskId === 'string' ? body.taskId.trim() : '';
    const folderId = typeof body.folderId === 'string' ? body.folderId.trim() : '';
    const role = body.role === 'spots' ? 'spots' : 'music';

    const cfg = readDiskConfig();
    let defaultDir = app.getPath('music');
    if (scope === 'task' && taskId && cfg.customOutputDirs[taskId] && fs.existsSync(cfg.customOutputDirs[taskId])) {
      defaultDir = cfg.customOutputDirs[taskId];
    } else if (scope === 'global' && cfg.outputDir && fs.existsSync(cfg.outputDir)) {
      defaultDir = cfg.outputDir;
    } else if (scope === 'music' && folderId && cfg.musicFolders[folderId]?.path && fs.existsSync(cfg.musicFolders[folderId].path)) {
      defaultDir = cfg.musicFolders[folderId].path;
    }

    const result = await dialog.showOpenDialog(mainWindow || undefined, {
      title:
        scope === 'music'
          ? role === 'spots'
            ? 'Seleccionar carpeta permanente de Spots / Pisadores'
            : 'Seleccionar carpeta permanente de Música'
          : 'Seleccionar carpeta permanente de salida para playlists',
      defaultPath: defaultDir,
      properties: scope === 'music' ? ['openDirectory'] : ['openDirectory', 'createDirectory'],
    });

    if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
      sendJson(res, 200, { ok: false, canceled: true });
      return;
    }

    const chosenDir = result.filePaths[0];
    const folderLabel = path.basename(chosenDir) || chosenDir;

    if (scope === 'task' && taskId) {
      writeDiskConfig({ customOutputDirs: { [taskId]: chosenDir } });
    } else if (scope === 'music') {
      const assignedId = folderId || `fs_${folderLabel.replace(/[^a-zA-Z0-9_-]/g, '_')}_${Date.now().toString(36)}`;
      writeDiskConfig({
        musicFolders: {
          [assignedId]: { path: chosenDir, name: folderLabel, role },
        },
      });
      sendJson(res, 200, {
        ok: true,
        folderId: assignedId,
        outputDir: chosenDir,
        folderName: folderLabel,
      });
      return;
    } else {
      writeDiskConfig({ outputDir: chosenDir });
    }

    sendJson(res, 200, {
      ok: true,
      outputDir: chosenDir,
      folderName: folderLabel,
    });
    return;
  }

  if (pathname === '/__electron-disk/set-folder' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const dirPath = typeof body.outputDir === 'string' ? body.outputDir.trim() : '';
    const scope = body.scope === 'task' || body.scope === 'music' ? body.scope : 'global';
    const taskId = typeof body.taskId === 'string' ? body.taskId.trim() : '';
    const folderId = typeof body.folderId === 'string' ? body.folderId.trim() : '';
    const role = body.role === 'spots' ? 'spots' : 'music';

    if (!dirPath) {
      sendJson(res, 400, { ok: false, error: 'Ruta vacía' });
      return;
    }

    try {
      if (scope === 'music') {
        if (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) {
          sendJson(res, 400, { ok: false, error: 'La carpeta indicada no existe en disco.' });
          return;
        }
        if (folderId) {
          const folderLabel =
            (typeof body.name === 'string' && body.name.trim()) || path.basename(dirPath) || dirPath;
          writeDiskConfig({
            musicFolders: {
              [folderId]: { path: dirPath, name: folderLabel, role },
            },
          });
        }
      } else {
        fs.mkdirSync(dirPath, { recursive: true });
        if (scope === 'task' && taskId) {
          writeDiskConfig({ customOutputDirs: { [taskId]: dirPath } });
        } else {
          writeDiskConfig({ outputDir: dirPath });
        }
      }
      sendJson(res, 200, {
        ok: true,
        outputDir: dirPath,
        folderName: path.basename(dirPath) || dirPath,
      });
    } catch (err) {
      sendJson(res, 400, {
        ok: false,
        error: err && err.message ? err.message : 'No se pudo acceder a la carpeta indicada.',
      });
    }
    return;
  }

  if (pathname === '/__electron-disk/scan-folder' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const dirPath = typeof body.dirPath === 'string' ? body.dirPath.trim() : '';
    if (!dirPath || !fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) {
      sendJson(res, 400, { ok: false, error: 'La carpeta no existe o no es accesible.' });
      return;
    }
    const files = walkAudioDirectory(dirPath);
    sendJson(res, 200, {
      ok: true,
      basePath: dirPath,
      folderName: path.basename(dirPath) || dirPath,
      files,
    });
    return;
  }

  if (pathname === '/__electron-disk/check-files' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const basePath = typeof body.basePath === 'string' ? body.basePath.trim() : '';
    const relativePaths = Array.isArray(body.relativePaths) ? body.relativePaths : [];
    const rootExists = Boolean(basePath && fs.existsSync(basePath) && fs.statSync(basePath).isDirectory());
    const results = {};
    if (rootExists) {
      for (const rel of relativePaths) {
        if (typeof rel !== 'string') continue;
        const resolved = isPathInsideBase(basePath, rel);
        results[rel] = Boolean(resolved && fs.existsSync(resolved) && fs.statSync(resolved).isFile());
      }
    }
    sendJson(res, 200, { ok: true, rootExists, results });
    return;
  }

  if (pathname === '/__electron-disk/read-file' && req.method === 'GET') {
    const basePath = reqUrl.searchParams.get('basePath') || '';
    const folderId = reqUrl.searchParams.get('folderId') || '';
    const rel = reqUrl.searchParams.get('rel') || '';
    const cfg = readDiskConfig();

    const effectiveBase = basePath || (folderId && cfg.musicFolders[folderId]?.path) || '';
    const resolvedTarget = isPathInsideBase(effectiveBase, rel);
    if (!resolvedTarget || !fs.existsSync(resolvedTarget) || !fs.statSync(resolvedTarget).isFile()) {
      sendJson(res, 404, { ok: false, error: 'Archivo no encontrado en disco.' });
      return;
    }

    try {
      const ext = path.extname(resolvedTarget).toLowerCase();
      if (!AUDIO_EXTENSIONS.has(ext)) {
        sendJson(res, 403, { ok: false, error: 'Extensión no permitida.' });
        return;
      }
      const st = await fs.promises.stat(resolvedTarget);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': st.size,
        'X-File-Size': String(st.size),
        'X-File-Mtime': String(Math.round(st.mtimeMs)),
        'Cache-Control': 'no-store',
      });
      const stream = fs.createReadStream(resolvedTarget);
      stream.on('error', () => {
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, error: 'Error leyendo archivo de audio.' });
        } else {
          res.destroy();
        }
      });
      stream.pipe(res);
    } catch (err) {
      sendJson(res, 500, {
        ok: false,
        error: err && err.message ? err.message : 'Error leyendo archivo de audio.',
      });
    }
    return;
  }

  if (pathname === '/__electron-disk/write-file' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const cfg = readDiskConfig();
    const taskId = typeof body.taskId === 'string' ? body.taskId.trim() : '';
    const requestedDir = typeof body.targetDir === 'string' ? body.targetDir.trim() : '';
    const customDir = taskId && cfg.customOutputDirs[taskId] ? cfg.customOutputDirs[taskId] : '';
    const targetDir = requestedDir || customDir || cfg.outputDir;
    const rawName = typeof body.fileName === 'string' ? body.fileName.trim() : '';
    const safeName = path.basename(rawName);
    const content = typeof body.content === 'string' ? body.content : '';

    if (!targetDir) {
      sendJson(res, 400, { ok: false, code: 'NO_FOLDER', error: 'No hay carpeta configurada en disco.' });
      return;
    }
    if (!safeName) {
      sendJson(res, 400, { ok: false, error: 'Nombre de archivo inválido.' });
      return;
    }

    try {
      fs.mkdirSync(targetDir, { recursive: true });
      const targetPath = path.join(targetDir, safeName);
      const tempPath = path.join(targetDir, `.${safeName}.${Date.now()}.tmp`);
      fs.writeFileSync(tempPath, content, 'utf8');
      fs.renameSync(tempPath, targetPath);
      if (requestedDir && !taskId && requestedDir !== cfg.outputDir) {
        writeDiskConfig({ outputDir: requestedDir });
      }
      sendJson(res, 200, {
        ok: true,
        filePath: targetPath,
        folderName: path.basename(targetDir) || targetDir,
      });
    } catch (err) {
      sendJson(res, 500, {
        ok: false,
        error: err && err.message ? err.message : 'Error escribiendo archivo en disco.',
      });
    }
    return;
  }

  sendJson(res, 404, { ok: false, error: 'Endpoint no encontrado' });
}

const staticAssetCache = new Map();
const STATIC_CACHE_MAX_BYTES = 2 * 1024 * 1024;
const STATIC_CACHE_MAX_ENTRIES = 64;

function startLocalDistServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      try {
        const reqUrl = new URL(req.url || '/', `http://127.0.0.1:${APP_PORT}`);
        const pathname = decodeURIComponent(reqUrl.pathname || '/');

        if (pathname.startsWith('/__electron-disk/')) {
          await handleNativeDiskApi(req, res, pathname, reqUrl);
          return;
        }

        let relPath = pathname;
        if (relPath === '/' || !relPath) relPath = '/index.html';

        const safePath = path.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, '');
        let filePath = path.join(DIST_DIR, safePath);

        if (!filePath.startsWith(DIST_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
          filePath = path.join(DIST_DIR, 'index.html');
        }

        const ext = path.extname(filePath).toLowerCase();
        const contentType = MIME_TYPES[ext] || 'application/octet-stream';
        const isHtml = ext === '.html';

        let buffer = !isHtml ? staticAssetCache.get(filePath) : undefined;
        if (!buffer) {
          buffer = await fs.promises.readFile(filePath);
          if (!isHtml && buffer.length <= STATIC_CACHE_MAX_BYTES) {
            if (staticAssetCache.size >= STATIC_CACHE_MAX_ENTRIES) {
              const firstKey = staticAssetCache.keys().next().value;
              if (firstKey) staticAssetCache.delete(firstKey);
            }
            staticAssetCache.set(filePath, buffer);
          }
        }

        res.writeHead(200, {
          'Content-Type': contentType,
          'Content-Length': buffer.length,
          'Cache-Control': isHtml ? 'no-cache, no-store, must-revalidate' : 'public, max-age=31536000, immutable',
        });
        res.end(buffer);
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(err && err.message ? `Internal error: ${err.message}` : 'Internal error');
      }
    });

    let portRetries = 0;
    server.on('error', (err) => {
      if (err && err.code === 'EADDRINUSE') {
        if (portRetries < 8) {
          portRetries++;
          setTimeout(() => {
            server.listen(APP_PORT, '127.0.0.1');
          }, 150);
          return;
        }
        server.listen(0, '127.0.0.1', () => {
          const addr = server.address();
          resolve({ server, port: typeof addr === 'object' && addr ? addr.port : APP_PORT });
        });
      } else {
        reject(err);
      }
    });

    server.listen(APP_PORT, '127.0.0.1', () => {
      resolve({ server, port: APP_PORT });
    });
  });
}

function createWindow(port) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    return;
  }

  const iconPath = path.join(DIST_DIR, 'pwa-512x512.png');
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1024,
    minHeight: 680,
    show: false,
    title: 'SMART PLAYLIST AI STUDIO',
    backgroundColor: '#090d16',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      spellcheck: false,
    },
  });

  Menu.setApplicationMenu(null);

  let windowShown = false;
  const revealWindow = () => {
    if (windowShown || !mainWindow || mainWindow.isDestroyed()) return;
    windowShown = true;
    mainWindow.show();
    mainWindow.focus();
  };
  mainWindow.once('ready-to-show', revealWindow);
  const showFallbackTimer = setTimeout(revealWindow, 2200);

  const localOriginPrefix = `http://127.0.0.1:${port}`;
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://127.0.0.1') || url.startsWith('http://localhost')) {
      return { action: 'allow' };
    }
    shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(localOriginPrefix) && !url.startsWith(`http://localhost:${port}`)) {
      event.preventDefault();
      if (/^https?:\/\//i.test(url)) {
        shell.openExternal(url);
      }
    }
  });

  let loadRetries = 0;
  mainWindow.webContents.on('did-fail-load', () => {
    if (mainWindow && !mainWindow.isDestroyed() && loadRetries < 5) {
      loadRetries++;
      setTimeout(() => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.loadURL(`${localOriginPrefix}/`);
        }
      }, 400);
    }
  });

  mainWindow.loadURL(`${localOriginPrefix}/`);

  mainWindow.on('closed', () => {
    clearTimeout(showFallbackTimer);
    mainWindow = null;
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    } else if (localServer) {
      createWindow(activePort);
    }
  });

  app.whenReady()
    .then(async () => {
      try {
        session.defaultSession.setPermissionCheckHandler(() => true);
        session.defaultSession.setPermissionRequestHandler((_wc, _perm, callback) => {
          callback(true);
        });
      } catch {
        // ignore permission handler fallback
      }

      try {
        powerBlockerId = powerSaveBlocker.start('prevent-app-suspension');
      } catch {
        // ignore powerSaveBlocker fallback
      }

      const { server, port } = await startLocalDistServer();
      localServer = server;
      activePort = port;
      createWindow(port);

      app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) {
          createWindow(activePort);
        }
      });
    })
    .catch((err) => {
      dialog.showErrorBox(
        'Error al iniciar SMART PLAYLIST AI STUDIO',
        err && err.message ? err.message : 'No se pudo iniciar el servidor local.'
      );
      app.exit(1);
    });

  app.on('window-all-closed', () => {
    if (powerBlockerId !== null) {
      try {
        if (powerSaveBlocker.isStarted(powerBlockerId)) {
          powerSaveBlocker.stop(powerBlockerId);
        }
      } catch {
        // ignore
      }
      powerBlockerId = null;
    }
    if (localServer) {
      try {
        if (typeof localServer.closeAllConnections === 'function') {
          localServer.closeAllConnections();
        }
        localServer.close();
      } catch {
        // ignore
      }
      localServer = null;
    }
    if (process.platform !== 'darwin') {
      app.quit();
      setTimeout(() => app.exit(0), 250);
    }
  });
}
