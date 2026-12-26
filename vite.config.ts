import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import {defineConfig} from 'vite';
import {VitePWA} from 'vite-plugin-pwa';

export default defineConfig(() => {
  return {
    plugins: [
      {
        name: 'disable-dev-sw-hmr-bridge',
        apply: 'serve' as const,
        enforce: 'pre' as const,
        resolveId(id: string) {
          if (id === '/@vite-plugin-pwa/pwa-entry-point-loaded') {
            return '\0safe-noop-pwa-entry-point-loaded';
          }
          return undefined;
        },
        load(id: string) {
          if (id === '\0safe-noop-pwa-entry-point-loaded') {
            return 'export default function registerDevSW() {}';
          }
          return undefined;
        },
        configureServer(server) {
          server.middlewares.use('/dev-sw.js', (_req, res) => {
            res.statusCode = 200;
            res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
            res.end(
              "self.addEventListener('install',()=>self.skipWaiting());" +
                "self.addEventListener('activate',(e)=>{e.waitUntil((async()=>{try{" +
                "const keys=await caches.keys();await Promise.all(keys.map(k=>caches.delete(k)));" +
                "await self.registration.unregister();" +
                "const cs=await self.clients.matchAll({type:'window',includeUncontrolled:true});" +
                "for(const c of cs){c.navigate(c.url);}" +
                "}catch{}})());});"
            );
          });
        },
      },
      react(),
      tailwindcss(),
      VitePWA({
        registerType: 'autoUpdate',
        filename: 'sw.js',
        manifestFilename: 'manifest.webmanifest',
        includeAssets: ['icon.svg', 'apple-touch-icon.png', 'pwa-192x192.png', 'pwa-512x512.png', 'pwa-maskable-512x512.png'],
        manifest: {
          id: '/',
          name: 'SMART PLAYLIST AI STUDIO',
          short_name: 'SmartPlay',
          description: 'Generación inteligente de playlists musicales, análisis DSP PCM y exportación compatible con RadioBOSS.',
          start_url: '/',
          scope: '/',
          display: 'standalone',
          display_override: ['window-controls-overlay', 'standalone'],
          prefer_related_applications: false,
          orientation: 'any',
          theme_color: '#090d16',
          background_color: '#090d16',
          categories: ['music', 'utilities', 'productivity'],
          icons: [
            {
              src: '/pwa-192x192.png',
              sizes: '192x192',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: '/pwa-512x512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: '/pwa-maskable-512x512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'maskable',
            },
          ],
        },
        workbox: {
          globPatterns: ['**/*.{js,css,html,ico,png,svg,woff,woff2,webmanifest}'],
          globIgnores: ['**/assets/aistudio/**'],
          maximumFileSizeToCacheInBytes: 5 * 1024 * 1024,
          cleanupOutdatedCaches: true,
          clientsClaim: true,
          skipWaiting: true,
          navigateFallback: 'index.html',
          navigateFallbackDenylist: [/^\/__/, /^\/_/, /^\/api\//],
          runtimeCaching: [
            {
              urlPattern: ({ sameOrigin, url, request }) =>
                sameOrigin &&
                request.mode !== 'navigate' &&
                /\.(?:png|svg|ico|webp|woff|woff2|webmanifest)$/i.test(url.pathname) &&
                !url.pathname.startsWith('/assets/aistudio/'),
              handler: 'StaleWhileRevalidate',
              options: {
                cacheName: 'smartplay-static-assets',
                expiration: {
                  maxEntries: 80,
                  maxAgeSeconds: 60 * 60 * 24 * 90,
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
            {
              urlPattern: ({ sameOrigin, url, request }) =>
                sameOrigin &&
                request.mode !== 'navigate' &&
                !url.pathname.startsWith('/__') &&
                !url.pathname.startsWith('/_') &&
                !url.pathname.startsWith('/@') &&
                !url.pathname.startsWith('/src/') &&
                !url.pathname.startsWith('/node_modules/') &&
                !url.pathname.startsWith('/api/') &&
                !url.pathname.endsWith('/sw.js') &&
                !url.pathname.endsWith('/dev-sw.js') &&
                !url.pathname.startsWith('/assets/aistudio/'),
              handler: 'StaleWhileRevalidate',
              options: {
                cacheName: 'smartplay-app-runtime-v2',
                expiration: {
                  maxEntries: 400,
                  maxAgeSeconds: 60 * 60 * 24 * 30,
                },
                cacheableResponse: {
                  statuses: [200],
                },
              },
            },
          ],
        },
        devOptions: {
          enabled: false,
        },
      }),
      // Copies src/assets into dist/ so root-relative URLs like
      // "/src/assets/images/..." (e.g. generate_image output) still resolve
      // in production builds. Do not remove.
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build' as const,
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(__dirname, 'dist');
          const srcAssets = path.resolve(__dirname, 'src/assets');
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
          }
        },
      },
    ],
    resolve: {
      dedupe: ['react', 'react-dom'],
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    worker: {
      format: 'es' as const,
    },
    build: {
      chunkSizeWarningLimit: 800,
      rollupOptions: {
        output: {
          manualChunks(id: string) {
            if (!id.includes('node_modules')) return undefined;
            if (id.includes('react-dom') || id.includes('/react/') || id.includes('\\react\\')) {
              return 'vendor-react';
            }
            if (id.includes('dexie')) {
              return 'vendor-dexie';
            }
            if (id.includes('lucide-react')) {
              return 'vendor-icons';
            }
            if (id.includes('music-metadata') || id.includes('strtok3') || id.includes('token-types')) {
              return 'vendor-audio-meta';
            }
            return undefined;
          },
        },
      },
    },
    server: {
      host: '0.0.0.0',
      port: 3000,
      allowedHosts: true as const,
      hmr: false,
      forwardConsole: false,
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
    preview: {
      host: '0.0.0.0',
      port: 3000,
      allowedHosts: true as const,
    },
  };
});
