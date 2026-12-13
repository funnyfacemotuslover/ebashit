/**
 * РАДИО ЕБАШИТ — сервер
 * ------------------------------------------------------------------
 * 1. Отдаёт статику из ./public
 * 2. Проксирует живой поток Zeno.FM (/stream), снимая CORS,
 *    переподключаясь при обрывах и раздавая один upstream всем слушателям
 * 3. Читает ICY-метаданные (название трека) и отдаёт их в /api/now
 *
 * Запуск:  node server.mjs   (или start.bat)
 * Зависимостей нет — только встроенные модули Node.
 */

import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT || 8099);

const STATION = {
  slug: 'ebashit',
  name: 'EBASHIT',
  mount: 'ptkysbgcu3ktv',
  origin: 'https://stream.zeno.fm/ptkysbgcu3ktv',
  page: 'https://zeno.fm/radio/ebashit/',
  bitrate: 128,
};

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

/* ------------------------------------------------------------------ *
 *  ICY metadata
 * ------------------------------------------------------------------ */

class IcySplitter {
  constructor(metaint, onMeta) {
    this.metaint = metaint;
    this.onMeta = onMeta;
    this.state = 'audio';
    this.remaining = metaint;
    this.metaLen = 0;
    this.metaRemaining = 0;
    this.metaParts = [];
  }

  /** Возвращает только аудио-байты, вырезая метаданные. */
  push(chunk) {
    const out = [];
    let i = 0;
    while (i < chunk.length) {
      if (this.state === 'audio') {
        const n = Math.min(this.remaining, chunk.length - i);
        out.push(chunk.subarray(i, i + n));
        i += n;
        this.remaining -= n;
        if (this.remaining === 0) this.state = 'len';
      } else if (this.state === 'len') {
        this.metaLen = chunk[i] * 16;
        i += 1;
        if (this.metaLen === 0) {
          this.state = 'audio';
          this.remaining = this.metaint;
        } else {
          this.state = 'meta';
          this.metaRemaining = this.metaLen;
          this.metaParts = [];
        }
      } else {
        const n = Math.min(this.metaRemaining, chunk.length - i);
        this.metaParts.push(chunk.subarray(i, i + n));
        i += n;
        this.metaRemaining -= n;
        if (this.metaRemaining === 0) {
          const raw = Buffer.concat(this.metaParts).toString('utf8').replace(/\0+$/, '');
          this.state = 'audio';
          this.remaining = this.metaint;
          try {
            this.onMeta?.(raw);
          } catch (e) {
            log('meta handler error', e.message);
          }
        }
      }
    }
    return out.length ? Buffer.concat(out) : null;
  }
}

function parseStreamTitle(raw) {
  const m = /StreamTitle='(.*?)';/s.exec(raw);
  if (!m) return null;
  const title = m[1].trim();
  if (!title) return null;
  let artist = '';
  let song = title;
  const sep = title.indexOf(' - ');
  if (sep > 0) {
    artist = title.slice(0, sep).trim();
    song = title.slice(sep + 3).trim();
  }
  return { artist, title: song, raw: title };
}

/* ------------------------------------------------------------------ *
 *  Relay: одно upstream-соединение на всех
 * ------------------------------------------------------------------ */

class Relay {
  constructor() {
    this.clients = new Set();
    this.buffer = [];        // последние куски аудио для мгновенного старта
    this.bufferBytes = 0;
    this.maxBuffer = 96 * 1024; // ~6 сек 128 kbps
    this.connected = false;
    this.attempt = 0;
    this.req = null;
    this.res = null;
    this.idleTimer = null;
    this.retryTimer = null;
    this.startedAt = 0;
    this.totalBytes = 0;
    this.lastError = null;
    this.nowPlaying = {
      artist: '',
      title: '',
      raw: '',
      updatedAt: 0,
      source: 'live',
    };
    this.history = [];
  }

  get listeners() {
    return this.clients.size;
  }

  addClient(res) {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.bufferBytes) {
      for (const c of this.buffer) res.write(c);
    }
    this.clients.add(res);
    if (!this.connected && !this.retryTimer) this.connect();
    res.on('close', () => {
      this.clients.delete(res);
      if (this.clients.size === 0) this.scheduleIdleStop();
    });
    res.on('error', () => {
      this.clients.delete(res);
    });
  }

  scheduleIdleStop() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.clients.size === 0) this.stop();
    }, 45_000);
  }

  stop() {
    log('relay: idle, отключаюсь от источника');
    this.connected = false;
    try { this.req?.destroy(); } catch {}
    this.req = null;
    this.buffer = [];
    this.bufferBytes = 0;
  }

  fanout(chunk) {
    for (const c of this.clients) {
      if (c.writableEnded || c.destroyed) {
        this.clients.delete(c);
        continue;
      }
      try {
        const ok = c.write(chunk);
        if (!ok) {
          // Медленный клиент — рвём, он переподключится сам.
          c.destroy();
          this.clients.delete(c);
        }
      } catch {
        this.clients.delete(c);
      }
    }
  }

  pushBuffer(chunk) {
    this.buffer.push(chunk);
    this.bufferBytes += chunk.length;
    while (this.bufferBytes > this.maxBuffer && this.buffer.length > 1) {
      this.bufferBytes -= this.buffer.shift().length;
    }
  }

  async resolve() {
    return new Promise((resolve, reject) => {
      const req = https.request(
        STATION.origin,
        {
          method: 'GET',
          headers: {
            'user-agent': UA,
            accept: '*/*',
            'accept-language': 'ru-RU,ru;q=0.9,en;q=0.8',
            referer: 'https://zeno.fm/',
            origin: 'https://zeno.fm',
          },
          timeout: 12_000,
        },
        (res) => {
          res.resume();
          const loc = res.headers.location;
          if (res.statusCode >= 300 && res.statusCode < 400 && loc) {
            resolve(loc);
          } else if (res.statusCode === 200) {
            resolve(STATION.origin);
          } else {
            reject(new Error('source status ' + res.statusCode));
          }
        },
      );
      req.on('timeout', () => req.destroy(new Error('source timeout')));
      req.on('error', reject);
      req.end();
    });
  }

  async connect() {
    if (this.connected || this.req) return;
    this.attempt += 1;
    let target;
    try {
      target = await this.resolve();
    } catch (e) {
      this.lastError = e.message;
      log('relay: не смог получить адрес потока —', e.message);
      this.scheduleRetry();
      return;
    }

    const url = new URL(target);
    log('relay: подключаюсь к', url.host + url.pathname);

    const req = https.request(
      {
        host: url.host,
        path: url.pathname + url.search,
        method: 'GET',
        headers: {
          'user-agent': UA,
          accept: '*/*',
          'accept-language': 'ru-RU,ru;q=0.9',
          'icy-metadata': '1',
          referer: 'https://zeno.fm/',
          origin: 'https://zeno.fm',
        },
        timeout: 25_000,
      },
      (res) => {
        if (res.statusCode !== 200) {
          this.lastError = 'upstream ' + res.statusCode;
          log('relay: upstream вернул', res.statusCode);
          res.resume();
          this.req = null;
          this.scheduleRetry();
          return;
        }

        this.connected = true;
        this.attempt = 0;
        this.lastError = null;
        this.startedAt = Date.now();
        this.buffer = [];
        this.bufferBytes = 0;

        const metaint = Number(res.headers['icy-metaint'] || 0);
        const splitter = metaint > 0 ? new IcySplitter(metaint, (raw) => this.onMeta(raw)) : null;
        log(
          `relay: в эфире — ${res.headers['icy-name'] || STATION.name}, ` +
            `${res.headers['icy-br'] || STATION.bitrate} kbps` +
            (splitter ? `, метаданные каждые ${metaint} байт` : ', без ICY-метаданных'),
        );

        res.on('data', (chunk) => {
          const audio = splitter ? splitter.push(chunk) : chunk;
          if (!audio || audio.length === 0) return;
          this.totalBytes += audio.length;
          this.pushBuffer(audio);
          this.fanout(audio);
        });

        const finish = (why) => {
          if (!this.connected) return;
          this.connected = false;
          this.req = null;
          log('relay: поток прервался (' + why + '), переподключаюсь');
          this.buffer = [];
          this.bufferBytes = 0;
          this.scheduleRetry();
        };

        res.on('end', () => finish('end'));
        res.on('error', (e) => finish(e.message));
        res.on('aborted', () => finish('aborted'));
      },
    );

    req.on('timeout', () => req.destroy(new Error('upstream timeout')));
    req.on('error', (e) => {
      this.lastError = e.message;
      if (this.connected) {
        this.connected = false;
        log('relay: ошибка источника —', e.message);
        this.buffer = [];
        this.bufferBytes = 0;
        this.scheduleRetry();
      } else {
        log('relay: не удалось подключиться —', e.message);
        this.scheduleRetry();
      }
      this.req = null;
    });
    req.end();
    this.req = req;
  }

  scheduleRetry() {
    if (this.retryTimer) return;
    if (this.clients.size === 0) return;
    const delay = Math.min(8000, 600 * Math.pow(1.6, Math.min(this.attempt, 5)));
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, delay);
  }

  onMeta(raw) {
    const parsed = parseStreamTitle(raw);
    if (!parsed) return;
    const prev = this.nowPlaying.raw;
    if (parsed.raw === prev) return;
    this.nowPlaying = {
      ...parsed,
      updatedAt: Date.now(),
      source: 'icy',
    };
    log('в эфире:', parsed.raw.slice(0, 90));
    this.history.unshift({ ...parsed, at: Date.now() });
    this.history = this.history.slice(0, 12);
    bus.emit('meta', this.nowPlaying);
  }
}

const relay = new Relay();

/* ------------------------------------------------------------------ *
 *  Шина событий для SSE
 * ------------------------------------------------------------------ */
const bus = new EventEmitter();
bus.setMaxListeners(0);

/* ------------------------------------------------------------------ *
 *  HTTP
 * ------------------------------------------------------------------ */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.mp3': 'audio/mpeg',
};

function sendJson(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
  });
  res.end(body);
}

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(PUBLIC_DIR)) {
    res.writeHead(403).end('nope');
    return;
  }
  fs.stat(file, (err, stat) => {
    if (err || !stat.isFile()) {
      // SPA-фолбэк
      const index = path.join(PUBLIC_DIR, 'index.html');
      fs.readFile(index, (e2, data) => {
        if (e2) return res.writeHead(404).end('not found');
        res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-cache' });
        res.end(data);
      });
      return;
    }
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=60',
      'access-control-allow-origin': '*',
    });
    fs.createReadStream(file).pipe(res);
  });
}

function handleStream(req, res) {
  res.writeHead(200, {
    'content-type': 'audio/mpeg',
    'cache-control': 'no-cache, no-store, must-revalidate',
    connection: 'keep-alive',
    'access-control-allow-origin': '*',
    'icy-name': 'EBASHIT',
    'icy-genre': 'Bass / Swag',
    'icy-br': String(STATION.bitrate),
    'x-accel-buffering': 'no',
  });
  req.socket.setNoDelay(true);
  req.socket.setTimeout(0);
  res.socket?.setNoDelay?.(true);
  relay.addClient(res);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;

  if (pathname === '/stream' || pathname === '/stream.mp3') {
    handleStream(req, res);
    return;
  }

  if (pathname === '/api/now') {
    sendJson(res, 200, {
      station: STATION.name,
      ...relay.nowPlaying,
      listeners: relay.listeners,
      online: relay.connected,
      bitrate: STATION.bitrate,
      history: relay.history.slice(0, 8),
    });
    return;
  }

  if (pathname === '/api/stats') {
    sendJson(res, 200, {
      listeners: relay.listeners,
      online: relay.connected,
      bitrate: STATION.bitrate,
      uptime: relay.connected ? Date.now() - relay.startedAt : 0,
      bytes: relay.totalBytes,
      lastError: relay.lastError,
    });
    return;
  }

  if (pathname === '/api/events') {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'access-control-allow-origin': '*',
    });
    res.write('retry: 3000\n\n');
    const send = (data) => res.write('data: ' + JSON.stringify(data) + '\n\n');
    const onMeta = (m) => send({ type: 'meta', ...m });
    const onStats = () =>
      send({ type: 'stats', listeners: relay.listeners, online: relay.connected });
    bus.on('meta', onMeta);
    const t = setInterval(onStats, 5000);
    send({ type: 'hello', listeners: relay.listeners, online: relay.connected });
    req.on('close', () => {
      clearInterval(t);
      bus.off('meta', onMeta);
    });
    return;
  }

  if (pathname === '/api/health') {
    sendJson(res, 200, { ok: true, connected: relay.connected });
    return;
  }

  serveStatic(req, res, pathname);
});

server.listen(PORT, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${PORT}`;
  log(`РАДИО ЕБАШИТ → ${url}`);
  log('источник:', STATION.page);

  if (process.env.OPEN_BROWSER) {
    try {
      spawn('cmd', ['/c', 'start', '', url], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      }).unref();
      log('открываю браузер…');
    } catch (e) {
      log('не смог открыть браузер:', e.message);
    }
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    log(`порт ${PORT} уже занят — возможно, сайт уже запущен.`);
    log(`открой http://127.0.0.1:${PORT} или запусти с другим портом: set PORT=8100 && node server.mjs`);
  } else {
    log('ошибка сервера:', err.message);
  }
  process.exit(1);
});

process.on('SIGINT', () => {
  log('выключаюсь');
  relay.stop();
  server.close(() => process.exit(0));
});
