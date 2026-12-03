// Воркер maplibre собирается отдельным файлом под Chromium 66 (Android 9 WebView).
// В Chromium < 80 опция new Worker(url, { type: 'module' }) игнорируется, поэтому
// файл должен быть IIFE: он работает и как classic worker в старых движках,
// и как обычный скрипт в новых.
//
// Ветка maplibre 6 отдаёт воркер отдельным ESM-файлом (dist/maplibre-gl-worker.mjs),
// ветка 5 — standalone-воркером для CSP-сборки (dist/maplibre-gl-csp-worker.js).
// Оба варианта кладутся в public/maplibre-gl-worker.mjs.
//
//   node scripts/build-maplibre-worker.mjs         # maplibre 6
//   node scripts/build-maplibre-worker.mjs --ml5   # maplibre 5
import { build } from 'esbuild';
import { statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outfile = join(root, 'public', 'maplibre-gl-worker.mjs');
const require = createRequire(import.meta.url);
const ml5 = process.argv.includes('--ml5');
const polyfills = join(root, 'src', 'polyfills.ts');
const workerPath = ml5
  ? require.resolve('maplibre-gl5/dist/maplibre-gl-csp-worker.js')
  : require.resolve('maplibre-gl/dist/maplibre-gl-worker.mjs');

// maplibre помечает свои файлы как sideEffects: false, и esbuild молча
// выбрасывает импорт воркера, оставляя на выходе пустой файл.
const keepWorker = {
  name: 'keep-maplibre-worker',
  setup(build) {
    build.onResolve({ filter: /maplibre-gl-worker\.mjs$/ }, () => ({ path: workerPath, sideEffects: true }));
  },
};

await build({
  stdin: {
    contents: `import ${JSON.stringify(polyfills)};\nimport ${JSON.stringify(workerPath)};\n`,
    resolveDir: root,
    sourcefile: 'maplibre-worker-entry.js',
    loader: 'js',
  },
  outfile,
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'chrome66',
  minify: true,
  plugins: [keepWorker],
  legalComments: 'inline',
  logLevel: 'warning',
});

const kb = Math.round(statSync(outfile).size / 1024);
console.log(`Generated maplibre worker (${ml5 ? 'ml5' : 'ml6'}, chrome66) -> ${outfile} (${kb} KB)`);
