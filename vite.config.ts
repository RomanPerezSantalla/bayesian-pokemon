import {execSync, spawn} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type {Connect, Logger, Plugin} from 'vite';
import {defineConfig} from 'vitest/config';
import react from '@vitejs/plugin-react';

/**
 * Link previews need absolute URLs, so the page's address and image are added only when the
 * build knows where the site lives: SITE_URL, e.g. https://example.com/ (set it in Cloudflare Pages).
 */
function linkPreview(): Plugin {
  const site = process.env.SITE_URL?.trim().replace(/\/*$/, '/');
  return {
    name: 'link-preview',
    transformIndexHtml: () => (site
      ? [
        {tag: 'link', attrs: {rel: 'canonical', href: site}, injectTo: 'head'},
        {tag: 'meta', attrs: {property: 'og:url', content: site}, injectTo: 'head'},
        {tag: 'meta', attrs: {property: 'og:image', content: `${site}icons/icon-512.png`}, injectTo: 'head'},
      ]
      : []),
  };
}

/** The commit and date of this build, for bug reports (Cloudflare Pages passes the commit in). */
function buildId() {
  let sha = process.env.CF_PAGES_COMMIT_SHA ?? '';
  if (!sha) {
    try {
      sha = execSync('git rev-parse HEAD', {stdio: ['ignore', 'pipe', 'ignore']}).toString().trim();
    } catch {
      // Not a git checkout.
    }
  }
  const date = new Date().toISOString().slice(0, 10);
  return sha ? `${sha.slice(0, 7)} ${date}` : date;
}

/**
 * The screen reader's recogniser at /ocr/ for `npm run dev`, `npm run preview` and `npm run phone`: PP-OCRv5's English
 * model and its characters (from .cache/ocr) and ONNX Runtime's WebAssembly (from node_modules).
 */
function ocrFiles(): Plugin {
  const files: Record<string, [string, string]> = {
    'rec.onnx': [path.resolve('.cache/ocr/rec.onnx'), 'application/octet-stream'],
    'dict.txt': [path.resolve('.cache/ocr/dict.txt'), 'text/plain; charset=utf-8'],
    'ort-wasm-simd-threaded.wasm': [path.resolve('node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm'), 'application/wasm'],
  };
  const serve: Connect.NextHandleFunction = (req, res, next) => {
    const hit = files[decodeURIComponent((req.url ?? '').split('?')[0].replace(/^\//, ''))];
    if (!hit || !fs.existsSync(hit[0])) return next();
    res.setHeader('Content-Type', hit[1]);
    res.setHeader('Content-Length', String(fs.statSync(hit[0]).size));
    res.setHeader('Cache-Control', 'no-cache');
    fs.createReadStream(hit[0]).pipe(res);
  };
  return {
    name: 'ocr-files',
    configureServer: server => void server.middlewares.use('/ocr', serve),
    configurePreviewServer: server => void server.middlewares.use('/ocr', serve),
  };
}

/**
 * The in-game Battle Data at /official/ for `npm run dev`, `npm run preview` and `npm run phone`, as
 * functions/official gives it on Cloudflare Pages: from championsbattledata.com, each answer kept in .cache/official/
 * and served from there when the site can't be reached. On 28 Nov it couldn't be, a new browser profile had no copy of
 * its own, and a battle went by Showdown's older data, where Rillaboom isn't: none of its moves showed until used.
 */
function officialData(): Plugin {
  const upstream = 'https://championsbattledata.com/data/meta/';
  /** index.json, or season/date/format (M6/22_09_2026/Doubles.json): nothing else goes upstream. */
  const paths = /^(?:index\.json|[A-Za-z0-9_-]{1,32}\/\d{2}_\d{2}_\d{4}\/(?:Doubles|Singles)\.json)$/;
  const dir = path.resolve('.cache/official');
  const serve: Connect.NextHandleFunction = (req, res) => {
    const want = decodeURIComponent((req.url ?? '').split('?')[0].replace(/^\//, ''));
    const send = (status: number, body: string | Buffer, from: string) => {
      res.statusCode = status;
      res.setHeader('Content-Type', status === 200 ? 'application/json' : 'text/plain; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Official-From', from);
      res.end(body);
    };
    if (!paths.test(want)) return send(404, 'Not found', 'none');
    const file = path.join(dir, want);
    fetch(upstream + want, {headers: {accept: 'application/json'}, signal: AbortSignal.timeout(8000)})
      .then(async r => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const body = Buffer.from(await r.arrayBuffer());
        // Only JSON is kept (a site in trouble may answer with a page).
        JSON.parse(body.toString('utf8'));
        fs.mkdirSync(path.dirname(file), {recursive: true});
        fs.writeFileSync(file, body);
        send(200, body, 'site');
      })
      .catch(() => {
        if (fs.existsSync(file)) send(200, fs.readFileSync(file), 'kept copy');
        else send(502, 'Battle Data unreachable, and no copy kept here', 'none');
      });
  };
  return {
    name: 'official-data',
    configureServer: server => void server.middlewares.use('/official', serve),
    configurePreviewServer: server => void server.middlewares.use('/official', serve),
  };
}

/**
 * Published teams (scripts/build-teams.mjs's table): /teams/Doubles.json?six=<looseKey> answers with a six's, as the
 * table on disk has them (src/data/published.ts asks at team preview). The table is fetched again in the background, as
 * the server starts if it's older than REFRESH_EVERY, else as soon as it is (checked hourly): the first battle may get
 * the last run's teams. TEAMS_REFRESH=0 leaves it as it is; tests never fetch.
 */
function publishedTeams(): Plugin {
  const REFRESH_EVERY = 6 * 3_600_000;
  const table = path.resolve('.cache/teams/table-Doubles.json');
  let kept: {mtime: number; built: number; fetched: number; teams: Record<string, unknown[]>} | null = null;
  const read = () => {
    try {
      const mtime = fs.statSync(table).mtimeMs;
      if (kept?.mtime !== mtime) {
        const t = JSON.parse(fs.readFileSync(table, 'utf8'));
        kept = {mtime, built: t.built ?? 0, fetched: t.fetched ?? 0, teams: t.teams ?? {}};
      }
    } catch {
      // None yet: no teams.
    }
    return kept;
  };
  const serve: Connect.NextHandleFunction = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const six = url.searchParams.get('six') ?? '';
    if (url.pathname !== '/Doubles.json' || !/^[a-z0-9]+(?:-[a-z0-9]+){5}$/.test(six)) {
      res.statusCode = 404;
      res.end('Not found');
      return;
    }
    const t = read();
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    res.end(JSON.stringify({built: t?.built ?? 0, teams: t?.teams[six] ?? []}));
  };
  let running = false;
  let timer: NodeJS.Timeout | undefined;
  const refresh = (logger: Logger) => {
    if (running || Date.now() - (read()?.fetched ?? 0) < REFRESH_EVERY) return;
    running = true;
    const child = spawn(process.execPath, [path.resolve('scripts/build-teams.mjs')], {stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true});
    const out: string[] = [];
    const keep = (b: Buffer) => out.push(...b.toString().split('\n').map(l => l.trim()).filter(Boolean));
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.on('error', e => {
      running = false;
      logger.warn(`published teams: couldn't fetch (${e.message})`, {timestamp: true});
    });
    child.on('close', code => {
      running = false;
      const said = out.find(l => l.startsWith('table:')) ?? out.at(-1) ?? '';
      if (code === 0) logger.info(`published teams: ${said}`, {timestamp: true});
      else logger.warn(`published teams: fetch incomplete, tried again within the hour (${out.filter(l => /failed|HTTP/.test(l)).slice(0, 2).join('; ') || said})`, {timestamp: true});
    });
  };
  const start = (logger: Logger) => {
    if (process.env.VITEST || process.env.TEAMS_REFRESH === '0' || timer) return;
    refresh(logger);
    timer = setInterval(() => refresh(logger), 3_600_000);
    timer.unref();
  };
  return {
    name: 'published-teams',
    configureServer: server => {
      server.middlewares.use('/teams', serve);
      start(server.config.logger);
    },
    configurePreviewServer: server => {
      server.middlewares.use('/teams', serve);
      start(server.config.logger);
    },
  };
}

/** The reading worker hands ONNX Runtime its WebAssembly from /ocr/, so the copy its bundle points at (14 MB) isn't built in. */
function ortWasmServed(): Plugin {
  return {
    name: 'ort-wasm-served',
    enforce: 'pre',
    transform(code, id) {
      if (!/onnxruntime-web[\\/]dist[\\/]ort\.wasm\.bundle/.test(id)) return;
      return code.replaceAll('new URL("ort-wasm-simd-threaded.wasm",import.meta.url).href', '"ort-wasm-simd-threaded.wasm"');
    },
  };
}

// `base: './'` keeps the build relocatable (any static host, any path).
export default defineConfig({
  base: './',
  plugins: [react(), linkPreview(), ocrFiles(), officialData(), publishedTeams()],
  // __TEST_LOG__ is turned on only by `npm run phone` (scripts/phone.mjs).
  define: {__APP_BUILD__: JSON.stringify(buildId()), __TEST_LOG__: 'false'},
  // Lets a Cloudflare quick tunnel reach the dev server (HTTPS on a phone).
  server: {allowedHosts: ['.trycloudflare.com']},
  // Most of the bundle is @smogon/calc's data for every generation.
  build: {chunkSizeWarningLimit: 1200},
  // Module workers, like the inference one.
  worker: {format: 'es', plugins: () => [ortWasmServed()]},
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
});
