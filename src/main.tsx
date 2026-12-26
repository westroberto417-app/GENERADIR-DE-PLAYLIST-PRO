import '@fontsource/plus-jakarta-sans/400.css';
import '@fontsource/plus-jakarta-sans/500.css';
import '@fontsource/plus-jakarta-sans/600.css';
import '@fontsource/plus-jakarta-sans/700.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';
import '@fontsource/jetbrains-mono/600.css';
import '@fontsource/jetbrains-mono/700.css';
import React from 'react';
import { registerSW } from 'virtual:pwa-register';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import { isElectronRuntime } from './services/electronNativeDisk';
import { requestPersistentStorage, warmOfflineCache } from './services/offlineService';

class AppErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { hasError: boolean; message: string }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error: Error) {
    return {
      hasError: true,
      message: error?.message || 'Error inesperado al iniciar la interfaz.',
    };
  }

  private handleRecover = async () => {
    try {
      if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map((r) => r.unregister()));
      }
      if (typeof window !== 'undefined' && 'caches' in window) {
        const keys = await window.caches.keys();
        await Promise.all(keys.map((k) => window.caches.delete(k)));
      }
    } catch {
      // Ignore cleanup errors
    }
    window.location.reload();
  };

  override render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-[#090d16] text-slate-100 flex items-center justify-center p-6">
          <div className="max-w-md w-full rounded-2xl border border-rose-500/40 bg-[#101726] p-6 space-y-4">
            <h1 className="text-base font-bold text-rose-300">
              No se pudo cargar la pantalla de inicio
            </h1>
            <p className="text-xs text-slate-300">{this.state.message}</p>
            <button
              type="button"
              onClick={() => void this.handleRecover()}
              className="rounded-lg bg-cyan-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-cyan-400 cursor-pointer"
            >
              Reintentar ahora
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

// Request durable local storage immediately so browser won't evict IndexedDB / offline caches
void requestPersistentStorage();

const purgeOldRuntimeCaches = async () => {
  if (typeof window === 'undefined' || !('caches' in window)) return;
  try {
    const keys = await window.caches.keys();
    await Promise.all(
      keys
        .filter((k) => k === 'smartplay-app-runtime' || (import.meta.env.DEV && k.startsWith('smartplay-')))
        .map((k) => window.caches.delete(k))
    );
  } catch {
    // Ignore cache cleanup errors
  }
};

const renderApp = () => {
  createRoot(document.getElementById('root')!).render(
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  );
};

if (isElectronRuntime() || import.meta.env.DEV) {
  // Desktop Windows EXE serves dist/ from local disk, and Vite dev server uses dynamic ESM ?v= hashes.
  // Never keep a Service Worker active in either environment so stale module caches cannot duplicate React.
  const hadDevController =
    import.meta.env.DEV &&
    !isElectronRuntime() &&
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator &&
    Boolean(navigator.serviceWorker.controller);

  const cleanupPromise = (async () => {
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      try {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map((r) => r.unregister()));
      } catch {
        // Ignore unregister errors
      }
    }
    await purgeOldRuntimeCaches();
  })();

  if (hadDevController) {
    let alreadyReloaded = false;
    try {
      alreadyReloaded = sessionStorage.getItem('sp_dev_sw_cleaned') === '1';
      if (!alreadyReloaded) sessionStorage.setItem('sp_dev_sw_cleaned', '1');
    } catch {
      alreadyReloaded = true;
    }

    if (!alreadyReloaded) {
      void cleanupPromise.finally(() => {
        window.location.reload();
      });
    } else {
      renderApp();
    }
  } else {
    void cleanupPromise;
    renderApp();
  }
} else {
  // Production web/PWA build: clean up any legacy v1 runtime cache and register Workbox SW
  void purgeOldRuntimeCaches();

  if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    const hadControllerAtBoot = Boolean(navigator.serviceWorker.controller);
    let swReloading = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadControllerAtBoot || swReloading) return;
      swReloading = true;
      window.location.reload();
    });
  }

  registerSW({
    immediate: true,
    onRegisteredSW(_swUrl, registration) {
      if (registration) {
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible' && navigator.onLine) {
            void registration.update().catch(() => {});
          }
        });
        window.setInterval(() => {
          if (navigator.onLine) {
            void registration.update().catch(() => {});
          }
        }, 30 * 60 * 1000);
      }
      window.setTimeout(() => {
        void warmOfflineCache();
      }, 1200);
    },
  });
  renderApp();
}
