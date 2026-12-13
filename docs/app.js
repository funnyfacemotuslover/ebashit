/* =====================================================================
   РАДИО ЕБАШИТ — клиент
   Аудио → Web Audio API → анализ баса → эффекты (canvas + CSS)
   ===================================================================== */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;
const rand = (a, b) => a + Math.random() * (b - a);
const pad = (n, w) => String(n).padStart(w, '0');

const STATIC_MODE = !!window.__EBASHIT_STATIC;
const STREAM_URL = window.__EBASHIT_STREAM || '/stream';

/* ------------------------------------------------------------------ *
 *  Состояние
 * ------------------------------------------------------------------ */
const state = {
  playing: false,
  demo: false,
  mode: 'crt',
  view: 'radial',
  sync: true,
  intensity: 7,
  volume: 0.78,
  bassGain: 0.65,
  bass: 0,
  punch: 0,
  bassPeak: 0,
  level: 0,
  bpm: null,
  tracks: 0,
  maxBass: 0,
  streamOk: false,
};

const PALETTES = {
  crt: {
    core: [80, 255, 120],
    ring: [160, 255, 180],
    barA: [90, 255, 130],
    barB: [0, 170, 60],
    grid: [50, 180, 90],
    spark: ['#66ff99', '#b6ffcc', '#00c04b', '#e0ffe0'],
  },
  amber: {
    core: [255, 190, 60],
    ring: [255, 220, 140],
    barA: [255, 210, 90],
    barB: [255, 110, 0],
    grid: [210, 140, 30],
    spark: ['#ffd060', '#ffe9a8', '#ff8a00', '#fff4d0'],
  },
  neon: {
    core: [176, 38, 255],
    ring: [255, 46, 151],
    barA: [34, 224, 255],
    barB: [255, 46, 151],
    grid: [176, 38, 255],
    spark: ['#ff2e97', '#22e0ff', '#b026ff', '#ffd23f'],
  },
};

const rgba = (c, a = 1) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;

/* ------------------------------------------------------------------ *
 *  Аудио-движок
 * ------------------------------------------------------------------ */
const audio = {
  el: new Audio(),
  ctx: null,
  srcNode: null,
  shelf: null,
  gain: null,
  analyser: null,
  freq: null,
  time: null,
  lastReconnect: 0,
  pausedAt: 0,
};

audio.el.preload = 'none';
audio.el.volume = 1;
// нужно для статичной версии: поток чужой origin, без этого Web Audio получает тишину
audio.el.crossOrigin = 'anonymous';
audio.el.setAttribute('aria-hidden', 'true');
audio.el.style.display = 'none';
document.body.appendChild(audio.el);

let lastTime = 0;
let stuckSince = 0;

function ensureAudioGraph() {
  if (audio.ctx) return;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) {
    toast('в этом браузере нет Web Audio — эффектов не будет :(');
    return;
  }
  audio.ctx = new Ctx();

  audio.srcNode = audio.ctx.createMediaElementSource(audio.el);

  audio.shelf = audio.ctx.createBiquadFilter();
  audio.shelf.type = 'lowshelf';
  audio.shelf.frequency.value = 110;

  audio.gain = audio.ctx.createGain();

  audio.analyser = audio.ctx.createAnalyser();
  audio.analyser.fftSize = 2048;
  audio.analyser.smoothingTimeConstant = 0.72;
  audio.analyser.minDecibels = -92;
  audio.analyser.maxDecibels = -10;

  audio.srcNode.connect(audio.shelf);
  audio.shelf.connect(audio.gain);
  audio.gain.connect(audio.analyser);
  audio.analyser.connect(audio.ctx.destination);

  audio.freq = new Uint8Array(audio.analyser.frequencyBinCount);
  audio.time = new Uint8Array(audio.analyser.fftSize);
  audio.fdBuf = new Float32Array(audio.analyser.frequencyBinCount);

  // громкостью управляет GainNode, сам элемент играет в полную
  audio.el.volume = 1;

  applyVolume();
  applyBass();
}

function applyVolume() {
  if (!audio.gain || !audio.ctx) {
    // без Web Audio остаётся только громкость самого элемента
    audio.el.volume = clamp(state.volume, 0, 1);
    return;
  }
  const v = Math.pow(state.volume, 1.5);
  const t = audio.ctx.currentTime;
  audio.gain.gain.cancelScheduledValues(t);
  audio.gain.gain.setValueAtTime(audio.gain.gain.value, t);
  audio.gain.gain.linearRampToValueAtTime(v, t + 0.04);
}

function applyBass() {
  if (!audio.shelf || !audio.ctx) return;
  const db = (state.bassGain - 0.5) * 36; // 0.5 → 0 дБ
  const t = audio.ctx.currentTime;
  audio.shelf.gain.cancelScheduledValues(t);
  audio.shelf.gain.setValueAtTime(audio.shelf.gain.value, t);
  audio.shelf.gain.linearRampToValueAtTime(db, t + 0.06);
}

async function startPlayback() {
  ensureAudioGraph();
  if (audio.ctx?.state === 'suspended') await audio.ctx.resume();

  // СИНХРОН: после паузы не доигрываем буфер, а сразу встаём в прямой эфир
  const stale = state.sync && audio.el.src && Date.now() - (audio.pausedAt || 0) > 1200;
  if (!audio.el.src || stale) {
    audio.el.src = STREAM_URL + '?t=' + Date.now();
    if (stale) setConn('wait', 'прыгаю в эфир…');
  }

  state.playing = true;
  audio.pausedAt = 0;
  setPlayUI();
  try {
    await audio.el.play();
  } catch (err) {
    // обычно это автоплей-политика
    if (err?.name === 'NotAllowedError') {
      state.playing = false;
      setPlayUI();
      toast('браузер просит нажать ещё раз — жми ▶');
    }
  }
}

function stopPlayback() {
  state.playing = false;
  audio.pausedAt = Date.now();
  audio.el.pause();
  setPlayUI();
}

/* Прыжок в прямой эфир: новое соединение = свежий край потока */
function jumpToLive(reason) {
  if (!state.playing) return;
  const now = Date.now();
  if (now - audio.lastReconnect < 4000) return;
  audio.lastReconnect = now;
  setConn('wait', 'прыгаю в эфир…');
  audio.el.src = STREAM_URL + '?t=' + now;
  audio.el.load();
  const p = audio.el.play();
  if (p && p.catch) p.catch(() => {});
  if (reason) console.log('[ebashit] jump:', reason);
}

function reconnectStream(reason) {
  const now = Date.now();
  if (now - audio.lastReconnect < 1500) return;
  audio.lastReconnect = now;
  if (!state.playing) return;
  setConn('err', 'связь пропала — переподключаюсь…');
  audio.el.src = STREAM_URL + '?t=' + now;
  audio.el.load();
  audio.el.play().catch(() => {});
  if (reason) console.log('[ebashit] reconnect:', reason);
}

audio.el.addEventListener('playing', () => {
  state.streamOk = true;
  stuckSince = 0;
  setConn('live', 'в эфире · 128 kbps');
});

audio.el.addEventListener('waiting', () => {
  if (state.playing) setConn('wait', 'буферизую бас…');
});

audio.el.addEventListener('pause', () => {
  if (state.playing) setConn('wait', 'пауза');
});

audio.el.addEventListener('error', () => {
  if (state.playing) reconnectStream('error ' + (audio.el.error?.code ?? '?'));
});

audio.el.addEventListener('stalled', () => {
  if (state.playing) reconnectStream('stalled');
});

/* ------------------------------------------------------------------ *
 *  Анализ баса
 *
 *  Важно: на этом радио бас почти всегда «в потолке», поэтому одного
 *  абсолютного уровня мало — он залипает на максимуме. Считаем два
 *  сигнала:
 *   bass   — абсолютная сила низа (для цифры и свечения)
 *   punch  — спектральный поток (onset): удар бочки = резкий всплеск,
 *            он живёт даже если бас перегружен и не двигается
 * ------------------------------------------------------------------ */
const analyser = {
  bassSm: 0,
  bassFast: 0,
  bassSlow: 0,
  levelSm: 0,
  punch: 0,
  punchMax: 1,
  kickAt: 0,
  kickStrength: 0,
  kickTimes: [],
  freqSm: null,
  prevFd: null,
  fluxMax: 1,
  dbHi: undefined,
  dbLo: undefined,
  lastDemoBeat: 0,
  lastNow: 0,
};

function analyse(now) {
  const dt = Math.min(0.1, Math.max(0.001, (now - (analyser.lastNow || now)) / 1000));
  analyser.lastNow = now;

  let bassRaw = 0;
  let levelRaw = 0;
  let punchRaw = 0;

  if (state.demo) {
    // ДЕМО: ритм 128 BPM, без звука
    const bpm = 128;
    const beat = 60 / bpm;
    const beats = now / 1000 / beat;
    const phase = beats % 1;
    const kickEnv = Math.exp(-phase * 9);
    const swing = 0.55 + 0.45 * Math.sin((now / 1000) * 2.2);
    bassRaw = clamp(kickEnv * 0.9 * swing + 0.25, 0, 1);
    punchRaw = kickEnv;
    levelRaw = clamp(0.35 + kickEnv * 0.5 + Math.sin(now / 640) * 0.08, 0, 1);
    const beatIndex = Math.floor(beats);
    if (phase < 0.06 && beatIndex !== analyser.lastDemoBeat) {
      analyser.lastDemoBeat = beatIndex;
      if (beats > 1) registerKick(0.45 + kickEnv * 0.5, beat * 1000, now);
    }
    state.bpm = bpm;

    // синтетический спектр, чтобы полоски жили
    if (!analyser.freqSm) analyser.freqSm = new Float32Array(1024);
    const bins = analyser.freqSm.length;
    for (let i = 1; i < bins; i++) {
      const f = i / bins;
      let v = Math.pow(1 - f, 2.4) * (0.22 + kickEnv * 0.95);
      v += Math.pow(Math.max(0, 1 - Math.abs(f - 0.16) / 0.07), 2) * 0.18;
      v += Math.pow(Math.max(0, 1 - Math.abs(f - 0.33) / 0.05), 2) * 0.1;
      v *= 0.72 + 0.28 * Math.sin(now / 240 + i * 0.45);
      analyser.freqSm[i] = lerp(analyser.freqSm[i], clamp(v, 0, 1), 0.45);
    }
  } else if (audio.analyser && state.playing) {
    const an = audio.analyser;
    an.getByteFrequencyData(audio.freq);
    an.getFloatFrequencyData(audio.fdBuf);

    if (!audio.binHz) audio.binHz = audio.ctx.sampleRate / an.fftSize;
    const binHz = audio.binHz;
    const lo = Math.max(1, Math.floor(28 / binHz));
    const hi = Math.min(audio.freq.length - 2, Math.ceil(140 / binHz));

    // мощность низа в дБ
    let pow = 0;
    for (let i = lo; i <= hi; i++) {
      const db = Number.isFinite(audio.fdBuf[i]) ? audio.fdBuf[i] : -160;
      const amp = Math.pow(10, db / 20);
      pow += amp * amp;
    }
    const bassDb = 10 * Math.log10(pow / (hi - lo + 1) + 1e-12);

    // спектральный поток = сила атаки (живёт даже при перегруженном басе)
    const firstFrame = !analyser.prevFd || analyser.prevFd.length !== audio.fdBuf.length;
    if (firstFrame) {
      analyser.prevFd = new Float32Array(audio.fdBuf.length).fill(-160);
      analyser.fluxAvg = 0;
      analyser.fluxMax = 1;
    }
    let flux = 0;
    const top = Math.min(audio.fdBuf.length - 1, 280);
    for (let i = 1; i < top; i++) {
      const cur = Number.isFinite(audio.fdBuf[i]) ? audio.fdBuf[i] : -160;
      const prev = analyser.prevFd[i];
      const d = cur - prev;
      if (d > 0 && !firstFrame) flux += d;
      analyser.prevFd[i] = cur;
    }
    flux /= top - 1;

    analyser.fluxAvg = lerp(analyser.fluxAvg || 0, flux, 0.08);
    analyser.fluxMax = Math.max(flux, (analyser.fluxMax || 1) * 0.985);
    const denom = Math.max(1.5, analyser.fluxMax * 0.55);
    punchRaw = clamp((flux - analyser.fluxAvg * 0.85) / denom, 0, 1.2);

    // адаптивная шкала абсолютного баса (дБ).
    // Тишина (поток не отдаёт звук) не должна читаться как «бас в потолке».
    if (bassDb < -100) {
      bassRaw = 0;
      analyser.silent = true;
      analyser.dbHi = -60;
      analyser.dbLo = -80;
    } else {
      if (analyser.silent || analyser.dbHi === undefined) {
        analyser.silent = false;
        analyser.dbHi = bassDb + 2;
        analyser.dbLo = bassDb - 14;
      }
      analyser.dbHi = Math.max(bassDb, analyser.dbHi - 0.02);
      analyser.dbLo = Math.min(bassDb, analyser.dbLo + 0.008);
      const span = Math.max(9, analyser.dbHi - analyser.dbLo);
      bassRaw = clamp((bassDb - analyser.dbLo) / span, 0, 1);
    }

    let all = 0;
    for (let i = 1; i < audio.freq.length; i++) all += audio.freq[i];
    levelRaw = all / (audio.freq.length - 1) / 255;

    // сглаженный спектр для полосок
    if (!analyser.freqSm || analyser.freqSm.length !== audio.freq.length) {
      analyser.freqSm = new Float32Array(audio.freq.length);
    }
    for (let i = 1; i < audio.freq.length; i++) {
      analyser.freqSm[i] = lerp(analyser.freqSm[i], audio.freq[i] / 255, 0.35);
    }
  }

  // абсолютный бас: быстрая атака, плавный спад
  analyser.bassFast = bassRaw > analyser.bassFast
    ? lerp(analyser.bassFast, bassRaw, 0.55)
    : lerp(analyser.bassFast, bassRaw, 0.12);
  analyser.bassSlow = lerp(analyser.bassSlow, bassRaw, 0.05);
  analyser.bassSm = clamp(lerp(analyser.bassSm, analyser.bassFast, 0.25), 0, 1);
  analyser.levelSm = lerp(analyser.levelSm, levelRaw, 0.12);

  // «удар»: быстрый подъём, спад за ~150 мс
  analyser.punch = Math.max(punchRaw, analyser.punch * Math.exp(-dt * 6.5));

  if (
    state.playing &&
    punchRaw > 0.34 &&
    now - analyser.kickAt > 170
  ) {
    registerKick(clamp(0.28 + punchRaw * 0.75, 0.25, 1), now - analyser.kickAt, now);
  }

  state.bass = Number.isFinite(analyser.bassSm) ? analyser.bassSm : 0;
  state.punch = Number.isFinite(analyser.punch) ? clamp(analyser.punch, 0, 1) : 0;
  state.level = Number.isFinite(analyser.levelSm) ? analyser.levelSm : 0;
  if (state.bass > state.maxBass) state.maxBass = state.bass;
}

function registerKick(strength, interval, now) {
  analyser.kickAt = now;
  analyser.kickStrength = strength;
  state.bassPeak = Math.max(state.bassPeak, strength);

  if (interval > 220 && interval < 1400) {
    analyser.kickTimes.push(interval);
    if (analyser.kickTimes.length > 12) analyser.kickTimes.shift();
    if (analyser.kickTimes.length >= 4) {
      const sorted = [...analyser.kickTimes].sort((a, b) => a - b);
      const med = sorted[Math.floor(sorted.length / 2)];
      const bpm = clamp(Math.round(60000 / med), 60, 200);
      state.bpm = state.bpm ? Math.round(lerp(state.bpm, bpm, 0.35)) : bpm;
    }
  }

  viz.onKick(strength);
}

/* ------------------------------------------------------------------ *
 *  ВИЗУАЛИЗАТОРЫ
 *  Один холст, пять видов: радиал, полоски, труба, матрица, луч.
 * ------------------------------------------------------------------ */
const VIEWS = ['radial', 'bars', 'tunnel', 'matrix', 'scope'];
const MATRIX_GLYPHS =
  '01ｱｲｳｴｵｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄﾅﾆﾇﾈﾉﾊﾋﾌﾍﾎ0123456789АБВГДЕЖЗИКЛМНОПРСТУФХЦЧШ#$%&*+=';
const safe = (v, d = 0) => (Number.isFinite(v) ? v : d);

class Visualizer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.w = 0;
    this.h = 0;
    this.dpr = 1;
    this.t = 0;
    this.rot = 0;
    this.gridOffset = 0;
    this.rings = [];
    this.parts = [];
    this.radialBars = new Float32Array(96);
    this.bars = new Float32Array(64);
    this.peaks = new Float32Array(64);
    this.cols = [];
    this.colsKey = '';
    this.shake = 0;
    this.flash = 0;
    this.scanY = 0;
    this.tunnelPhase = 0;
    this.tunnelPulse = 0;
    this.matrixFlash = 0;
    this.scopePop = 0;
    this.resize();
    new ResizeObserver(() => this.resize()).observe(canvas.parentElement);
  }

  resize() {
    const rect = this.canvas.parentElement.getBoundingClientRect();
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.w = Math.max(1, Math.round(rect.width));
    this.h = Math.max(1, Math.round(rect.height));
    this.canvas.width = Math.round(this.w * this.dpr);
    this.canvas.height = Math.round(this.h * this.dpr);
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.cols = [];
    this.colsKey = '';
  }

  base() {
    return Math.min(this.w, this.h) * 0.5;
  }

  reset() {
    this.rings = [];
    this.parts = [];
    this.cols = [];
    this.colsKey = '';
  }

  onKick(strength) {
    const s = strength * (0.35 + state.intensity / 11);

    if (state.view === 'radial') {
      this.rings.push({ r: this.base() * 0.9, a: 1, w: 2 + s * 4 });
      if (this.rings.length > 9) this.rings.shift();
    }
    if (state.view === 'tunnel') this.tunnelPulse = Math.min(1.6, this.tunnelPulse + s * 1.4);
    if (state.view === 'matrix') this.matrixFlash = 1;
    if (state.view === 'scope') this.scopePop = Math.min(1, this.scopePop + s);

    const count = Math.round(4 + s * 20);
    for (let i = 0; i < count; i++) {
      const ang = rand(0, Math.PI * 2);
      const sp = rand(40, 160) * (0.5 + s);
      this.parts.push({
        x: this.w / 2,
        y: this.h * 0.47,
        vx: Math.cos(ang) * sp,
        vy: Math.sin(ang) * sp * 0.7,
        life: rand(0.5, 1.3),
        age: 0,
        size: rand(1, 2.6),
        color: PALETTES[state.mode].spark[(Math.random() * 4) | 0],
      });
    }
    if (this.parts.length > 260) this.parts.splice(0, this.parts.length - 260);

    this.shake = Math.min(10, this.shake + s * 9);
    this.flash = Math.min(0.55, this.flash + s * 0.5);
  }

  idleWave(p) {
    const t = this.t;
    const a = p * Math.PI * 2;
    return (
      Math.sin(a * 2 + t * 1.5) * (0.3 + this.bass * 0.5) +
      Math.sin(a * 5 - t * 2.2) * 0.16 +
      Math.sin(a * 9 + t * 3.1) * 0.07
    );
  }

  draw(dt) {
    const { ctx, w, h } = this;
    const pal = PALETTES[state.mode] || PALETTES.crt;
    const bass = clamp(safe(analyser.bassSm), 0, 1);
    const punch = clamp(safe(analyser.punch), 0, 1);
    const level = clamp(safe(analyser.levelSm), 0, 1);

    this.pal = pal;
    this.bass = bass;
    this.punch = punch;
    this.level = level;
    this.t += dt;
    this.cx = w / 2;
    this.cy = h * 0.46;
    this.baseR = Math.min(w, h) * 0.2;

    if (state.view === 'scope') {
      // фосфорный шлейф: не стираем, а медленно гасим
      ctx.fillStyle = 'rgba(0,0,0,0.62)';
      ctx.fillRect(0, 0, w, h);
    } else {
      ctx.clearRect(0, 0, w, h);
    }

    if (state.view === 'bars') this.drawBars(dt);
    else if (state.view === 'tunnel') this.drawTunnel(dt);
    else if (state.view === 'matrix') this.drawMatrix(dt);
    else if (state.view === 'scope') this.drawScope(dt);
    else this.drawRadial(dt);

    this.drawSparks(dt);
    this.drawScan(dt);

    /* вибрация сцены */
    this.shake *= Math.pow(0.001, dt);
    if (this.shake > 0.2) {
      this.canvas.style.transform = `translate(${rand(-this.shake, this.shake) * 0.4}px, ${rand(-this.shake, this.shake) * 0.3}px)`;
    } else if (this.canvas.style.transform) {
      this.canvas.style.transform = '';
    }

    this.flash = Math.max(0, this.flash - dt * 1.6);
    if (flashEl) flashEl.style.opacity = String(this.flash);
  }

  /* ---------------------------------------------------------------- *
   *  1. РАДИАЛ — кольца спектра, пол-сетка, вращающийся текст
   * ---------------------------------------------------------------- */
  drawRadial(dt) {
    const { ctx, w, h, pal, bass, punch, level } = this;
    const cx = this.cx;
    const cy = this.cy;
    const baseR = this.baseR;

    /* сетка пола */
    const horizon = h * 0.68;
    this.gridOffset = (this.gridOffset + dt * (0.35 + bass * 1.6 + punch * 3.4)) % 1;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, horizon, w, h - horizon);
    ctx.clip();
    ctx.lineWidth = 1;

    for (let i = -10; i <= 10; i++) {
      const xb = cx + i * (w * 0.11);
      ctx.strokeStyle = rgba(pal.grid, 0.1 + bass * 0.16);
      ctx.beginPath();
      ctx.moveTo(cx, horizon);
      ctx.lineTo(xb, h + 40);
      ctx.stroke();
    }
    for (let k = 0; k < 18; k++) {
      const z = ((k + this.gridOffset) / 18) ** 2.3;
      const y = horizon + z * (h - horizon) * 1.05;
      const a = (1 - z) * (0.26 + bass * 0.24);
      ctx.strokeStyle = rgba(pal.grid, clamp(a, 0, 0.62));
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }
    ctx.restore();

    /* радиальный спектр */
    const N = this.radialBars.length;
    this.rot += dt * (0.09 + level * 0.85);
    const src = analyser.freqSm;
    if (src) {
      for (let i = 0; i < N; i++) {
        const t = i / N;
        const idx = Math.max(1, Math.floor(Math.pow(t, 1.7) * src.length * 0.62));
        const v = clamp(safe(src[idx]), 0, 1);
        this.radialBars[i] = lerp(this.radialBars[i], v, 0.45);
      }
    } else {
      for (let i = 0; i < N; i++) this.radialBars[i] *= 0.9;
    }

    const r0 = baseR * 1.02;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(this.rot);
    for (let i = 0; i < N; i++) {
      const ang = (i / N) * Math.PI * 2;
      const v = this.radialBars[i];
      const len = baseR * (0.04 + v * 0.8) * (0.8 + state.intensity * 0.035);
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      const x1 = ca * r0;
      const y1 = sa * r0;
      const x2 = ca * (r0 + len);
      const y2 = sa * (r0 + len);

      const mix = i / N;
      const col = [
        lerp(pal.barA[0], pal.barB[0], mix),
        lerp(pal.barA[1], pal.barB[1], mix),
        lerp(pal.barA[2], pal.barB[2], mix),
      ];

      ctx.strokeStyle = rgba(col, 0.2 + v * 0.75);
      ctx.lineWidth = 1.2 + v * 4;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();

      if (v > 0.55) {
        ctx.strokeStyle = rgba([255, 255, 255], (v - 0.55) * 0.9);
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.stroke();
      }
    }
    ctx.restore();

    /* вращающийся текст вокруг ядра */
    const ringText = '★ ЕБАШИТ ★ СА6_НА_ПОЛНУЮ ★ БАСЫ 24/7 ★ ЕБАШИТ ★ ';
    const chars = [...ringText];
    const textR = baseR * 2.0;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(-this.rot * 0.36);
    ctx.font = '700 9px Consolas, "Courier New", monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let i = 0; i < chars.length; i++) {
      const a = (i / chars.length) * Math.PI * 2;
      const px = Math.sin(a) * textR;
      const py = -Math.cos(a) * textR;
      ctx.fillStyle = rgba(pal.barA, 0.22 + bass * 0.45);
      ctx.fillText(chars[i], px, py);
    }
    ctx.restore();

    /* осциллограмма */
    if (audio.time && state.playing && !state.demo && audio.analyser) {
      audio.analyser.getByteTimeDomainData(audio.time);
      const step = Math.max(1, Math.floor(audio.time.length / 220));
      ctx.save();
      ctx.beginPath();
      const amp = h * (0.05 + bass * 0.16);
      for (let i = 0, x = 0; i < audio.time.length; i += step, x++) {
        const y = cy + ((audio.time[i] - 128) / 128) * amp;
        const px = (x / (audio.time.length / step)) * w;
        if (i === 0) ctx.moveTo(px, y);
        else ctx.lineTo(px, y);
      }
      ctx.strokeStyle = rgba(pal.barA, 0.34 + bass * 0.3);
      ctx.lineWidth = 1.2;
      ctx.shadowBlur = 12;
      ctx.shadowColor = rgba(pal.barA, 0.8);
      ctx.stroke();
      ctx.restore();
      ctx.shadowBlur = 0;
    }

    /* кольца от баса */
    for (let i = this.rings.length - 1; i >= 0; i--) {
      const rg = this.rings[i];
      rg.r += dt * (140 + bass * 420);
      rg.a -= dt * 1.25;
      if (rg.a <= 0) {
        this.rings.splice(i, 1);
        continue;
      }
      ctx.beginPath();
      ctx.arc(cx, cy, rg.r, 0, Math.PI * 2);
      ctx.strokeStyle = rgba(pal.ring, rg.a * 0.55);
      ctx.lineWidth = rg.w * rg.a;
      ctx.stroke();
    }

    /* ядро */
    const coreR = baseR * (0.7 + bass * 0.22 + punch * 0.34);
    const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, coreR * 1.9);
    grad.addColorStop(0, rgba([255, 255, 255], 0.98));
    grad.addColorStop(0.12, rgba(pal.core, 0.95));
    grad.addColorStop(0.42, rgba(pal.core, 0.34));
    grad.addColorStop(1, rgba(pal.core, 0));
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(cx, cy, coreR * 1.9, 0, Math.PI * 2);
    ctx.fill();

    // хромированный обод ядра
    const rimR = baseR * (1.12 + punch * 0.06);
    ctx.beginPath();
    ctx.arc(cx, cy, rimR, 0, Math.PI * 2);
    ctx.strokeStyle = rgba(pal.barA, 0.3 + bass * 0.25 + punch * 0.4);
    ctx.lineWidth = 1.6;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(cx, cy, rimR - 7, 0, Math.PI * 2);
    ctx.strokeStyle = rgba(pal.ring, 0.14 + bass * 0.2 + punch * 0.25);
    ctx.lineWidth = 1;
    ctx.setLineDash([2, 6]);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  /* ---------------------------------------------------------------- *
   *  2. ПОЛОСКИ — винамповский анализатор с хвостами и пиками
   * ---------------------------------------------------------------- */
  drawBars(dt) {
    const { ctx, w, h, pal, bass, punch } = this;
    const src = analyser.freqSm;

    const N = clamp(Math.floor(w / 10), 16, 90);
    if (this.bars.length !== N) {
      this.bars = new Float32Array(N);
      this.peaks = new Float32Array(N);
    }

    const bottom = h * 0.88;
    const top = h * 0.14;
    const span = bottom - top;
    const bw = w / N;
    const gap = Math.min(4, bw * 0.3);
    const bins = src ? src.length : 1;

    /* разметка */
    ctx.lineWidth = 1;
    for (let g = 0; g <= 4; g++) {
      const y = top + (span * g) / 4;
      ctx.strokeStyle = rgba(pal.grid, 0.09 + bass * 0.07);
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }
    ctx.strokeStyle = rgba(pal.grid, 0.3 + bass * 0.2);
    ctx.beginPath();
    ctx.moveTo(0, bottom + 1);
    ctx.lineTo(w, bottom + 1);
    ctx.stroke();

    const grad = ctx.createLinearGradient(0, bottom, 0, top);
    grad.addColorStop(0, rgba(pal.barB, 0.95));
    grad.addColorStop(0.45, rgba(pal.barA, 0.95));
    grad.addColorStop(1, rgba([255, 255, 255], 0.9));

    /* нормализация: даже тихий кусок должен заполнять экран */
    if (!this.tmpBars || this.tmpBars.length < N) this.tmpBars = new Float32Array(128);
    const vals = this.tmpBars;
    let maxV = 0.05;
    for (let i = 0; i < N; i++) {
      const t = i / (N - 1);
      const idx = Math.max(1, Math.floor(Math.pow(t, 2.1) * bins * 0.62));
      const v = src ? clamp(safe(src[idx]), 0, 1) : 0;
      vals[i] = v;
      if (v > maxV) maxV = v;
    }
    const gain = 1 / Math.max(0.45, maxV);

    for (let i = 0; i < N; i++) {
      const t = i / (N - 1);
      const raw = clamp(vals[i] * gain * (0.86 + bass * 0.3), 0, 1);
      const target = clamp(Math.pow(raw, 0.85) + punch * 0.22 * (1 - t), 0, 1);

      this.bars[i] = Math.max(target, this.bars[i] - dt * 1.9);
      if (this.bars[i] > this.peaks[i]) this.peaks[i] = this.bars[i];
      else this.peaks[i] = Math.max(0, this.peaks[i] - dt * 1.1);
      this.peaks[i] = Math.min(this.peaks[i], this.bars[i] + 0.22);

      const x = i * bw;
      const bh = Math.max(1, this.bars[i] * span);

      ctx.globalAlpha = 0.45 + this.bars[i] * 0.55;
      ctx.fillStyle = grad;
      ctx.fillRect(x + gap / 2, bottom - bh, bw - gap, bh);

      // блик
      ctx.globalAlpha = 0.2 + this.bars[i] * 0.4;
      ctx.fillStyle = 'rgba(255,255,255,0.55)';
      ctx.fillRect(x + gap / 2, bottom - bh, Math.max(1, (bw - gap) * 0.2), bh);

      // отражение
      ctx.globalAlpha = 0.1 + this.bars[i] * 0.12;
      ctx.fillStyle = rgba(pal.barB);
      ctx.fillRect(x + gap / 2, bottom + 3, bw - gap, Math.min(bh * 0.3, h - bottom - 4));

      // пик
      if (this.peaks[i] > 0.02) {
        if (this.peaks[i] > this.bars[i] + 0.02) {
          ctx.globalAlpha = 0.15;
          ctx.fillStyle = rgba(pal.barA);
          ctx.fillRect(
            x + bw * 0.5 - 0.5,
            bottom - this.peaks[i] * span,
            1,
            (this.peaks[i] - this.bars[i]) * span,
          );
        }
        ctx.globalAlpha = 0.85;
        ctx.fillStyle = rgba([255, 255, 255], 0.85);
        ctx.fillRect(x + gap / 2, bottom - this.peaks[i] * span - 2, bw - gap, 2);
      }
    }
    ctx.globalAlpha = 1;
  }

  /* ---------------------------------------------------------------- *
   *  3. ТРУБА — квадратные кольца летят в центр, бас разгоняет
   * ---------------------------------------------------------------- */
  drawTunnel(dt) {
    const { ctx, w, h, pal, bass, punch, level } = this;
    const cx = w / 2;
    const cy = h * 0.5;
    const R = Math.hypot(w, h) * 0.55;

    this.tunnelPhase = (this.tunnelPhase + dt * (0.2 + bass * 1.1 + punch * 1.6)) % 1;
    this.tunnelPulse = Math.max(0, this.tunnelPulse - dt * 2.4);
    const rot = this.t * (0.18 + level * 0.5);

    ctx.save();
    ctx.translate(cx, cy);

    // лучи из центра
    ctx.lineWidth = 1;
    for (let k = 0; k < 4; k++) {
      const a = rot + (k / 4) * Math.PI * 2 + Math.PI / 4;
      ctx.strokeStyle = rgba(pal.barA, 0.05 + bass * 0.12);
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(Math.cos(a) * R * 1.7, Math.sin(a) * R * 1.7);
      ctx.stroke();
    }

    // уходящие квадраты
    const N = 30;
    for (let i = N - 1; i >= 0; i--) {
      const z = (i + this.tunnelPhase) / N;
      const s = Math.pow(z, 2.2) * R * (1 + this.tunnelPulse * 0.05);
      if (s < 2) continue;
      const a = clamp((1 - z) * (0.55 + bass * 0.4) + punch * 0.12, 0, 0.92);
      ctx.strokeStyle = rgba(i % 2 ? pal.barA : pal.ring, a);
      ctx.lineWidth = 1 + (1 - z) * 2.2;
      ctx.save();
      ctx.rotate(rot + z * 1.4);
      ctx.strokeRect(-s, -s, s * 2, s * 2);
      ctx.restore();
    }

    // засечки по спектру на внешнем кольце
    const src = analyser.freqSm;
    if (src) {
      const N2 = 72;
      for (let i = 0; i < N2; i++) {
        const t = i / N2;
        const idx = Math.max(1, Math.floor(Math.pow(t, 1.6) * src.length * 0.7));
        const v = clamp(safe(src[idx]), 0, 1);
        const ang = (i / N2) * Math.PI * 2 - Math.PI / 2;
        const r0 = R * 0.7;
        const r1 = r0 + 5 + v * 26 * (0.7 + bass * 0.6);
        ctx.strokeStyle = rgba(pal.barA, 0.18 + v * 0.6);
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.moveTo(Math.cos(ang) * r0, Math.sin(ang) * r0);
        ctx.lineTo(Math.cos(ang) * r1, Math.sin(ang) * r1);
        ctx.stroke();
      }
    }

    // ядро
    const coreR = 14 + bass * 26 + punch * 22 + this.tunnelPulse * 10;
    const g = ctx.createRadialGradient(0, 0, 0, 0, 0, coreR * 2.6);
    g.addColorStop(0, rgba([255, 255, 255], 0.95));
    g.addColorStop(0.25, rgba(pal.core, 0.7));
    g.addColorStop(1, rgba(pal.core, 0));
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(0, 0, coreR * 2.6, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  /* ---------------------------------------------------------------- *
   *  4. МАТРИЦА — падающие глифы, бас гонит поток
   * ---------------------------------------------------------------- */
  drawMatrix(dt) {
    const { ctx, w, h, pal, bass, punch } = this;
    const CELL = w < 420 ? 12 : 14;
    const cols = Math.max(6, Math.floor(w / CELL));
    const rows = Math.max(6, Math.ceil(h / CELL) + 1);
    const key = cols + 'x' + rows;

    if (this.colsKey !== key) {
      this.colsKey = key;
      this.cols = Array.from({ length: cols }, () => ({
        y: Math.random() * rows,
        sp: 0.5 + Math.random() * 1.1,
        len: 5 + Math.floor(Math.random() * 11),
        chars: Array.from(
          { length: 24 },
          () => MATRIX_GLYPHS[(Math.random() * MATRIX_GLYPHS.length) | 0],
        ),
      }));
    }
    this.matrixFlash = Math.max(0, this.matrixFlash - dt * 2.2);

    ctx.font = `700 ${CELL - 2}px Consolas, "Courier New", monospace`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    const speed = (2.5 + bass * 14 + punch * 20) * clamp(state.intensity / 7, 0.4, 2);

    for (let c = 0; c < cols; c++) {
      const col = this.cols[c];
      col.y += dt * speed * col.sp;
      if (col.y - col.len > rows) {
        col.y = -Math.random() * 3;
        col.len = 5 + Math.floor(Math.random() * 11);
        col.sp = 0.5 + Math.random() * 1.1;
      }

      const head = Math.floor(col.y);
      const x = c * CELL + CELL / 2;

      for (let k = 0; k < col.len; k++) {
        const row = head - k;
        if (row < 0 || row > rows) continue;
        const fade = 1 - k / col.len;

        if (k === 0) {
          ctx.fillStyle = rgba([240, 255, 245], 0.7 + this.matrixFlash * 0.3);
          ctx.shadowBlur = 10;
          ctx.shadowColor = rgba(pal.core, 0.95);
        } else {
          ctx.fillStyle = rgba(pal.core, clamp(fade * (0.35 + bass * 0.6), 0, 0.92));
          ctx.shadowBlur = 0;
        }

        const ch = col.chars[(row * 7 + c * 3) % col.chars.length];
        ctx.fillText(ch, x, row * CELL + CELL / 2);
      }
    }
    ctx.shadowBlur = 0;

    if (this.matrixFlash > 0.01) {
      ctx.fillStyle = rgba(pal.core, this.matrixFlash * 0.07);
      ctx.fillRect(0, 0, w, h);
    }

    // редкая смена глифов, чтобы не залипало
    if (Math.random() < 0.3) {
      const col = this.cols[(Math.random() * this.cols.length) | 0];
      col.chars[(Math.random() * col.chars.length) | 0] =
        MATRIX_GLYPHS[(Math.random() * MATRIX_GLYPHS.length) | 0];
    }
  }

  /* ---------------------------------------------------------------- *
   *  5. ЛУЧ — осциллограф/лиссажу с фосфорным хвостом
   * ---------------------------------------------------------------- */
  drawScope(dt) {
    const { ctx, w, h, pal, bass, punch, level } = this;
    const cx = w / 2;
    const cy = h * 0.5;
    const R = Math.min(w, h) * 0.32;
    this.scopePop = Math.max(0, this.scopePop - dt * 2.4);

    /* прицел */
    ctx.lineWidth = 1;
    ctx.strokeStyle = rgba(pal.grid, 0.1 + bass * 0.1);
    for (let k = 1; k <= 3; k++) {
      ctx.beginPath();
      ctx.arc(cx, cy, R * (k / 3), 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.moveTo(cx - R * 1.18, cy);
    ctx.lineTo(cx + R * 1.18, cy);
    ctx.moveTo(cx, cy - R * 1.18);
    ctx.lineTo(cx, cy + R * 1.18);
    ctx.stroke();

    /* радарная развёртка */
    const sweep = this.t * (1.1 + bass * 1.6);
    const sg = ctx.createLinearGradient(cx, cy, cx + Math.cos(sweep) * R * 1.2, cy + Math.sin(sweep) * R * 1.2);
    sg.addColorStop(0, rgba(pal.core, 0.4));
    sg.addColorStop(1, rgba(pal.core, 0));
    ctx.strokeStyle = sg;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + Math.cos(sweep) * R * 1.15, cy + Math.sin(sweep) * R * 1.15);
    ctx.stroke();

    /* форма сигнала: полярная развёртка (поток моно, L/R-лиссаж не из чего делать) */
    const live = state.playing && !state.demo && audio.analyser && audio.time;
    const N = 240;

    // сглаженная волна: без неё живой поток превращается в кашу из точек
    let wave = null;
    if (live) {
      if (!this.wave || this.wave.length !== N + 1) this.wave = new Float32Array(N + 1);
      wave = this.wave;
      const len = audio.time.length;
      const step = len / N;
      for (let i = 0; i <= N; i++) {
        let acc = 0;
        const base = Math.floor(i * step);
        for (let k = 0; k < 9; k++) acc += (audio.time[(base + k) % len] - 128) / 128;
        wave[i] = acc / 9;
      }
    }

    const wv = (i) => (wave ? wave[i % N] : this.idleWave(i / N) * 1.3);

    ctx.save();
    for (let pass = 0; pass < 2; pass++) {
      const scale = pass === 0 ? 1 : 0.62;
      const twist = pass === 0 ? 0 : 0.35;
      const R2 = R * scale * (1 + this.scopePop * 0.06);
      ctx.beginPath();
      for (let i = 0; i <= N; i++) {
        const a = (i / N) * Math.PI * 2 + twist - Math.PI / 2;
        const r = R2 * (0.58 + clamp(wv(i), -1, 1) * 0.34 + bass * 0.1);
        const x = cx + Math.cos(a) * r;
        const y = cy + Math.sin(a) * r;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
      ctx.strokeStyle =
        pass === 0 ? rgba(pal.barA, 0.85) : rgba(pal.ring, 0.2 + punch * 0.26);
      ctx.lineWidth = pass === 0 ? 1.6 + punch * 1.8 : 1;
      ctx.shadowBlur = pass === 0 ? 12 : 0;
      ctx.shadowColor = rgba(pal.core, 0.9);
      ctx.stroke();
    }
    ctx.restore();
    ctx.shadowBlur = 0;

    /* бегунок уровня по внешнему кругу */
    const ang = -Math.PI / 2 + level * Math.PI * 2;
    const rr = R * 1.1;
    const dx = cx + Math.cos(ang) * rr;
    const dy = cy + Math.sin(ang) * rr;
    ctx.fillStyle = rgba(pal.ring, 0.9);
    ctx.beginPath();
    ctx.arc(dx, dy, 3 + punch * 4, 0, Math.PI * 2);
    ctx.fill();
  }

  /* ---------------------------------------------------------------- *
   *  Общие слои
   * ---------------------------------------------------------------- */
  drawSparks(dt) {
    const ctx = this.ctx;
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    for (let i = this.parts.length - 1; i >= 0; i--) {
      const p = this.parts[i];
      p.age += dt;
      if (p.age >= p.life) {
        this.parts.splice(i, 1);
        continue;
      }
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vy += 90 * dt;
      p.vx *= 0.985;
      const k = 1 - p.age / p.life;
      ctx.globalAlpha = k;
      ctx.fillStyle = p.color;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.size * (0.4 + k), 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  drawScan(dt) {
    const { ctx, w, h, pal, bass } = this;
    this.scanY = (this.scanY + dt * (0.06 + bass * 0.1)) % 1;
    const sy = this.scanY * h;
    const lg = ctx.createLinearGradient(0, sy - 30, 0, sy + 30);
    lg.addColorStop(0, 'rgba(255,255,255,0)');
    lg.addColorStop(0.5, rgba(pal.barA, 0.05 + bass * 0.06));
    lg.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = lg;
    ctx.fillRect(0, sy - 30, w, 60);
  }
}

/* ------------------------------------------------------------------ *
 *  Искры за курсором (2011 style)
 * ------------------------------------------------------------------ */
class CursorFx {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.parts = [];
    this.last = 0;
    this.resize();
    window.addEventListener('resize', () => this.resize());
    window.addEventListener(
      'pointermove',
      (e) => {
        const now = performance.now();
        if (now - this.last < 26) return;
        this.last = now;
        if (this.parts.length > 90) return;
        const pal = PALETTES[state.mode].spark;
        for (let i = 0; i < 2; i++) {
          this.parts.push({
            x: e.clientX,
            y: e.clientY,
            vx: rand(-26, 26),
            vy: rand(-30, 6),
            life: rand(0.45, 0.95),
            age: 0,
            size: rand(1.2, 3.2),
            color: pal[(Math.random() * pal.length) | 0],
          });
        }
      },
      { passive: true },
    );
  }

  resize() {
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.canvas.width = Math.round(window.innerWidth * this.dpr);
    this.canvas.height = Math.round(window.innerHeight * this.dpr);
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
  }

  draw(dt) {
    if (!this.parts.length && !this.dirty) return;
    const ctx = this.ctx;
    ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
    this.dirty = false;
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    for (let i = this.parts.length - 1; i >= 0; i--) {
      const p = this.parts[i];
      p.age += dt;
      if (p.age >= p.life) {
        this.parts.splice(i, 1);
        continue;
      }
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vy += 26 * dt;
      const k = 1 - p.age / p.life;
      ctx.globalAlpha = k * 0.9;
      ctx.fillStyle = p.color;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.size * k, 0, Math.PI * 2);
      ctx.fill();
      this.dirty = true;
    }
    ctx.restore();
  }
}

/* ------------------------------------------------------------------ *
 *  DOM
 * ------------------------------------------------------------------ */
const flashEl = $('#flash');
const vizCanvas = $('#viz');
const fxCanvas = $('#fx');
const viz = new Visualizer(vizCanvas);
const cursorFx = new CursorFx(fxCanvas);

const playBtn = $('#playBtn');
const playLabel = $('#playLabel');
const signalEl = $('#signal');
const connDot = $('#connDot');
const connText = $('#connText');
const nowTitle = $('#nowTitle');
const nowArtist = $('#nowArtist');
const bassNum = $('#bassNum');
const readHz = $('#readHz');
const readBpm = $('#readBpm');
const readLevel = $('#readLevel');
const historyList = $('#historyList');
const historyCount = $('#historyCount');
const ledsEl = $('#leds');
const artEq = $$('.art__eq i');
const demoBtn = $('#demoBtn');
const toastEl = $('#toast');

/* LED-полоска */
const LEDS = 24;
const ledNodes = [];
for (let i = 0; i < LEDS; i++) {
  const el = document.createElement('i');
  el.className = 'led';
  ledsEl.appendChild(el);
  ledNodes.push(el);
}

/* ------------------------------------------------------------------ *
 *  UI-хелперы
 * ------------------------------------------------------------------ */
let toastTimer = 0;
function toast(msg, ms = 2600) {
  toastEl.textContent = msg;
  toastEl.classList.add('is-shown');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('is-shown'), ms);
}

function setPlayUI() {
  playBtn.classList.toggle('is-playing', state.playing);
  playBtn.setAttribute('aria-pressed', String(state.playing));
  playBtn.setAttribute('aria-label', state.playing ? 'Остановить радио' : 'Включить радио');
  playLabel.textContent = state.playing ? 'СТОП' : 'ЕБАШИТЬ';
  signalEl.classList.toggle('is-off', !state.playing);
  $('#artDisc').classList.toggle('is-spinning', state.playing);
}

function setConn(kind, text) {
  connText.textContent = text;
  connDot.className = 'dot';
  if (kind === 'live') connDot.classList.add('is-live');
  if (kind === 'err') connDot.classList.add('is-err');
  const liveText = $('#liveText');
  if (liveText) {
    if (kind === 'live') liveText.textContent = 'LIVE';
    else if (kind === 'err') liveText.textContent = 'OFFLINE';
    else liveText.textContent = 'TUNE…';
  }
}

/**
 * Ставит заливку и ползунок трекбара по значению input.
 * Возвращает процент 0..100.
 */
function syncSlider(input) {
  const min = Number(input.min) || 0;
  const max = Number(input.max) || 100;
  const pct = clamp(((Number(input.value) - min) / (max - min)) * 100, 0, 100);
  const slider = input.closest('.slider');
  if (slider) slider.style.setProperty('--p', pct + '%');
  return pct;
}

/* ------------------------------------------------------------------ *
 *  Текущий трек / история / статистика
 * ------------------------------------------------------------------ */
const seenTracks = new Set();
let historyItems = [];

function renderHistory() {
  historyList.innerHTML = '';
  if (!historyItems.length) {
    const li = document.createElement('li');
    li.className = 'history__empty';
    li.textContent = STATIC_MODE ? '—' : 'пока тихо… включи эфир';
    historyList.appendChild(li);
    historyCount.textContent = '0';
    return;
  }
  historyItems.slice(0, 10).forEach((t, i) => {
    const li = document.createElement('li');
    li.className = 'history__item';

    const n = document.createElement('span');
    n.className = 'history__n';
    n.textContent = pad(i + 1, 2);

    const box = document.createElement('span');
    const title = document.createElement('span');
    title.className = 'history__t';
    title.textContent = t.title || 'без названия';
    box.appendChild(title);

    if (t.artist) {
      const a = document.createElement('span');
      a.className = 'history__a';
      a.textContent = t.artist;
      box.appendChild(a);
    }

    li.append(n, box);
    historyList.appendChild(li);
  });
  historyCount.textContent = String(historyItems.length);
}

function applyNowPlaying(data) {
  const title = (data.title || '').trim();
  const artist = (data.artist || '').trim();
  if (!title) {
    nowTitle.textContent = 'ЖИВОЙ ЭФИР';
    nowArtist.textContent = 'EBASHIT';
    return;
  }
  nowTitle.textContent = title;
  nowArtist.textContent = artist || 'EBASHIT';

  const key = (artist + '—' + title).toLowerCase();
  if (!seenTracks.has(key)) {
    seenTracks.add(key);
    state.tracks += 1;
    const statTracks = $('#statTracks');
    if (statTracks) statTracks.textContent = String(state.tracks);
    historyItems.unshift({ artist, title, at: Date.now() });
    historyItems = historyItems.slice(0, 10);
    renderHistory();
  }
}

function setListeners(n) {
  const el = $('#listeners');
  if (el) el.textContent = String(Math.max(1, n));
}

function connectEvents() {
  // статичная сборка (GitHub Pages) живёт без сервера: метаданных и статистики нет
  if (STATIC_MODE) return;
  let es;
  try {
    es = new EventSource('/api/events');
  } catch {
    return pollNow();
  }

  es.addEventListener('message', (ev) => {
    let data;
    try {
      data = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (data.type === 'meta') applyNowPlaying(data);
    if (data.type === 'stats') {
      setListeners(data.listeners);
      if (data.online === false) setConn('err', 'источник молчит — жду');
    }
    if (data.type === 'hello') setListeners(data.listeners);
  });

  es.addEventListener('error', () => {
    es.close();
    pollNow();
  });
}

async function pollNow() {
  try {
    const r = await fetch('/api/now', { cache: 'no-store' });
    const data = await r.json();
    applyNowPlaying(data);
    setListeners(data.listeners || 1);
    if (Array.isArray(data.history) && !historyItems.length) {
      historyItems = data.history.map((h) => ({ artist: h.artist, title: h.title, at: h.at }));
      historyItems.forEach((h) => seenTracks.add((h.artist + '—' + h.title).toLowerCase()));
      renderHistory();
    }
  } catch {}
  setTimeout(pollNow, 12000);
}

/* ------------------------------------------------------------------ *
 *  Гостевая книга
 * ------------------------------------------------------------------ */
const GUEST_KEY = 'ebashit.guestbook.v1';
const GUEST_SEED = [
  { name: 'Спартак', text: 'первый! басы реально ебашут, соседи вызвали мусоров 😎', at: Date.now() - 864e5 * 4 },
  { name: 'Анька', text: 'слушаю с nokia 3310, басов не слышно, но я верю', at: Date.now() - 864e5 * 3 },
  { name: 'DJ Толян', text: 'поставил на будильник. проснулся в 6 утра и танцую', at: Date.now() - 864e5 * 2 },
  { name: 'Костя', text: 'сайт топ, но где скачать рингтон?? а, вижу, спасибо', at: Date.now() - 864e5 },
  { name: 'са6_на_полную', text: '▂ ▃ ▅ ▆ █ мы_включили_на_100 сукаведьдолбитахуенно', at: Date.now() - 72e5 },
  { name: 'мама', text: 'сынок выключи это, у меня сердце', at: Date.now() - 36e5 * 5 },
];

function loadGuestbook() {
  try {
    const raw = localStorage.getItem(GUEST_KEY);
    if (raw) return JSON.parse(raw);
  } catch {}
  saveGuestbook(GUEST_SEED);
  return [...GUEST_SEED];
}

function saveGuestbook(list) {
  try {
    localStorage.setItem(GUEST_KEY, JSON.stringify(list.slice(0, 40)));
  } catch {}
}

function fmtDate(ts) {
  const d = new Date(ts);
  return `${pad(d.getDate(), 2)}.${pad(d.getMonth() + 1, 2)}.${d.getFullYear()}`;
}

function renderGuestbook() {
  const list = loadGuestbook();
  const ul = $('#guestList');
  ul.innerHTML = '';
  list.slice(0, 12).forEach((m) => {
    const li = document.createElement('li');
    li.className = 'guest__item';

    const who = document.createElement('div');
    who.className = 'guest__who';
    const name = document.createElement('span');
    name.textContent = m.name || 'аноним';
    const when = document.createElement('span');
    when.className = 'guest__when';
    when.textContent = fmtDate(m.at);
    who.append(name, when);

    const text = document.createElement('div');
    text.className = 'guest__text';
    text.textContent = m.text;

    li.append(who, text);
    ul.appendChild(li);
  });
}

$('#guestForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const nameEl = $('#guestName');
  const textEl = $('#guestText');
  const name = nameEl.value.trim().slice(0, 18) || 'аноним';
  const text = textEl.value.trim().slice(0, 120);
  if (!text) {
    toast('напиши хоть что-нибудь, бро');
    textEl.focus();
    return;
  }
  const list = loadGuestbook();
  list.unshift({ name, text, at: Date.now() });
  saveGuestbook(list);
  renderGuestbook();
  textEl.value = '';
  toast('записал в историю ✍️');
});

/* ------------------------------------------------------------------ *
 *  Счётчик посещений
 * ------------------------------------------------------------------ */
function bumpCounter() {
  let n = 0;
  try {
    n = Number(localStorage.getItem('ebashit.visits') || 0);
    if (!sessionStorage.getItem('ebashit.session')) {
      n += 1;
      sessionStorage.setItem('ebashit.session', '1');
      localStorage.setItem('ebashit.visits', String(n));
    }
  } catch {}
  const text = pad(n || 1, 7);
  const el = $('#statVisits');
  if (el) el.textContent = text;
  const f = $('#footerCounter');
  if (f) f.textContent = text;
}

/* ------------------------------------------------------------------ *
 *  Рингтон: генерим WAV прямо в браузере
 * ------------------------------------------------------------------ */
function makeRingtone() {
  const sr = 44100;
  const bpm = 128;
  const beat = 60 / bpm;
  const bars = 2;
  const dur = beat * 4 * bars;
  const n = Math.floor(sr * dur);
  const data = new Float32Array(n);

  const notes = [164.81, 196.0, 246.94, 196.0, 164.81, 246.94, 293.66, 246.94];

  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const beatIdx = Math.floor(t / beat);
    const phase = (t % beat) / beat;

    // саб-кик
    const kickEnv = Math.exp(-phase * 8);
    const kickFreq = 110 * Math.exp(-phase * 6) + 42;
    let s = Math.sin(2 * Math.PI * kickFreq * t) * kickEnv * 0.85;

    // бас-линия
    const note = notes[beatIdx % notes.length] / 2;
    const bassEnv = Math.exp(-((t % (beat / 2)) / (beat / 2)) * 4);
    s += Math.sign(Math.sin(2 * Math.PI * note * t)) * 0.12 * bassEnv;

    // хэт
    if (phase < 0.05) s += (Math.random() * 2 - 1) * 0.08 * (1 - phase / 0.05);

    // лёгкий дисторшн
    s = Math.tanh(s * 1.6) * 0.85;
    data[i] = s;
  }

  // затухание в конце
  const fade = Math.floor(sr * 0.25);
  for (let i = 0; i < fade; i++) data[n - fade + i] *= 1 - i / fade;

  const buffer = new ArrayBuffer(44 + n * 2);
  const view = new DataView(buffer);
  const writeStr = (off, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + n * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sr, true);
  view.setUint32(28, sr * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, n * 2, true);
  let off = 44;
  for (let i = 0; i < n; i++) {
    const v = clamp(data[i], -1, 1);
    view.setInt16(off, v < 0 ? v * 0x8000 : v * 0x7fff, true);
    off += 2;
  }

  const blob = new Blob([buffer], { type: 'audio/wav' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'ebashit-ringtone.wav';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  toast('РИНГТОН СКАЧАН 📲 поставим на будильник?');
}

/* ------------------------------------------------------------------ *
 *  Кнопки и контролы
 * ------------------------------------------------------------------ */
playBtn.addEventListener('click', () => {
  if (state.playing) stopPlayback();
  else startPlayback();
});

$('#ringtoneBtn').addEventListener('click', makeRingtone);

$('#shareBtn').addEventListener('click', async () => {
  const url = location.href;
  try {
    if (navigator.share) {
      await navigator.share({ title: 'РАДИО ЕБАШИТ', text: 'басы долбят 24/7', url });
      return;
    }
    await navigator.clipboard.writeText(url);
    toast('ссылка скопирована, кидай пацанам 🔗');
  } catch {
    toast('не вышло скопировать — скопируй из адресной строки');
  }
});

demoBtn.addEventListener('click', () => {
  state.demo = !state.demo;
  demoBtn.classList.toggle('is-on', state.demo);
  demoBtn.textContent = state.demo ? 'ДЕМО ВКЛ' : 'ДЕМО';
  if (state.demo) {
    setConn('live', 'демо · без звука');
    toast('демо: только картинка');
  } else if (state.playing) {
    setConn('live', 'в эфире · 128 kbps');
  } else {
    setConn('wait', 'нажми ▶ чтобы включить эфир');
  }
});

/* ------------------------------------------------------------------ *
 *  СИНХРОН: держимся края прямого эфира
 *  Пауза → play = новое соединение (сразу live), плюс сторож отставания.
 * ------------------------------------------------------------------ */
const syncBox = $('#syncBox');
const syncLagEl = $('#syncLag');
const SYNC_LIMIT = 6; // сек отставания от края буфера, после которых прыгаем
let syncAt = 0;

function syncTick(force) {
  if (!state.sync || !state.playing || state.demo) {
    if (syncLagEl && syncLagEl.textContent !== 'лаг —') syncLagEl.textContent = 'лаг —';
    return;
  }

  const el = audio.el;
  let lag = 0;
  let edge = 0;
  let canSeek = false;
  try {
    const b = el.buffered;
    if (b.length) {
      edge = b.end(b.length - 1);
      lag = Math.max(0, edge - el.currentTime);
    }
    const s = el.seekable;
    canSeek = s.length > 0 && edge > 0 && s.end(s.length - 1) >= edge - 1;
  } catch {}

  if (syncLagEl) {
    const txt = lag > 0 ? `лаг ${lag.toFixed(1)}с` : 'лаг —';
    if (syncLagEl.textContent !== txt) syncLagEl.textContent = txt;
    syncLagEl.classList.toggle('is-late', lag > SYNC_LIMIT * 0.5);
  }

  const limit = force ? 2.5 : SYNC_LIMIT;
  if (lag <= limit) return;

  const now = performance.now();
  if (now - syncAt < 2500) return;
  syncAt = now;

  if (canSeek) {
    try {
      el.currentTime = Math.max(0, edge - 0.6);
      return;
    } catch {}
  }
  jumpToLive('sync');
}

if (syncBox) {
  let saved = null;
  try {
    saved = localStorage.getItem('ebashit.sync');
  } catch {}
  state.sync = saved === null ? true : saved === '1';
  syncBox.checked = state.sync;

  const applySync = () => {
    state.sync = syncBox.checked;
    try {
      localStorage.setItem('ebashit.sync', state.sync ? '1' : '0');
    } catch {}
    if (state.sync) {
      syncTick(true);
      toast('синхрон: после паузы — сразу в эфир');
    } else {
      toast('синхрон выкл: доигрываю буфер');
    }
  };

  syncBox.addEventListener('change', applySync);
  window.__ebashitToggleSync = () => {
    syncBox.checked = !syncBox.checked;
    applySync();
  };
}

setInterval(() => syncTick(false), 1000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) syncTick(true);
});

const volEl = $('#vol');
const volVal = $('#volVal');
const eqHint = $('#eqHint');
let demoHintShown = false;

function updateEqHint() {
  if (!eqHint) return;
  const db = (state.bassGain - 0.5) * 36;
  const sign = db >= 0 ? '+' : '−';
  eqHint.textContent = `низ ${sign}${Math.abs(db).toFixed(1)} дБ`;
}

volEl.value = String(Math.round(state.volume * 100));
volVal.textContent = volEl.value;
syncSlider(volEl);
volEl.addEventListener('input', () => {
  state.volume = Number(volEl.value) / 100;
  volVal.textContent = volEl.value;
  syncSlider(volEl);
  applyVolume();
  if (state.demo && !demoHintShown) {
    demoHintShown = true;
    toast('в демо звука нет — выключи ДЕМО');
  }
});

const bassEl = $('#bass');
const bassVal = $('#bassVal');
bassEl.value = String(Math.round(state.bassGain * 100));
bassVal.textContent = bassEl.value;
syncSlider(bassEl);
updateEqHint();
bassEl.addEventListener('input', () => {
  state.bassGain = Number(bassEl.value) / 100;
  bassVal.textContent = bassEl.value;
  syncSlider(bassEl);
  updateEqHint();
  applyBass();
});

const intEl = $('#intensity');
const intVal = $('#intensityVal');
intEl.value = String(state.intensity);
intVal.textContent = intEl.value;
syncSlider(intEl);
intEl.addEventListener('input', () => {
  state.intensity = Number(intEl.value);
  intVal.textContent = intEl.value;
  syncSlider(intEl);
});

/* цвет и вид визуала */
function setPalette(mode, silent) {
  state.mode = mode;
  document.body.dataset.mode = mode;
  $$('#modes .mode').forEach((b) => b.classList.toggle('is-active', b.dataset.mode === mode));
  if (!silent) toast('цвет: ' + mode);
}

function setView(view, silent) {
  if (!VIEWS.includes(view)) view = 'radial';
  state.view = view;
  $$('#views .mode').forEach((b) => b.classList.toggle('is-active', b.dataset.view === view));
  viz.reset();
  if (!silent) {
    const btn = $(`#views .mode[data-view="${view}"]`);
    toast('вид: ' + (btn ? btn.textContent.toLowerCase() : view));
  }
}

$('#modes').addEventListener('click', (e) => {
  const btn = e.target.closest('.mode');
  if (btn) setPalette(btn.dataset.mode);
});

$('#views').addEventListener('click', (e) => {
  const btn = e.target.closest('.mode');
  if (btn) setView(btn.dataset.view);
});

/* клавиатура */
document.addEventListener('keydown', (e) => {
  const tag = (e.target.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea') return;

  if (e.code === 'Space') {
    e.preventDefault();
    if (state.playing) stopPlayback();
    else startPlayback();
  }
  if (e.code === 'ArrowUp') {
    e.preventDefault();
    volEl.value = String(clamp(Number(volEl.value) + 5, 0, 100));
    volEl.dispatchEvent(new Event('input'));
  }
  if (e.code === 'ArrowDown') {
    e.preventDefault();
    volEl.value = String(clamp(Number(volEl.value) - 5, 0, 100));
    volEl.dispatchEvent(new Event('input'));
  }
  if (e.code === 'KeyB') {
    bassEl.value = String(Number(bassEl.value) > 80 ? 50 : 100);
    bassEl.dispatchEvent(new Event('input'));
  }
  if (e.code === 'KeyD') demoBtn.click();
  if (e.code === 'KeyS') window.__ebashitToggleSync?.();
  if (e.code === 'KeyV') {
    const i = VIEWS.indexOf(state.view);
    setView(VIEWS[(i + 1) % VIEWS.length]);
  }
  if (e.code === 'KeyM') {
    const keys = Object.keys(PALETTES);
    const i = keys.indexOf(state.mode);
    setPalette(keys[(i + 1) % keys.length]);
  }
});

/* всплывающие эмодзи */
const EMOJI = ['🔥', '💥', '😎', '⭐', '🎧', '💣', '🤘', '✨', '🔊'];
let lastPop = 0;
function popEmoji(strength) {
  const now = performance.now();
  if (now - lastPop < 380) return;
  if (Math.random() > 0.35 + strength * 0.5) return;
  lastPop = now;
  const el = document.createElement('div');
  el.className = 'pop';
  el.textContent = EMOJI[(Math.random() * EMOJI.length) | 0];
  const stageRect = $('#stage').getBoundingClientRect();
  el.style.left = rand(stageRect.left + 40, stageRect.right - 40) + 'px';
  el.style.top = rand(stageRect.top + 60, stageRect.bottom - 80) + 'px';
  el.style.fontSize = rand(20, 44) + 'px';
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 1200);
}

/* ------------------------------------------------------------------ *
 *  Главный цикл
 * ------------------------------------------------------------------ */
const uiTimer = { t: 0 };
let prev = performance.now();
let cssAt = 0;
let cssBass = -1;
const consoleEl = $('.console');

function frame(now) {
  // планируем следующий кадр сразу, чтобы одна ошибка не убивала анимацию
  requestAnimationFrame(frame);

  try {
    const dt = Math.min(0.05, (now - prev) / 1000);
    prev = now;

    if (state.playing || state.demo) {
      analyse(now);
    } else {
      analyser.bassSm = lerp(analyser.bassSm, 0, 0.06);
      analyser.levelSm = lerp(analyser.levelSm, 0, 0.06);
      analyser.punch = lerp(analyser.punch, 0, 0.12);
      state.bass = analyser.bassSm;
      state.level = analyser.levelSm;
      state.punch = analyser.punch;
    }

    viz.draw(dt);
    cursorFx.draw(dt);

    // CSS-переменные для «дыхания» интерфейса — не чаще 30 раз в секунду
    const bass = clamp(state.bass, 0, 1);
    const cssLevel = clamp(bass * 0.55 + state.punch * 0.6, 0, 1);
    if (now - cssAt > 33 || Math.abs(cssLevel - cssBass) > 0.09) {
      cssAt = now;
      cssBass = cssLevel;
      const power = 0.35 + state.intensity / 11;
      document.body.style.setProperty('--bass', cssLevel.toFixed(3));
      document.body.style.setProperty('--split', (cssLevel * 6 * power).toFixed(1) + 'px');
    }

    const amp = viz.shake;
    if (amp > 0.25) {
      consoleEl.style.setProperty('--sx', (rand(-amp, amp) * 0.35).toFixed(1) + 'px');
      consoleEl.style.setProperty('--sy', (rand(-amp, amp) * 0.22).toFixed(1) + 'px');
    } else if (consoleEl.style.getPropertyValue('--sx')) {
      consoleEl.style.setProperty('--sx', '0px');
      consoleEl.style.setProperty('--sy', '0px');
    }

    // сторож зависшего потока
    if (state.playing && !state.demo) {
      const t = audio.el.currentTime;
      if (t === lastTime) {
        if (!stuckSince) stuckSince = now;
        else if (now - stuckSince > 9000) {
          stuckSince = 0;
          reconnectStream('watchdog');
        }
      } else {
        stuckSince = 0;
        lastTime = t;
      }
    } else {
      stuckSince = 0;
      lastTime = audio.el.currentTime;
    }

    // обновление цифр ~10 раз в секунду
    if (now - uiTimer.t > 90) {
      uiTimer.t = now;
      updateReadouts();
    }
  } catch (err) {
    if (!frame.warned) {
      frame.warned = true;
      console.error('[ebashit] кадр упал:', err);
    }
  }
}

/* ascii-строка «са6_на_полную» в шапке + слоган на сцене */
const FULL_BLOCKS = '▁▂▃▄▅▆▇█';
const FULL_SLOGANS = [
  'са6_на_полную',
  'мы_включили_на_100',
  'сукаведьдолбитахуенно',
  'ручка_в_пол_а_соседи_стучат',
  'колонки_просят_пощады',
  'бас_не_спрашивает',
  'хрипит_но_играет_сука',
  'стены_танцуют_лучше_меня',
  'децибелы_кончились_в_1999',
  'громче_уже_некуда_сука',
  'on_full_blow',
];
const fullEl = $('#fullness');
const fullBarsEl = $('#fullnessBars');
const sloganEl = $('#slogan');
let sloganIndex = 0;
let sloganAt = 0;
let fullBarsCache = '';

function updateFullness(now) {
  if (!fullBarsEl) return;
  const v = clamp(state.bass * 0.7 + state.level * 0.25 + state.punch * 0.45, 0, 1);
  const n = 5;
  let out = '';
  for (let i = 0; i < n; i++) {
    const k = clamp(Math.round(v * 7 - (n - 1 - i) * 1.5), 0, 7);
    out += FULL_BLOCKS[k];
    if (i < n - 1) out += ' ';
  }
  if (out !== fullBarsCache) {
    fullBarsCache = out;
    fullBarsEl.textContent = out;
  }
  if (fullEl) fullEl.classList.toggle('is-hot', v > 0.86);

  if (!sloganEl) return;
  const live = state.playing || state.demo;
  if (now - sloganAt > 5200) {
    sloganAt = now;
    sloganIndex = (sloganIndex + 1) % FULL_SLOGANS.length;
  }
  const text = live ? FULL_SLOGANS[sloganIndex] : 'вруби_эфир_сука';
  if (sloganEl.textContent !== text) sloganEl.textContent = text;
  sloganEl.classList.toggle('is-hot', v > 0.86);
}

function updateReadouts() {
  const bass = clamp(state.bass, 0, 1);
  const punch = clamp(state.punch, 0, 1);
  // бас на этом радио почти всегда в потолке — оставляем место удару
  const scaled = clamp(bass * 10.2 + punch * 1.5, 0, 11);

  bassNum.textContent = scaled.toFixed(1);
  if (scaled / 11 > state.maxBass) state.maxBass = scaled / 11;

  const peakEl = $('#peakNum');
  if (peakEl) peakEl.textContent = (state.maxBass * 11).toFixed(1);

  const statMax = $('#statMax');
  if (statMax) statMax.textContent = (state.maxBass * 11).toFixed(1);

  readHz.textContent = String(Math.round(30 + bass * 120));
  readBpm.textContent = state.bpm ? String(Math.round(state.bpm)) : '—';
  readLevel.textContent = String(Math.round(state.level * 100));

  const lit = Math.round(clamp(Math.max(bass * 0.7, punch * 1.08), 0, 1) * LEDS);
  for (let i = 0; i < LEDS; i++) {
    const el = ledNodes[i];
    const on = i < lit;
    el.classList.toggle('is-on', on);
    el.classList.toggle('is-hot', on && i >= LEDS * 0.62 && i < LEDS * 0.86);
    el.classList.toggle('is-red', on && i >= LEDS * 0.86);
  }

  // эквалайзер на «диске»
  if (analyser.freqSm) {
    for (let i = 0; i < artEq.length; i++) {
      const idx = Math.floor(Math.pow((i + 1) / (artEq.length + 1), 1.6) * analyser.freqSm.length * 0.5) + 1;
      const v = analyser.freqSm[idx] || 0;
      artEq[i].style.setProperty('--h', String(8 + v * 82));
    }
  }

  if (viz.kickStrength > 0.4) {
    const s = viz.kickStrength;
    viz.kickStrength = 0;
    popEmoji(s);
  }

  updateFullness(performance.now());
}

/* ------------------------------------------------------------------ *
 *  Старт
 * ------------------------------------------------------------------ */
renderGuestbook();
renderHistory();
bumpCounter();
setPlayUI();
setConn('wait', 'нажми ▶ чтобы включить эфир');
setView('radial', true);
setPalette('crt', true);

// автоплей по ?play=1 (после клика пользователя браузер всё равно спросит)
if (new URLSearchParams(location.search).has('demo')) {
  demoBtn.click();
}

connectEvents();
requestAnimationFrame(frame);

// первый клик в любом месте разблокирует Web Audio
document.addEventListener(
  'pointerdown',
  () => {
    if (audio.ctx?.state === 'suspended') audio.ctx.resume();
  },
  { once: true },
);

setInterval(() => {
  if (!state.playing) return;
  if (audio.el.error) reconnectStream('periodic');
}, 20000);

window.addEventListener('error', (e) => {
  console.error('[ebashit]', e.message);
});

// отладочный доступ (не мешает продакшену)
window.__ebashit = { state, analyser, audio, viz, startPlayback, stopPlayback, setView, setPalette };
