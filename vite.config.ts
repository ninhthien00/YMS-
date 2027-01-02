import fs from 'fs';
import path from 'path';
import {defineConfig} from 'vite';

export default defineConfig(() => {
  return {
    publicDir: false as const,
    plugins: [
      {
        name: 'yms-dev-raw-static-assets',
        apply: 'serve' as const,
        configureServer(server) {
          const allowedDirs = new Map<string, string>([
            ['/js/', path.resolve(__dirname, 'js')],
            ['/config/', path.resolve(__dirname, 'config')],
            ['/css/', path.resolve(__dirname, 'css')],
          ]);
          const mimeTypes: Record<string, string> = {
            '.js': 'text/javascript; charset=utf-8',
            '.css': 'text/css; charset=utf-8',
            '.map': 'application/json; charset=utf-8',
          };
          server.middlewares.use((req, res, next) => {
            if (!req.url || (req.method !== 'GET' && req.method !== 'HEAD')) {
              return next();
            }
            const cleanPath = req.url.split('?')[0].split('#')[0];
            let matchedPrefix = '';
            let baseDir = '';
            for (const [prefix, dir] of allowedDirs.entries()) {
              if (cleanPath.startsWith(prefix)) {
                matchedPrefix = prefix;
                baseDir = dir;
                break;
              }
            }
            if (!matchedPrefix) {
              return next();
            }
            let relPath = '';
            try {
              relPath = decodeURIComponent(cleanPath.slice(matchedPrefix.length));
            } catch {
              return next();
            }
            const filePath = path.resolve(baseDir, relPath);
            if (!filePath.startsWith(baseDir + path.sep)) {
              return next();
            }
            const ext = path.extname(filePath).toLowerCase();
            const contentType = mimeTypes[ext];
            if (!contentType || !fs.existsSync(filePath)) {
              return next();
            }
            try {
              const stat = fs.statSync(filePath);
              if (!stat.isFile()) {
                return next();
              }
              res.statusCode = 200;
              res.setHeader('Content-Type', contentType);
              res.setHeader('Cache-Control', 'no-cache');
              res.setHeader('Content-Length', String(stat.size));
              if (req.method === 'HEAD') {
                res.end();
                return;
              }
              fs.createReadStream(filePath).pipe(res);
            } catch {
              return next();
            }
          });
        },
      },
      {
        name: 'yms-capacitor-web-layer',
        apply: 'build' as const,
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(__dirname, 'dist');
          if (!fs.existsSync(distDir)) {
            return;
          }

          // Copy modular YMS SPA files into dist/ for Capacitor 9.1.0 (webDir: 'dist')
          const distAssetsDir = path.join(distDir, 'assets');
          if (fs.existsSync(distAssetsDir)) {
            fs.rmSync(distAssetsDir, {recursive: true, force: true});
          }

          const rootIndex = path.resolve(__dirname, 'index.html');
          if (fs.existsSync(rootIndex)) {
            fs.copyFileSync(rootIndex, path.join(distDir, 'index.html'));
          }

          const rootSw = path.resolve(__dirname, 'yms-auth-sw.js');
          if (fs.existsSync(rootSw)) {
            fs.copyFileSync(rootSw, path.join(distDir, 'yms-auth-sw.js'));
          }

          for (const dirName of ['css', 'js', 'config', 'assets']) {
            const srcDir = path.resolve(__dirname, dirName);
            const destDir = path.join(distDir, dirName);
            if (fs.existsSync(srcDir)) {
              fs.cpSync(srcDir, destDir, {recursive: true, force: true});
            }
          }
        },
      },
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      host: '0.0.0.0',
      port: 3000,
      allowedHosts: true as const,
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
