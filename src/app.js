'use strict';
{
const $ = id => document.getElementById(id);
const jobs = [];
let running = null, lock = null, downloads = null;

/* ---------- 表示用の小道具 ---------- */
const size = b => b >= 1e9 ? (b / 1e9).toFixed(2) + ' GB' : b >= 1e7 ? Math.round(b / 1e6) + ' MB' : (b / 1e6).toFixed(1) + ' MB';
const clock = s => { s = Math.round(s); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, p = n => String(n).padStart(2, '0'); return h ? `${h}:${p(m)}:${p(s % 60)}` : `${m}:${p(s % 60)}`; };
const span = s => s < 60 ? `約${Math.max(1, Math.round(s))}秒` : s < 3600 ? `約${Math.round(s / 60)}分` : `約${Math.floor(s / 3600)}時間${Math.round(s / 60) % 60}分`;
const fps = f => String(Math.round(f * 10) / 10);
const CODEC = { avc: 'H.264', hevc: 'H.265', vp9: 'VP9', av1: 'AV1', aac: 'AAC', opus: 'Opus' };
const PHASE = { scan: '動画を調べています', audio: '音声を縮めています', plan: '画質の下げ方を試しています', encode: '圧縮しています', verify: '元の動画と見比べています' };
const ERROR = {
  container: 'この形式のファイルは開けません。MP4・MOV・MKV・WebM に対応しています（AVI・WMV・FLV は非対応）。',
  novideo: '映像が入っていないファイルのようです。',
  codec: d => `このブラウザでは、この動画の映像形式（${CODEC[d] || d || '不明'}）を再生できません。最新の Chrome か Edge で開き直すと使えることがあります。`,
  encoder: 'このブラウザでは動画を書き出せません。最新の Chrome か Edge で開いてください。',
  toolong: '動画が長すぎて、画質を最低まで落としても上限に収まりません。動画を分けるか、上限サイズを上げてください。',
  unknown: d => `途中で失敗しました。もう一度試しても同じなら、次の内容を Claude に伝えてください: ${d.slice(0, 300)}`,
};

/** 境目の値は、テスト動画を実際に見て決めた。0.75 前後では速く変わる小さな数字が別の数字に見えた */
function verdict(check) {
  const m = check.mean, low = Math.min(...check.scores);
  if (m >= 0.95 && low >= 0.88) return ['元の動画と遜色ありません', '小さめの文字まで、元とほぼ同じように見えます。'];
  if (m >= 0.85) return ['内容の把握には十分です', '普通の大きさの文字や表情は分かります。ごく小さな文字と細かい質感は少しぼやけています。'];
  return ['細かい文字は読み違えるおそれがあります', '大きな文字や場面の流れは分かりますが、小さい文字や速く変わる数字は正しく読めないことがあります。大事な場面だけを切り出して縮めると改善します。'];
}

function memo(job) {
  const s = job.source, p = job.done.plan;
  return `添付の動画は、AI に渡すために圧縮したものです。\n元の動画: ${s.width}×${s.height}、${fps(s.fps)}fps、長さ ${clock(s.duration)}\n圧縮後: ${p.w}×${p.h}、${fps(p.fps)}fps（約${(1 / p.fps).toFixed(1)}秒に1コマ）\n時刻は元の動画と同じです。${job.done.audio ? '音声も入っています。' : '音声は入っていません。'}`;
}

/* ---------- 設定 ---------- */
const KEY = 'video-chijime';
try {
  const s = JSON.parse(localStorage.getItem(KEY) || '{}');
  if (s.limit) $('limit').value = s.limit;
  if (s.mode) $('mode').value = s.mode;
  if (s.audio === false) $('audio').checked = false;
} catch (e) { /* 保存できない環境では既定値で動く */ }
const settings = () => ({ limitMB: Math.min(4000, Math.max(1, Number($('limit').value) || 400)), mode: $('mode').value, audio: $('audio').checked });
for (const id of ['limit', 'mode', 'audio']) $(id).addEventListener('change', () => {
  const s = settings();
  try { localStorage.setItem(KEY, JSON.stringify({ limit: s.limitMB, mode: s.mode, audio: s.audio })); } catch (e) { /* 同上 */ }
});

/* ---------- 1本ごとの表示 ---------- */
function addJob(file) {
  const el = $('tpl').content.firstElementChild.cloneNode(true), q = s => el.querySelector(s);
  const job = { file, el, q, options: settings(), frames: [], state: 'wait' };
  q('.name').textContent = file.name;
  q('.src span').textContent = '元 ' + size(file.size);
  q('.stop').onclick = () => stop(job);
  axis(job);
  $('jobs').append(el);
  jobs.push(job);
  if (file.size <= job.options.limitMB * 1e6) {
    job.state = 'skip';
    say(job, `${job.options.limitMB} MB 以下なので、縮めずにそのまま渡せます。`);
    q('.out').hidden = true; q('.stop').hidden = true;
  } else say(job, '順番を待っています');
}
const say = (job, text) => { job.q('.state').textContent = text; };

function axis(job, out) {
  const cap = job.options.limitMB * 1e6, max = Math.max(job.file.size, cap * 1.25), w = b => Math.min(100, b / max * 100) * 0.74;
  job.q('.src i').style.width = w(job.file.size) + '%';
  job.q('.out i').style.width = w(out || 0) + '%';
  job.q('.cap').style.left = w(cap) + '%';
  job.q('.cap').textContent = `上限 ${job.options.limitMB} MB`;
  if (out) job.q('.out span').textContent = size(out);
}

function finish(job, m) {
  const { q } = job, src = job.source;
  job.done = m; job.state = 'done';
  axis(job, m.blob.size);
  say(job, `完了（${span((performance.now() - job.t0) / 1000)}）`);
  const [head, why] = verdict(m.check);
  q('.verdict').textContent = head;
  q('.why').textContent = why + (m.audioSkipped ? ' 音声はこのブラウザで変換できない形式だったため、入っていません。' : '') + (src.audioTracks > 1 ? ' 音声が複数入っていたので、主な1本だけを残しました。' : '');
  const rows = [
    ['サイズ', `${size(job.file.size)} → ${size(m.blob.size)}`],
    ['画面', `${src.width}×${src.height} → ${m.plan.w}×${m.plan.h}`],
    ['コマ数', `${fps(src.fps)} → ${fps(m.plan.fps)} fps`],
    ['音声', m.audio ? `${CODEC[m.audio.codec]} ${m.audio.bps / 1000}kbps` : 'なし'],
    ['長さ', clock(m.check.duration)],
    ['元との一致度', `${(m.check.mean * 100).toFixed(1)}%`],
  ];
  q('dl').replaceChildren(...rows.map(([k, v]) => { const d = document.createElement('div'), t = document.createElement('dt'), c = document.createElement('dd'); t.textContent = k; c.textContent = v; d.append(t, c); return d; }));
  q('.result').hidden = false; q('.stop').hidden = true;
  const out = job.file.name.replace(/\.[^.]*$/, '') + '_縮小.mp4';
  q('.save').onclick = () => save(job, m.blob, out);
  q('.memo').onclick = async () => {
    const b = q('.memo'), old = b.textContent;
    try { await navigator.clipboard.writeText(memo(job)); b.textContent = 'コピーしました'; }
    catch (e) { const t = document.createElement('textarea'); t.value = memo(job); q('.acts').after(t); t.style.cssText = 'width:100%;height:9em;margin-top:12px;color:#000'; t.select(); b.textContent = '下の文章をコピーしてください'; }
    setTimeout(() => { b.textContent = old; }, 2500);
  };
  compare(job);
  if (!window.claude) save(job, m.blob, out);
}

async function save(job, blob, name) {
  if (window.claude) {
    downloads = downloads || await claude.use('downloads');
    if (!downloads) return say(job, 'この画面からは保存できません。ブラウザで開き直してください。');
    try { await downloads.save({ filename: name, data: blob }); say(job, '保存しました'); }
    catch (e) { if (e.code !== 'declined') say(job, `保存できませんでした（${e.code || e.message}）。もう一度「保存する」を押してください。`); }
    return;
  }
  const a = document.createElement('a');
  a.href = job.url = job.url || URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a); a.click(); a.remove();
  say(job, 'ダウンロードフォルダに保存しました');
}

function compare(job) {
  const { q, frames } = job, [after, before] = q('.pair').querySelectorAll('img');
  if (!frames.length) { q('.cmp').hidden = true; return; }
  const move = x => { before.style.clipPath = `inset(0 ${100 - x}% 0 0)`; q('.pair').style.setProperty('--x', x + '%'); };
  const show = i => {
    after.src = frames[i].afterUrl; before.src = frames[i].beforeUrl;
    q('.times').querySelectorAll('button').forEach((b, k) => b.setAttribute('aria-pressed', k === i));
  };
  q('.times').replaceChildren(...frames.map((f, i) => {
    f.afterUrl = URL.createObjectURL(f.after); f.beforeUrl = URL.createObjectURL(f.before);
    const b = document.createElement('button'); b.textContent = clock(f.t); b.onclick = () => show(i); return b;
  }));
  q('.slide input').oninput = e => move(e.target.value);
  q('.zoom').onclick = () => { q('.zoom').textContent = q('.view').classList.toggle('full') ? '幅に合わせる' : '等倍で見る'; };
  move(50); show(0);
}

/* ---------- 変換エンジンの起動 ---------- */
const scriptUrl = text => URL.createObjectURL(new Blob([text], { type: 'text/javascript' }));

/** 隔離されたフレームの中など、別スレッドでは動画の機能が使えない環境がある */
const canUseWorker = new Promise(ok => {
  setTimeout(() => ok(false), 4000);
  try {
    const w = new Worker(scriptUrl('postMessage(typeof VideoEncoder !== "undefined" && typeof VideoDecoder !== "undefined")'));
    w.onmessage = e => { ok(e.data); w.terminate(); };
    w.onerror = () => ok(false);
  } catch (e) { ok(false); }
});
let engineUrl = null, inPage = null;

/** Worker と同じ使い方（onmessage / postMessage / terminate）で、使える方の場所にエンジンを用意する */
async function startEngine() {
  const [lib, engine] = [$('lib-src').textContent, $('engine-src').textContent];
  if (await canUseWorker) {
    engineUrl = engineUrl || scriptUrl(lib + '\n' + engine);
    return new Worker(engineUrl);
  }
  if (!inPage) {
    const tag = document.createElement('script');
    tag.textContent = `window.chijimeEngine = () => { ${lib}\n const host = { Mediabunny }; (function (self) { ${engine}\n })(host); return host; };`;
    document.head.append(tag);
    inPage = window.chijimeEngine;
  }
  const host = inPage(), shell = { onmessage: null, onerror: null };
  let dead = false;
  // 中止したら次の進捗報告で例外を投げ、エンジンに後片付けをさせる
  host.postMessage = data => { if (dead) throw new Error('stopped'); shell.onmessage({ data }); };
  shell.postMessage = data => { host.onmessage({ data }).catch(() => {}); };
  shell.terminate = () => { dead = true; };
  return shell;
}

/* ---------- 実行 ---------- */
function fail(job, code, detail) {
  const e = ERROR[code] || ERROR.unknown;
  job.state = 'error'; job.el.classList.add('bad');
  say(job, typeof e === 'function' ? e(detail || '') : e);
  job.q('.out').hidden = true; job.q('.stop').hidden = true;
}

function stop(job) {
  if (job.state === 'run') { if (job.worker) job.worker.terminate(); running = null; }
  job.state = 'stop';
  jobs.splice(jobs.indexOf(job), 1);
  job.el.remove();
  next();
}

async function next() {
  $('drop').classList.toggle('small', jobs.length > 0);
  if (running) return;
  const job = jobs.find(j => j.state === 'wait');
  if (!job) { if (lock) { lock.release().catch(() => {}); lock = null; } return; }
  running = job; job.state = 'run'; job.t0 = performance.now();
  awake();
  const w = await startEngine();
  if (job.state !== 'run') { w.terminate(); return; }
  job.worker = w;
  const over = () => { w.terminate(); running = null; next(); };
  let started = 0;
  w.onerror = e => { fail(job, 'unknown', e.message || 'worker'); over(); };
  w.onmessage = ({ data: m }) => {
    if (m.type === 'source') job.source = m;
    if (m.type === 'phase') { started = performance.now(); say(job, PHASE[m.name] + (m.plan && m.plan.attempt > 1 ? `（${m.plan.attempt}回目）` : '')); if (m.plan) job.plan = m.plan; }
    if (m.type === 'progress') {
      let text = PHASE[m.name] + ` ${Math.floor(m.p * 100)}%`;
      const spent = (performance.now() - started) / 1000;
      if (m.name === 'encode') {
        text += `（${job.plan.w}×${job.plan.h}・${fps(job.plan.fps)}fps）`;
        if (spent > 4 && m.p > 0.01) text += ` 残り${span(spent / m.p * (1 - m.p))}`;
        if (m.bytes) axis(job, m.bytes);
      }
      say(job, text);
    }
    if (m.type === 'frame') job.frames.push(m);
    if (m.type === 'done') { finish(job, m); over(); }
    if (m.type === 'error') { fail(job, m.code, m.detail); over(); }
  };
  w.postMessage({ file: job.file, options: job.options });
}

/** 長い変換の途中でパソコンが眠らないようにする */
async function awake() {
  try { if (!lock && navigator.wakeLock) { lock = await navigator.wakeLock.request('screen'); lock.addEventListener('release', () => { lock = null; }); } } catch (e) { /* 使えなくても変換はできる */ }
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && running) awake(); });
addEventListener('beforeunload', e => { if (running) e.preventDefault(); });

function take(files) {
  for (const f of files) addJob(f);
  next();
}
$('file').addEventListener('change', e => { take([...e.target.files]); e.target.value = ''; });
let depth = 0;
const hasFiles = e => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
addEventListener('dragenter', e => { if (hasFiles(e)) { depth++; $('drop').classList.add('over'); } });
addEventListener('dragleave', e => { if (hasFiles(e) && --depth <= 0) { depth = 0; $('drop').classList.remove('over'); } });
addEventListener('dragover', e => { if (hasFiles(e)) e.preventDefault(); });
addEventListener('drop', e => { if (!hasFiles(e)) return; e.preventDefault(); depth = 0; $('drop').classList.remove('over'); take([...e.dataTransfer.files]); });

if (typeof VideoEncoder === 'undefined' || typeof OffscreenCanvas === 'undefined') {
  $('warn').hidden = false;
  $('warn').firstElementChild.textContent = 'このブラウザには動画を変換する機能がありません。最新の Chrome か Edge で開いてください。';
}
}
