/*
 * 変換エンジン（Web Worker 内で動く。グローバル変数 Mediabunny が必要）
 *
 * 方針: AI が受け取れない情報から順に捨てる。
 *   1. Claude が画像を見るときの上限を超える解像度
 *   2. AI がコマとして取り出さない分のフレームレート
 *   3. 聞き取りに不要な音声ビットレート
 *   4. それでも足りなければ、実際に試し圧縮して一番よく見える組み合わせを選ぶ
 */
'use strict';

const MB = self.Mediabunny;

// Claude の高解像度対応モデルが縮小せずに受け取れる上限（platform.claude.com の Vision ドキュメント）
const AI_EDGE = 2576;
const AI_TOKENS = 4784;
const AI_PATCH = 28;

const SEG = 8;              // 配分の単位（秒）。キーフレーム間隔も兼ねる
const HARD = 1.025;         // 途中でここまで超えたら打ち切る（上限までの余白 3% の内側）
const BEAT = 2;             // 出力量を見てビットレートを直す間隔（秒）
const FILL = 0.97;          // 上限に対してどこまで使うか
const CLIPS = 3, CLIP_LEN = 2;

const MODES = {
  // cap/floor: fpsの上限と下限  hold: 解像度より先にfpsを下げてよいところまで  edge: 長辺の上限
  // start: 試し圧縮の出発点にする1画素あたりのビット数
  // good: これ以上は差がないとみなす画質(dB)  cost: fpsを半分にするたびの減点(dB) [10fps以上, 5-10fps, 5fps未満]
  // voice: 音声に回す割合の上限と、最低限守る音声ビットレート
  standard: { cap: 10, floor: 2, hold: 5, edge: 1920, good: 13, start: 0.03, cost: [0.2, 0.4, 1.5], rounds: 3, voice: [0.25, 48000], voiceMax: 96000 },
  detail:   { cap: 30, floor: 2, hold: 11, edge: AI_EDGE, good: 17, start: 0.05, cost: [0.6, 1.2, 3], rounds: 5, voice: [0.1, 32000], voiceMax: 128000 },
};

class UserError extends Error {
  constructor(code, detail) { super(code); this.code = code; this.detail = detail || ''; }
}
class OverBudget extends Error { constructor(ratio) { super('over budget'); this.ratio = ratio; } }

const even = n => Math.max(16, Math.round(n / 2) * 2);
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const sum = a => a.reduce((x, y) => x + y, 0);
const toDb = s => -10 * Math.log10(Math.max(1e-4, 1 - s));

/** Claude に渡したときに縮小されずに残る最大サイズ（長辺は edge まで） */
function aiView(w, h, edge) {
  const fits = s => {
    const W = Math.round(w * s), H = Math.round(h * s);
    return Math.max(W, H) <= edge && Math.ceil(W / AI_PATCH) * Math.ceil(H / AI_PATCH) <= AI_TOKENS;
  };
  if (fits(1)) return [w, h];
  let lo = 0, hi = 1;
  for (let i = 0; i < 30; i++) { const m = (lo + hi) / 2; if (fits(m)) lo = m; else hi = m; }
  return [Math.max(1, Math.round(w * lo)), Math.max(1, Math.round(h * lo))];
}

/* ---------- 画質の測定 ---------- */

function makeCanvas(w, h, read) {
  const c = new OffscreenCanvas(w, h);
  const g = c.getContext('2d', { alpha: false, willReadFrequently: !!read });
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = 'high';
  return { c, g, w, h };
}

function luma(cv) {
  const d = cv.g.getImageData(0, 0, cv.w, cv.h).data, out = new Uint8Array(cv.w * cv.h);
  for (let i = 0, j = 0; j < out.length; i += 4, j++) out[j] = (d[i] * 54 + d[i + 1] * 183 + d[i + 2] * 19) >> 8;
  return out;
}

/**
 * 文字や輪郭のある場所だけを重く見る SSIM。
 * 普通の平均 SSIM は、のっぺりした背景が多いと文字が潰れていても高く出てしまうため。
 */
function detailSsim(a, b, w, h) {
  let total = 0, weight = 0;
  for (let y = 0; y + 8 <= h; y += 4) {
    for (let x = 0; x + 8 <= w; x += 4) {
      let sa = 0, sb = 0, aa = 0, bb = 0, ab = 0;
      for (let j = 0; j < 8; j++) {
        let p = (y + j) * w + x;
        for (let i = 0; i < 8; i++, p++) {
          const u = a[p], v = b[p];
          sa += u; sb += v; aa += u * u; bb += v * v; ab += u * v;
        }
      }
      const ma = sa / 64, mb = sb / 64;
      const va = aa / 64 - ma * ma, vb = bb / 64 - mb * mb, cov = ab / 64 - ma * mb;
      const s = ((2 * ma * mb + 6.5) * (2 * cov + 58.5)) / ((ma * ma + mb * mb + 6.5) * (va + vb + 58.5));
      const k = Math.sqrt(Math.max(0, va)) + 0.5;
      total += s * k; weight += k;
    }
  }
  return weight ? total / weight : 1;
}

/* ---------- 入力の調査 ---------- */

async function openVideo(file) {
  const input = new MB.Input({ source: new MB.BlobSource(file), formats: MB.ALL_FORMATS });
  let video;
  try {
    if (!(await input.canRead())) throw new UserError('container');
    video = await input.getPrimaryVideoTrack();
  } catch (e) {
    input.dispose();
    throw e instanceof UserError ? e : new UserError('container', String(e && e.message || e));
  }
  if (!video) { input.dispose(); throw new UserError('novideo'); }
  if (!(await video.canDecode())) {
    const c = (await video.getCodec()) || String(await video.getInternalCodecId() || '');
    input.dispose();
    throw new UserError('codec', c);
  }
  return { input, video };
}

/** パケットの大きさを1秒ごとに集計する。元のエンコーダーがどこに手間をかけたかの記録として使う */
async function scan(video, offset, onProgress, guess) {
  const sink = new MB.EncodedPacketSink(video);
  const bins = [], head = [], t0 = performance.now();
  let count = 0, bytes = 0, last = 0, complete = true, n = 0;
  for await (const p of sink.packets(undefined, undefined, { metadataOnly: true })) {
    const t = p.timestamp - offset;
    if (t >= 0) {
      const b = Math.floor(t);
      bins[b] = (bins[b] || 0) + p.byteLength;
      last = Math.max(last, t + p.duration);
    }
    if (head.length < 400) head.push(t);
    count++; bytes += p.byteLength;
    if ((++n & 1023) === 0) {
      if (guess) onProgress(Math.min(1, t / guess));
      if (performance.now() - t0 > 30000) { complete = false; break; }
    }
  }
  head.sort((x, y) => x - y);
  const gaps = head.slice(1).map((x, i) => x - head[i]).filter(x => x > 1e-4).sort((x, y) => x - y);
  const gap = gaps.length ? gaps[gaps.length >> 1] : 1 / 30;
  return { bins, count, bytes, last, complete, fps: clamp(1 / gap, 0.1, 240) };
}

async function probe(file, onProgress) {
  const { input, video } = await openVideo(file);
  const audio = await input.getPrimaryAudioTrack().catch(() => null);
  const starts = [await video.getFirstTimestamp()];
  if (audio) starts.push(await audio.getFirstTimestamp());
  const offset = Math.max(0, Math.min(...starts));
  const meta = await input.getDurationFromMetadata().catch(() => null);
  const s = await scan(video, offset, onProgress, meta);
  const duration = s.complete ? s.last : Math.max(s.last, (meta || await input.computeDuration()) - offset);
  if (!(duration > 0)) { input.dispose(); throw new UserError('novideo'); }
  const width = await video.getDisplayWidth(), height = await video.getDisplayHeight();
  const src = {
    file, input, video, audio, offset, duration, width, height,
    fps: s.fps, bins: s.complete ? s.bins : null,
    videoBps: s.complete ? s.bytes * 8 / duration : file.size * 8 / duration,
    codec: await video.getCodec(),
    hdr: await video.hasHighDynamicRange().catch(() => false),
    turned: (await video.getRotation()) !== 0 || (await video.getFlip()),
    audioTracks: (await input.getAudioTracks()).length,
  };
  return src;
}

/* ---------- 音声 ---------- */

/** 音声を先に作ってしまい、正確なサイズを知ったうえで残りを映像に割り当てる */
async function makeAudio(src, totalBps, mode, onProgress) {
  const track = src.audio;
  if (!track) return null;
  if (!(await track.canDecode())) return { skipped: (await track.getCodec()) || '?' };
  // 話し声は 48kbps モノラルの Opus で十分に聞き取れる。よほど長い動画でない限りそれを下回らせない
  const [share, keep] = mode.voice;
  const want = clamp(totalBps * share, Math.min(keep, totalBps * 0.4), mode.voiceMax);
  const bps = [128000, 96000, 64000, 48000, 32000, 24000].find(x => x <= want) || 24000;
  const ch = Math.min(await track.getNumberOfChannels(), bps >= 96000 ? 2 : 1);
  const useAac = bps >= 96000 && await MB.canEncodeAudio('aac', { numberOfChannels: ch, sampleRate: 48000, bitrate: bps }).catch(() => false);
  const codec = useAac ? 'aac' : 'opus';
  if (!useAac && !(await MB.canEncodeAudio('opus', { numberOfChannels: ch, sampleRate: 48000, bitrate: bps }))) return { skipped: 'encoder' };

  const target = new MB.BufferTarget();
  const output = new MB.Output({ format: new MB.Mp4OutputFormat(), target });
  const conv = await MB.Conversion.init({
    input: src.input, output, showWarnings: false,
    video: { discard: true },
    audio: t => t.id === track.id
      ? { codec, bitrate: bps, numberOfChannels: ch, sampleRate: 48000, forceTranscode: true }
      : { discard: true },
    trim: { start: src.offset, end: src.offset + src.duration },
    tags: {},
  });
  if (!conv.isValid) return { skipped: 'track' };
  conv.onProgress = p => onProgress(p);
  await conv.execute();
  const input = new MB.Input({ source: new MB.BufferSource(target.buffer), formats: MB.ALL_FORMATS });
  const t = await input.getPrimaryAudioTrack();
  if (!t) return { skipped: 'empty' };
  return { track: t, bytes: target.buffer.byteLength, codec, bps, ch };
}

/* ---------- エンコーダー ---------- */

function codecStrings(codec, w, h, fps) {
  const big = w * h > 1920 * 1088 || w * h * fps > 1920 * 1088 * 31;
  return {
    avc: big ? ['avc1.640033', 'avc1.4d0033', 'avc1.42e033'] : ['avc1.640028', 'avc1.4d0028', 'avc1.42e028'],
    hevc: big ? ['hvc1.1.6.L153.B0'] : ['hvc1.1.6.L120.B0'],
    vp9: big ? ['vp09.00.51.08'] : ['vp09.00.40.08'],
    av1: big ? ['av01.0.12M.08'] : ['av01.0.08M.08'],
  }[codec];
}

async function encoderConfig(codec, w, h, fps, bitrate) {
  for (const str of codecStrings(codec, w, h, fps)) {
    const cfg = { codec: str, width: w, height: h, framerate: fps, bitrate: Math.round(bitrate), bitrateMode: 'variable', latencyMode: 'quality' };
    // Annex B にすると、途中で設定を変えてもヘッダーが映像データ側に残り、再生側が追従できる
    if (codec === 'avc') cfg.avc = { format: 'annexb' };
    if (codec === 'hevc') cfg.hevc = { format: 'annexb' };
    try { if ((await VideoEncoder.isConfigSupported(cfg)).supported) return cfg; } catch (e) { /* 次の候補へ */ }
  }
  return null;
}

/** VideoEncoder を「詰まったら待つ・エラーは必ず投げる」形で包む */
class Enc {
  constructor(onChunk) {
    this.err = null; this.wake = null;
    this.enc = new VideoEncoder({ output: onChunk, error: e => { this.err = e; if (this.wake) this.wake(); } });
    this.enc.ondequeue = () => { if (this.wake) this.wake(); };
  }
  check() { if (this.err) throw this.err; }
  configure(c) { this.check(); this.enc.configure(c); }
  async push(frame, key) {
    try {
      while (!this.err && this.enc.encodeQueueSize > 6) await new Promise(r => { this.wake = r; });
      this.check();
      this.enc.encode(frame, { keyFrame: key });
    } finally { frame.close(); }
  }
  async flush() { this.check(); await this.enc.flush(); this.check(); }
  close() { if (this.enc.state !== 'closed') this.enc.close(); }
}

/** 元のコマを、出力サイズの VideoFrame に変える */
class Shaper {
  constructor(src, w, h) {
    this.w = w; this.h = h;
    this.direct = !src.hdr && !src.turned && w === src.width && h === src.height;
    this.cv = null;
  }
  frame(sample, t, dur) {
    const init = { timestamp: Math.round(t * 1e6), duration: Math.round(dur * 1e6) };
    // BT.709 以外をそのまま渡すと、出力側の色の記録と食い違って色がずれるコーデックがある
    if (this.direct && (sample.format === 'I420' || sample.format === 'NV12') && sample.colorSpace.matrix === 'bt709') {
      const f = sample.toVideoFrame();
      try { return new VideoFrame(f, init); } finally { f.close(); }
    }
    this.cv = this.cv || makeCanvas(this.w, this.h);
    sample.draw(this.cv.g, 0, 0, this.w, this.h);
    return new VideoFrame(this.cv.c, init);
  }
}

/** 元の時刻を変えずに、指定fpsまでコマを間引く */
class Ticker {
  constructor(fps, srcFps) { this.step = 1 / fps; this.slack = Math.min(this.step, 1 / srcFps) * 0.5; this.next = -Infinity; }
  take(t) {
    if (t < this.next - this.slack) return false;
    this.next = this.next === -Infinity || t - this.next > this.step ? t + this.step : this.next + this.step;
    return true;
  }
}

async function* frames(src, from, to) {
  const sink = new MB.VideoSampleSink(src.video);
  for await (const s of sink.samples(src.offset + from, src.offset + to)) {
    try { const t = s.timestamp - src.offset; if (t >= 0) yield { s, t }; } finally { s.close(); }
  }
}

/* ---------- 計画 ---------- */

function sizeLadder(src) {
  const [W, H] = src.view, base = Math.max(W, H);
  const edges = [base, 1920, 1600, 1280, 960, 768, 640, 480].filter((e, i) => i === 0 || e < base * 0.92);
  return edges.map(e => [even(W * e / base), even(H * e / base)]);
}

function fpsLadder(src, { cap, floor }) {
  const out = [];
  for (const n of [1, 2, 3, 4, 6, 8, 12, 15, 20, 30, 60]) {
    const f = src.fps / n;
    if (f <= cap * 1.05 && (f >= floor * 0.95 || !out.length)) out.push(f);
  }
  return out.length ? out : [Math.min(src.fps, cap)];
}

function fpsCost(fps, ref, mode) {
  const c = mode.cost, band = (hi, lo, k) => Math.max(0, Math.log2(Math.max(hi, 1e-3) / Math.max(lo, fps))) * k;
  let p = 0;
  if (ref > 10) p += band(ref, 10, c[0]);
  if (ref > 5) p += fps < 10 ? band(Math.min(ref, 10), 5, c[1]) : 0;
  p += fps < 5 ? band(Math.min(ref, 5), 0, c[2]) : 0;
  return p;
}

/** 計画を一段軽くする */
function stepDown(plan) {
  if (plan.fi < plan.rates.length - 1 && plan.fps > 6) plan.fps = plan.rates[++plan.fi];
  else if (plan.si < plan.sizes.length - 1) [plan.w, plan.h] = plan.sizes[++plan.si];
  else if (plan.fi < plan.rates.length - 1) plan.fps = plan.rates[++plan.fi];
}

/** 区間ごとの重み。よく動く場面に多めに配る */
function segmentWeights(src) {
  const n = Math.max(1, Math.ceil(src.duration / SEG)), w = new Array(n).fill(1), len = new Array(n);
  for (let i = 0; i < n; i++) len[i] = Math.min(SEG, src.duration - i * SEG);
  if (src.bins) {
    const raw = len.map((l, i) => {
      let b = 0;
      for (let k = i * SEG; k < (i + 1) * SEG; k++) b += src.bins[k] || 0;
      return Math.pow(b / Math.max(l, 0.5) + 1, 0.6);
    });
    const avg = sum(raw.map((r, i) => r * len[i])) / src.duration;
    raw.forEach((r, i) => { w[i] = clamp(r / avg, 0.2, 4); });
    const norm = sum(w.map((r, i) => r * len[i])) / src.duration;
    w.forEach((r, i) => { w[i] = r / norm; });
  }
  return { w, len };
}

/**
 * 動画の数カ所を実際に圧縮→展開し、AI が見るサイズで元のコマと比べる。
 * 候補をまとめて受け取り、元動画のデコードは1回で済ませる。
 */
async function trial(src, cfgs, vbps, seg, ruler) {
  const len = Math.min(CLIP_LEN, src.duration / CLIPS);
  const runs = [];
  for (const cfg of cfgs) {
    const config = await encoderConfig(cfg.codec, cfg.w, cfg.h, cfg.fps, vbps);
    if (config) runs.push({ cfg, config, shaper: new Shaper(src, cfg.w, cfg.h), scores: [], wild: 1, dead: false });
  }
  const grade = async clip => {
    let bad = null;
    const decoder = new VideoDecoder({
      output: f => {
        const ref = clip.refs.get(f.timestamp);
        if (ref) { ruler.g.drawImage(f, 0, 0, ruler.w, ruler.h); clip.ssim.push(detailSsim(ref, luma(ruler), ruler.w, ruler.h)); }
        f.close();
      },
      error: e => { bad = e; },
    });
    decoder.configure(clip.dec);
    clip.chunks.forEach(c => decoder.decode(c));
    await decoder.flush();
    decoder.close();
    if (bad) throw bad;
  };
  for (let i = 0; i < CLIPS; i++) {
    const from = clamp(src.duration * (i + 0.5) / CLIPS - len / 2, 0, Math.max(0, src.duration - len));
    const rate = vbps * seg.w[Math.min(seg.w.length - 1, Math.floor(from / SEG))];
    for (const run of runs) {
      if (run.dead) continue;
      const clip = run.clip = { chunks: [], ssim: [], refs: new Map(), dec: null, first: 0, rest: 0, n: 0, tick: new Ticker(run.cfg.fps, src.fps) };
      const expect = Math.max(1, Math.round(len * run.cfg.fps));
      clip.marks = new Set([Math.floor(expect / 2), expect - 1]);
      clip.enc = new Enc((c, m) => {
        if (m && m.decoderConfig) clip.dec = m.decoderConfig;
        if (clip.chunks.length) clip.rest += c.byteLength; else clip.first = c.byteLength;
        clip.chunks.push(c);
      });
      try { clip.enc.configure({ ...run.config, bitrate: Math.round(rate / run.wild) }); } catch (e) { run.dead = true; }
    }
    for await (const { s, t } of frames(src, from, from + len)) {
      let ref = null;
      for (const run of runs) {
        const clip = run.clip;
        if (run.dead || !clip.tick.take(t)) continue;
        try {
          if (clip.marks.has(clip.n)) {
            if (!ref) { s.draw(ruler.g, 0, 0, ruler.w, ruler.h); ref = luma(ruler); }
            clip.refs.set(Math.round(t * 1e6), ref);
          }
          await clip.enc.push(run.shaper.frame(s, t, 1 / run.cfg.fps), clip.n++ === 0);
        } catch (e) { run.dead = true; }
      }
    }
    for (const run of runs) {
      if (run.dead) { run.clip.enc.close(); continue; }
      try {
        await run.clip.enc.flush();
        await grade(run.clip);
        // 試し圧縮は短いので、最初の大きいコマは本番の間隔(SEG)に均して数える
        run.over = (run.clip.first * (len / SEG) + run.clip.rest) / (rate * len / 8);
        for (const v of run.clip.ssim) run.scores.push(toDb(v) - (run.over > 1.05 ? 3 * Math.log2(run.over) : 0));
        // 指示より膨らむ癖は本番でも補正するので、ここでも次の場所から補正する
        run.wild = clamp(run.wild * run.over, 1, 4);
      } catch (e) { run.dead = true; }
      finally { run.clip.enc.close(); run.clip = { enc: { close() {} } }; }
    }
  }
  return runs.filter(r => !r.dead && r.scores.length).map(r => {
    // 補正してもまだ膨らむ設定は、本番で上限に収まらないので大きく減点する
    const db = sum(r.scores) / r.scores.length - Math.max(0, r.over - 1.2) * 12;
    return { ...r.cfg, db, over: r.over, wild: r.wild };
  });
}

async function choose(src, vbps, seg, mode, onProgress) {
  const sizes = sizeLadder(src), rates = fpsLadder(src, mode), ref = rates[0];
  const ruler = makeCanvas(src.view[0], src.view[1], true);
  const bpp = (s, f) => vbps / (sizes[s][0] * sizes[s][1] * rates[f]);
  const lower = (s, f) => {
    if (f < rates.length - 1 && rates[f] > mode.hold) return [s, f + 1];
    if (s < sizes.length - 1) return [s + 1, f];
    return [s, Math.min(f + 1, rates.length - 1)];
  };
  // 出発点: 1画素あたりのデータ量がほどほどになるところまで、fpsと解像度を交互に下げる
  let si = 0, fi = 0;
  while (bpp(si, fi) < mode.start && (si < sizes.length - 1 || fi < rates.length - 1)) [si, fi] = lower(si, fi);

  const seen = new Set(), tried = [], ROUNDS = mode.rounds;
  let best = null, round = 0;
  const run = async list => {
    list = list.filter(([c, s, f]) => s >= 0 && f >= 0 && s < sizes.length && f < rates.length && !seen.has(c + s + '/' + f));
    list.forEach(([c, s, f]) => seen.add(c + s + '/' + f));
    if (!list.length) return false;
    const got = await trial(src, list.map(([codec, s, f]) => ({ codec, si: s, fi: f, w: sizes[s][0], h: sizes[s][1], fps: rates[f] })), vbps, seg, ruler);
    onProgress(Math.min(0.98, ++round / ROUNDS));
    let moved = false;
    for (const r of got) {
      // avc はどこでも開けるので少し優遇、av1 は古い環境で開けないことがあるので少し不利に
      r.value = Math.min(r.db, mode.good) - fpsCost(r.fps, ref, mode) + { avc: 0.4, hevc: 0.2, vp9: 0, av1: -0.5 }[r.codec];
      tried.push(r);
      if (!best || r.value > best.value + 0.05) { best = r; moved = true; }
    }
    return moved;
  };
  // まず同じ条件でコーデックを比べる。データ量に余裕があるときは一番無難な avc で十分
  if (bpp(si, fi) >= 0.12) await run([['avc', si, fi]]);
  if (!best) await run(['avc', 'hevc', 'vp9', 'av1'].map(c => [c, si, fi]));
  if (!best) throw new UserError('encoder');
  if (best.over > 1.3) {
    let s = best.si, f = best.fi;
    for (let need = best.over; need > 1.15; need /= 1.6) [s, f] = lower(s, f);
    await run([[best.codec, s, f]]);
  }
  // 隣の組み合わせを試し、良くなる方へ動く
  while (round < ROUNDS && !(best.si === 0 && best.fi === 0 && best.db >= mode.good)) {
    const { codec, si: s, fi: f } = best;
    if (!(await run([[codec, s - 1, f], [codec, s, f - 1], [codec, s + 1, f], [codec, s, f + 1]]))) break;
  }
  onProgress(1);
  return { ...best, sizes, rates, tried };
}

/* ---------- 書き出し ---------- */

/** 書き込みを Blob に貯める。400MB を1本の配列で持たずに済む */
class BlobWriter {
  constructor() { this.parts = []; this.size = 0; this.fixes = []; }
  stream() { return new WritableStream({ write: c => this.write(c) }); }
  write({ data, position }) {
    if (position < this.size) {
      const n = Math.min(data.length, this.size - position);
      this.fixes.push({ at: position, data: data.slice(0, n) });
      if (n === data.length) return;
      data = data.subarray(n); position += n;
    }
    if (position > this.size) { this.parts.push(new Blob([new Uint8Array(position - this.size)])); this.size = position; }
    this.parts.push(new Blob([data]));
    this.size += data.length;
  }
  finish() {
    let b = new Blob(this.parts);
    for (const f of this.fixes) b = new Blob([b.slice(0, f.at), f.data, b.slice(f.at + f.data.length)]);
    return b.slice(0, b.size, 'video/mp4');
  }
}

async function render(src, plan, audio, vBytes, seg, note, onProgress) {
  const base = await encoderConfig(plan.codec, plan.w, plan.h, plan.fps, vBytes * 8 / src.duration);
  if (!base) throw new UserError('encoder');
  const writer = new BlobWriter();
  const output = new MB.Output({
    format: new MB.Mp4OutputFormat({ fastStart: false }),
    target: new MB.StreamTarget(writer.stream(), { chunked: true, chunkSize: 8 << 20 }),
  });
  const vOut = new MB.EncodedVideoPacketSource(plan.codec);
  output.addVideoTrack(vOut);
  let aOut = null, aIter = null, aNext = null, aMeta = null;
  if (audio) {
    aOut = new MB.EncodedAudioPacketSource(audio.codec);
    output.addAudioTrack(aOut);
    aMeta = { decoderConfig: await audio.track.getDecoderConfig() };
    aIter = new MB.EncodedPacketSink(audio.track).packets();
    aNext = (await aIter.next()).value || null;
  }
  output.setMetadataTags({ comment: note });
  await output.start();

  // 映像の時刻に追いつくまで音声を書く
  const audioUntil = async t => {
    while (aNext && aNext.timestamp <= t) {
      if (aNext.timestamp + aNext.duration > 0) await aOut.add(aNext, aMeta);
      aNext = (await aIter.next()).value || null;
    }
  };
  let spent = 0, muxErr = null, chain = Promise.resolve();
  const enc = new Enc((chunk, meta) => {
    spent += chunk.byteLength;
    const packet = MB.EncodedPacket.fromEncodedChunk(chunk);
    chain = chain.then(async () => {
      if (muxErr) return;
      await audioUntil(packet.timestamp);
      await vOut.add(packet, meta);
    }).catch(e => { muxErr = muxErr || e; });
  });

  const avg = vBytes * 8 / src.duration, beat = Math.max(BEAT, 24 / plan.fps);
  const tick = new Ticker(plan.fps, src.fps), shaper = new Shaper(src, plan.w, plan.h);
  // wild: エンコーダーが指示の何倍を出してくるか。実測しながら割り戻す
  let cur = -1, setRate = 0, wild = plan.wild || 1, mark = 0, markSpent = 0, count = 0, lastBeat = 0;
  const giveUp = ratio => { plan.wild = clamp(Math.max(wild, ratio), 1, 4); throw new OverBudget(ratio); };
  try {
    for await (const { s, t } of frames(src, 0, src.duration + 1)) {
      if (!tick.take(t)) continue;
      const k = Math.min(seg.w.length - 1, Math.floor(t / SEG));
      const fresh = k !== cur;
      if (fresh || t - mark >= beat) {
        if (t - mark >= beat) {
          wild = clamp(wild * 0.5 + (spent - markSpent) * 8 / (t - mark) / setRate * 0.5, 1, 4);
          mark = t; markSpent = spent;
        }
        let ahead = seg.w[k] * Math.max(0.1, (k * SEG + seg.len[k]) - t);
        for (let i = k + 1; i < seg.w.length; i++) ahead += seg.w[i] * seg.len[i];
        const room = vBytes - spent, left = Math.max(0.1, src.duration - t);
        if (left > SEG && room * 8 / left < avg * 0.35) giveUp(spent / (vBytes * t / src.duration));
        const rate = Math.round(clamp(room * 8 * seg.w[k] / ahead, avg * 0.1, plan.maxBps) / wild);
        if (!setRate || Math.abs(rate / setRate - 1) > 0.04) { enc.configure({ ...base, bitrate: rate }); setRate = rate; }
        cur = k;
      }
      if (muxErr) throw muxErr;
      if (spent > vBytes * HARD) giveUp(src.duration / Math.max(t, 0.1));
      await enc.push(shaper.frame(s, t, 1 / plan.fps), fresh);
      count++;
      if (performance.now() - lastBeat > 200) { lastBeat = performance.now(); onProgress(t / src.duration, spent + (audio ? audio.bytes * t / src.duration : 0)); }
    }
    await enc.flush(); await chain;
    if (muxErr) throw muxErr;
    vOut.close();
    if (aOut) { await audioUntil(Infinity); aOut.close(); }
    await output.finalize();
  } catch (e) {
    await output.cancel().catch(() => {});
    throw e;
  } finally { enc.close(); }
  return { blob: writer.finish(), frames: count };
}

/* ---------- 検証 ---------- */

/** できあがったファイルを開き直し、同じ時刻のコマを AI が見るサイズで元と比べる */
async function verify(src, blob, onProgress, onFrame) {
  const { input, video } = await openVideo(blob);
  const N = 8, [w, h] = src.view, cv = makeCanvas(w, h, true);
  const out = new MB.VideoSampleSink(video), org = new MB.VideoSampleSink(src.video);
  const list = [];
  try {
    for (let i = 0; i < N; i++) {
      const b = await out.getSample(src.duration * (i + 0.5) / N);
      if (!b) continue;
      const t = b.timestamp;
      b.draw(cv.g, 0, 0, w, h); b.close();
      const lb = luma(cv), after = await cv.c.convertToBlob({ type: 'image/png' });
      const a = await org.getSample(src.offset + t + 0.25 / src.fps);
      if (!a) continue;
      a.draw(cv.g, 0, 0, w, h); a.close();
      const score = detailSsim(luma(cv), lb, w, h);
      const before = await cv.c.convertToBlob({ type: 'image/png' });
      list.push(score);
      onFrame({ t, score, before, after });
      onProgress((i + 1) / N);
    }
    return { scores: list, mean: sum(list) / Math.max(1, list.length), duration: await input.computeDuration() };
  } finally { input.dispose(); }
}

/* ---------- 全体の流れ ---------- */

const fmtFps = f => String(Math.round(f * 100) / 100);

async function shrink(file, opt, emit) {
  const limit = opt.limitMB * 1e6;
  const phase = (name, extra) => emit({ type: 'phase', name, ...extra });
  const progress = (name, extra) => (p, bytes) => emit({ type: 'progress', name, p, bytes, ...extra });

  const mode = MODES[opt.mode] || MODES.standard;
  phase('scan');
  const src = await probe(file, progress('scan'));
  src.view = aiView(src.width, src.height, mode.edge);
  try {
    const total = limit * FILL * 8 / src.duration;
    emit({ type: 'source', width: src.width, height: src.height, fps: src.fps, duration: src.duration, codec: src.codec, audio: !!src.audio, audioTracks: src.audioTracks, view: src.view });

    let audio = null, audioSkipped = null;
    if (src.audio && opt.audio !== false) {
      phase('audio');
      audio = await makeAudio(src, total, mode, progress('audio'));
      if (audio && audio.skipped) { audioSkipped = audio.skipped; audio = null; }
    }

    phase('plan');
    const seg = segmentWeights(src);
    const overhead = Math.min(40000, limit * 0.005) + src.duration * (Math.min(src.fps, mode.cap) * 16 + (audio ? 50 * 12 : 0));
    let vBytes = limit * FILL - (audio ? audio.bytes : 0) - overhead;
    if (vBytes * 8 / src.duration < 6000) throw new UserError('toolong');
    vBytes = Math.min(vBytes, src.videoBps * src.duration / 8);
    let plan = await choose(src, vBytes * 8 / src.duration, seg, mode, progress('plan'));

    emit({ type: 'planned', tried: plan.tried });

    let result = null;
    for (let attempt = 1; attempt <= 5 && !result; attempt++) {
      const px = plan.w * plan.h * plan.fps;
      plan.maxBps = Math.max(200000, px * (plan.codec === 'avc' ? 0.35 : 0.25));
      const info = { codec: plan.codec, w: plan.w, h: plan.h, fps: plan.fps, attempt };
      phase('encode', { plan: info });
      const note = `Compressed for AI analysis. Original: ${src.width}x${src.height} ${fmtFps(src.fps)}fps ${src.duration.toFixed(2)}s. This file: ${plan.w}x${plan.h} ${fmtFps(plan.fps)}fps. Timestamps match the original.`;
      let r = null, ratio = 1;
      try { r = await render(src, plan, audio, vBytes, seg, note, progress('encode')); }
      catch (e) { if (!(e instanceof OverBudget)) throw e; ratio = e.ratio; }
      if (r && r.blob.size <= limit) { result = r; break; }
      // 収まらなかった: 1回目は学習した癖を織り込むだけでやり直し、それでもだめなら設定を軽くする
      if (r) vBytes *= Math.min(0.92, limit / r.blob.size * 0.95);
      if (attempt > 1) for (let need = r ? 1.1 : ratio; need > 1.05; need /= 1.6) stepDown(plan);
    }
    if (!result) throw new UserError('toolong');

    phase('verify');
    const check = await verify(src, result.blob, progress('verify'), f => emit({ type: 'frame', ...f }));
    emit({
      type: 'done', blob: result.blob, frames: result.frames, check, audioSkipped,
      plan: { codec: plan.codec, w: plan.w, h: plan.h, fps: plan.fps, tried: plan.tried },
      audio: audio && { codec: audio.codec, bps: audio.bps, ch: audio.ch },
    });
  } finally { src.input.dispose(); }
}

self.onmessage = async ({ data }) => {
  try { await shrink(data.file, data.options, m => self.postMessage(m)); }
  catch (e) {
    self.postMessage({ type: 'error', code: e instanceof UserError ? e.code : 'unknown', detail: e instanceof UserError ? e.detail : String(e && (e.stack || e.message) || e) });
  }
};
