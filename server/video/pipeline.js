// Video processing: probe → thumbnail → audio → Whisper transcript → meaning index →
// sampled frames → CLIP visual index → AI summary, tags and chapters.
// One video at a time (the models are heavy); progress is streamed to the UI as `video` events.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { VIDEO_DIR, all, get, run, now, toBlob, json } from '../db.js';
import { emit } from '../events.js';
import { transcribe, embedText, embedImages } from './models.js';
import { createVideoRecord } from './library.js';

export const videoDir = (id) => {
  const d = path.join(VIDEO_DIR, id);
  fs.mkdirSync(d, { recursive: true });
  return d;
};

export function fmtTime(t) {
  t = Math.max(0, Math.floor(t || 0));
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  return (h ? `${h}:${String(m).padStart(2, '0')}` : `${m}`) + `:${String(s).padStart(2, '0')}`;
}

// ---------------- process helpers ----------------
function exec(bin, args, { binary = false } = {}) {
  return new Promise((resolve, reject) => {
    let p;
    try { p = spawn(bin, args, { windowsHide: true }); } catch (e) { return reject(e); }
    const out = [];
    let err = '';
    p.stdout.on('data', (d) => out.push(d));
    p.stderr.on('data', (d) => { err += d; if (err.length > 20000) err = err.slice(-10000); });
    p.on('error', (e) => reject(e.code === 'ENOENT' ? new Error(`${bin} is not installed. Install it (e.g. brew install ${bin === 'ffprobe' ? 'ffmpeg' : bin}) and press Reprocess.`) : e));
    p.on('close', (code) => {
      const buf = Buffer.concat(out);
      if (code === 0) resolve(binary ? buf : buf.toString());
      else reject(new Error(`${bin} failed: ${err.trim().split('\n').slice(-2).join(' ') || `exit ${code}`}`));
    });
  });
}

function update(id, patch) {
  const keys = Object.keys(patch);
  if (!keys.length) return;
  run(`UPDATE videos SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`, ...keys.map((k) => patch[k]), now(), id);
  // the UI renders `${stage} · ${progress}%` from these events, so always send the current state
  const cur = get('SELECT status, stage, progress, error FROM videos WHERE id = ?', id) || {};
  emit('video', { id, ...cur, ...patch });
}
const stage = (id, name, progress) => update(id, { status: 'processing', stage: name, progress });

const sourceOf = (v) => path.join(videoDir(v.id), v.filename);

// Some ffmpeg installs ship without ffprobe; `ffmpeg -i` prints the same basics to stderr.
function probeWithFfmpeg(file) {
  return new Promise((resolve, reject) => {
    let err = '';
    const p = spawn('ffmpeg', ['-hide_banner', '-i', file], { windowsHide: true });
    p.stderr.on('data', (d) => (err += d));
    p.on('error', (e) => reject(e.code === 'ENOENT' ? new Error('ffmpeg is not installed. Install it (e.g. brew install ffmpeg) and press Reprocess.') : e));
    p.on('close', () => {
      const d = err.match(/Duration:\s*(\d+):(\d+):([\d.]+)/);
      const vs = err.split('\n').find((l) => /Stream #.*Video:/.test(l) && !/attached pic/.test(l));
      const size = vs && vs.match(/,\s*(\d{2,5})x(\d{2,5})[\s,[]/);
      if (!d && !vs) return reject(new Error('Could not read this file. Is it a video or audio file?'));
      resolve({
        duration: d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : 0,
        width: size ? Number(size[1]) : null, height: size ? Number(size[2]) : null,
        hasVideo: !!vs, hasAudio: /Stream #.*Audio:/.test(err),
      });
    });
  });
}

async function probe(file) {
  let raw;
  try { raw = await exec('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]); }
  catch (e) { if (/not installed/.test(e.message)) return probeWithFfmpeg(file); throw e; }
  const out = JSON.parse(raw);
  const vs = (out.streams || []).find((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
  const as = (out.streams || []).find((s) => s.codec_type === 'audio');
  return {
    duration: Number(out.format?.duration) || Number(vs?.duration) || Number(as?.duration) || 0,
    width: vs?.width || null, height: vs?.height || null,
    hasVideo: !!vs, hasAudio: !!as,
  };
}

async function audioPCM(file) {
  const buf = await exec('ffmpeg', ['-v', 'error', '-i', file, '-vn', '-ac', '1', '-ar', '16000', '-f', 'f32le', 'pipe:1'], { binary: true });
  const aligned = new ArrayBuffer(buf.length - (buf.length % 4));
  new Uint8Array(aligned).set(buf.subarray(0, aligned.byteLength));
  return new Float32Array(aligned);
}

// ---------------- the pipeline ----------------
async function processVideo(id) {
  const v = get('SELECT * FROM videos WHERE id = ?', id);
  if (!v) return;
  const file = sourceOf(v);
  if (!fs.existsSync(file)) throw new Error('Source file is missing. Upload or import it again.');
  const dir = videoDir(id);

  stage(id, 'Probing', 0.02);
  const info = await probe(file);
  update(id, { duration: info.duration, width: info.width, height: info.height, size: fs.statSync(file).size });

  if (info.hasVideo) {
    stage(id, 'Making thumbnail', 0.05);
    const at = Math.min(Math.max(1, info.duration * 0.1), Math.max(0, info.duration - 0.5));
    await exec('ffmpeg', ['-v', 'error', '-y', '-ss', String(at), '-i', file, '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '4', path.join(dir, 'thumb.jpg')]).catch(() => {});
    if (fs.existsSync(path.join(dir, 'thumb.jpg'))) emit('video', { id, thumb: `/media/${id}/thumb.jpg?v=${now()}` });
  }

  // ---- speech
  run('DELETE FROM segments WHERE video_id = ?', id);
  let segments = [];
  if (info.hasAudio) {
    stage(id, 'Extracting audio', 0.08);
    const pcm = await audioPCM(file);
    stage(id, 'Transcribing (first run downloads Whisper)', 0.1);
    const r = await transcribe(pcm, { onProgress: (p) => stage(id, 'Transcribing', 0.1 + 0.45 * p) });
    segments = r.segments;
    if (r.language) update(id, { language: r.language });
    stage(id, 'Indexing meaning', 0.56);
    const vecs = await embedText(segments.map((s) => s.text));
    const ins = 'INSERT INTO segments(video_id, start, end, text, embedding) VALUES(?,?,?,?,?)';
    segments.forEach((s, i) => run(ins, id, s.start, s.end, s.text, vecs[i] ? toBlob(vecs[i]) : null));
  }

  // ---- visuals
  run('DELETE FROM frames WHERE video_id = ?', id);
  const fdir = path.join(dir, 'frames');
  fs.rmSync(fdir, { recursive: true, force: true });
  if (info.hasVideo && info.duration > 0) {
    stage(id, 'Sampling frames', 0.62);
    fs.mkdirSync(fdir, { recursive: true });
    const every = Math.max(2, info.duration / 240); // ≤ ~240 frames per video
    await exec('ffmpeg', ['-v', 'error', '-i', file, '-vf', `fps=1/${every.toFixed(3)},scale=336:-2`, '-q:v', '5', path.join(fdir, 'f_%05d.jpg')]);
    const names = fs.readdirSync(fdir).filter((f) => f.endsWith('.jpg')).sort();
    stage(id, 'Indexing visuals (first run downloads CLIP)', 0.66);
    const vecs = await embedImages(names.map((n) => path.join(fdir, n)), { onProgress: (p) => stage(id, 'Indexing visuals', 0.66 + 0.22 * p) });
    names.forEach((n, i) => run('INSERT INTO frames(video_id, t, file, embedding) VALUES(?,?,?,?)', id, Math.min(info.duration, i * every + every / 2), `frames/${n}`, toBlob(vecs[i])));
  }

  // ---- AI summary, tags and chapters (skipped quietly if no model is set up)
  if (segments.length) {
    stage(id, 'Writing summary & chapters', 0.9);
    try {
      const { chatJSON } = await import('../llm.js');
      const transcript = segments.map((s) => `[${fmtTime(s.start)}] ${s.text}`).join('\n');
      const text = transcript.length > 14000 ? transcript.slice(0, 7000) + '\n…\n' + transcript.slice(-7000) : transcript;
      const wantChapters = info.duration >= 120;
      const r = await chatJSON(`Here is the timestamped transcript of a video titled "${v.title}".\n\n${text}\n\nReturn JSON: {"summary": "2-3 sentence summary", "tags": ["up to 6 short lowercase topic tags"]${wantChapters ? ', "chapters": [{"start": seconds as a number, "title": "short chapter title"}] (3-8 chapters, first starts at 0, in order)' : ''}}`);
      if (r) {
        const chapters = Array.isArray(r.chapters) ? r.chapters.map((c) => ({ start: Math.max(0, Number(c.start) || 0), title: String(c.title || '').slice(0, 80) })).filter((c) => c.title && c.start <= info.duration).sort((a, b) => a.start - b.start) : null;
        const patch = { summary: String(r.summary || '').slice(0, 1200) || null, tags: JSON.stringify((Array.isArray(r.tags) ? r.tags : []).map(String).slice(0, 6)) };
        if (chapters?.length && !json(v.chapters, []).length) patch.chapters = JSON.stringify(chapters);
        update(id, patch);
      }
    } catch (e) { console.warn('[video] summary skipped:', e.message); }
  }

  update(id, { status: 'ready', stage: 'Ready', progress: 1, error: null });
  emit('videos', {});
}

// ---------------- queue ----------------
const queue = [];
let busy = false;
export function enqueue(id) {
  if (!queue.includes(id)) queue.push(id);
  update(id, { status: 'queued', stage: 'Queued', progress: 0 });
  drain();
}
async function drain() {
  if (busy) return;
  busy = true;
  while (queue.length) {
    const id = queue.shift();
    try { await processVideo(id); }
    catch (e) {
      console.error('[video]', id, e.message);
      if (get('SELECT id FROM videos WHERE id = ?', id)) update(id, { status: 'error', error: e.message });
    }
  }
  busy = false;
}

/** On boot, pick up anything that was queued or interrupted mid-way. */
export function resumePending() {
  for (const v of all("SELECT id, filename FROM videos WHERE status IN ('queued', 'processing') ORDER BY created_at")) {
    if (fs.existsSync(path.join(videoDir(v.id), v.filename))) enqueue(v.id);
    else update(v.id, { status: 'error', error: 'Interrupted before the file finished downloading. Import it again.' });
  }
}

// ---------------- clips ----------------
export async function makeClip(id, start, end, title) {
  const parent = get('SELECT * FROM videos WHERE id = ?', id);
  if (!parent) throw new Error('Video not found');
  start = Math.max(0, start);
  end = Math.min(parent.duration || end, end);
  if (!(end > start)) throw new Error('end must be after start');
  const video = !!parent.width;
  const filename = video ? 'source.mp4' : 'source.m4a';
  const rec = createVideoRecord({
    title: title?.trim() || `${parent.title} (${fmtTime(start)}–${fmtTime(end)})`,
    filename, mime: video ? 'video/mp4' : 'audio/mp4', parent_id: parent.id, clip_start: start, clip_end: end,
  });
  const out = path.join(videoDir(rec.id), filename);
  const args = ['-v', 'error', '-y', '-ss', String(start), '-i', sourceOf(parent), '-t', String(end - start)];
  if (video) args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', out);
  else args.push('-vn', '-c:a', 'aac', '-b:a', '160k', out);
  await exec('ffmpeg', args);
  enqueue(rec.id);
  emit('videos', {});
  return get('SELECT * FROM videos WHERE id = ?', rec.id);
}

// ---------------- import from a URL ----------------
const MEDIA_EXT = /\.(mp4|m4v|mov|webm|mkv|avi|mp3|m4a|wav|ogg|flac|aac)$/i;

export async function importFromUrl(rec, url) {
  const dir = videoDir(rec.id);
  const ext = (new URL(url).pathname.match(MEDIA_EXT) || [])[0];
  if (ext) {
    // direct media link: stream it to disk
    const r = await fetch(url, { redirect: 'follow' });
    if (!r.ok || !r.body) throw new Error(`Download failed (HTTP ${r.status})`);
    const filename = `source${ext.toLowerCase()}`;
    const total = Number(r.headers.get('content-length')) || 0;
    const ws = fs.createWriteStream(path.join(dir, filename));
    let got = 0, last = 0;
    for await (const chunk of r.body) {
      got += chunk.length;
      if (!ws.write(chunk)) await new Promise((res) => ws.once('drain', res));
      if (total && Date.now() - last > 500) { last = Date.now(); update(rec.id, { progress: Math.min(0.99, got / total) }); }
    }
    await new Promise((res, rej) => ws.end((e) => (e ? rej(e) : res())));
    update(rec.id, { filename, mime: r.headers.get('content-type') || rec.mime, title: decodeURIComponent(path.basename(new URL(url).pathname, ext)).slice(0, 120) || rec.title });
  } else {
    // any site yt-dlp supports (for content you have the rights to)
    let title = '';
    try {
      title = (await exec('yt-dlp', ['--no-playlist', '-f', 'bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b', '--merge-output-format', 'mp4',
        '-o', path.join(dir, 'source.%(ext)s'), '--print', 'title', '--no-simulate', '--no-progress', url])).trim().split('\n')[0];
    } catch (e) {
      if (/not installed/.test(e.message)) throw new Error('That is not a direct video link. To import from video sites, install yt-dlp (brew install yt-dlp) and try again.');
      throw e;
    }
    const file = fs.readdirSync(dir).find((f) => f.startsWith('source.'));
    if (!file) throw new Error('yt-dlp finished but no file was saved');
    update(rec.id, { filename: file, title: title.slice(0, 120) || rec.title });
  }
  enqueue(rec.id);
}

// ---------------- captions ----------------
const stamp = (t, sep) => {
  const ms = Math.round(Math.max(0, t) * 1000);
  const h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000), s = Math.floor((ms % 60000) / 1000), r = ms % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}${sep}${String(r).padStart(3, '0')}`;
};

export function captions(id, fmt = 'vtt') {
  const segs = all('SELECT start, end, text FROM segments WHERE video_id = ? ORDER BY start', id);
  if (fmt === 'txt') return segs.map((s) => `[${fmtTime(s.start)}] ${s.text}`).join('\n') + '\n';
  if (fmt === 'srt') return segs.map((s, i) => `${i + 1}\n${stamp(s.start, ',')} --> ${stamp(s.end, ',')}\n${s.text}\n`).join('\n');
  return 'WEBVTT\n\n' + segs.map((s) => `${stamp(s.start, '.')} --> ${stamp(s.end, '.')}\n${s.text}\n`).join('\n');
}
