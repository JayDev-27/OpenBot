// Video records, multimodal search (exact words + meaning + visuals) and Q&A over transcripts.
import fs from 'node:fs';
import path from 'node:path';
import { all, get, run, now, uid, json, fromBlob } from '../db.js';
import { videoDir, fmtTime } from './pipeline.js';
import { embedText, embedClipText, cosine } from './models.js';

export function createVideoRecord({ title, filename, mime, source_url = null, parent_id = null, clip_start = null, clip_end = null }) {
  const id = uid();
  run(`INSERT INTO videos(id, title, filename, mime, status, stage, progress, source_url, parent_id, clip_start, clip_end, created_at, updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  id, String(title || 'Untitled').slice(0, 200), filename, mime, 'queued', 'Queued', 0, source_url, parent_id, clip_start, clip_end, now(), now());
  videoDir(id);
  return get('SELECT * FROM videos WHERE id = ?', id);
}

export function serialize(v) {
  if (!v) return v;
  const dir = path.join(videoDir(v.id));
  return {
    ...v,
    tags: json(v.tags, []),
    chapters: json(v.chapters, []),
    src: `/media/${v.id}/${encodeURIComponent(v.filename || 'source.mp4')}`,
    thumb: fs.existsSync(path.join(dir, 'thumb.jpg')) ? `/media/${v.id}/thumb.jpg?v=${v.updated_at || 0}` : null,
  };
}

export function deleteVideo(id) {
  run('DELETE FROM views WHERE video_id = ?', id);
  run('DELETE FROM segments WHERE video_id = ?', id);
  run('DELETE FROM frames WHERE video_id = ?', id);
  run('DELETE FROM videos WHERE id = ?', id);
  fs.rmSync(videoDir(id), { recursive: true, force: true });
}

// ---------------- search ----------------
const SEMANTIC_MIN = 0.35; // MiniLM cosine: paraphrases of a line typically score 0.38-0.5
const VISUAL_MIN = 0.25; // CLIP text↔image cosine: real matches ~0.27-0.33; text-heavy screenshots sit ~0.24 for any wordy query

/**
 * Hits: [{ video_id, t, type: 'speech' | 'visual', text?, frame?, score }]
 * Speech = exact words and meaning; visual = what is on screen.
 */
export async function search(q, { videoId = null, limit = 20 } = {}) {
  q = String(q || '').trim();
  if (!q) return [];
  const where = videoId ? 'AND s.video_id = ?' : '';
  const scope = videoId ? [videoId] : [];
  const ready = "v.status = 'ready'";
  const hits = [];

  // exact words
  const words = q.toLowerCase().split(/\s+/).filter((w) => w.length > 1);
  for (const s of all(`SELECT s.id, s.video_id, s.start, s.text FROM segments s JOIN videos v ON v.id = s.video_id WHERE ${ready} AND lower(s.text) LIKE ? ${where} LIMIT 300`, `%${q.toLowerCase()}%`, ...scope)) {
    hits.push({ video_id: s.video_id, t: s.start, type: 'speech', text: s.text, score: 1.5 });
  }
  if (words.length > 1) {
    for (const s of all(`SELECT s.video_id, s.start, s.text FROM segments s JOIN videos v ON v.id = s.video_id WHERE ${ready} ${where} AND ${words.map(() => 'lower(s.text) LIKE ?').join(' AND ')} LIMIT 200`, ...scope, ...words.map((w) => `%${w}%`))) {
      hits.push({ video_id: s.video_id, t: s.start, type: 'speech', text: s.text, score: 1.2 });
    }
  }

  // meaning (MiniLM over transcript lines)
  try {
    const [qv] = await embedText([q]);
    const scored = all(`SELECT s.video_id, s.start, s.text, s.embedding FROM segments s JOIN videos v ON v.id = s.video_id WHERE ${ready} AND s.embedding IS NOT NULL ${where}`, ...scope)
      .map((s) => ({ ...s, sim: cosine(qv, fromBlob(s.embedding)) }));
    const best = Math.max(0, ...scored.map((s) => s.sim));
    // keep lines that clearly match, and only those close to the best match (not loosely related ones)
    for (const s of scored) if (s.sim >= SEMANTIC_MIN && s.sim >= best - 0.08) hits.push({ video_id: s.video_id, t: s.start, type: 'speech', text: s.text, score: s.sim });
  } catch (e) { console.warn('[search] meaning search unavailable:', e.message); }

  // visuals (CLIP text vs sampled frames)
  try {
    const qv = await embedClipText(q);
    const scored = all(`SELECT s.video_id, s.t, s.file, s.embedding FROM frames s JOIN videos v ON v.id = s.video_id WHERE ${ready} AND s.embedding IS NOT NULL ${where}`, ...scope)
      .map((f) => ({ ...f, sim: cosine(qv, fromBlob(f.embedding)) }))
      .sort((a, b) => b.sim - a.sim);
    const best = scored[0]?.sim || 0;
    for (const f of scored.slice(0, 40)) {
      if (f.sim < VISUAL_MIN || f.sim < best - 0.035) break;
      hits.push({ video_id: f.video_id, t: f.t, type: 'visual', frame: `/media/${f.video_id}/${f.file}`, score: 0.3 + (f.sim - VISUAL_MIN) * 5 }); // ~0.3-0.7, below clear speech matches
    }
  } catch (e) { console.warn('[search] visual search unavailable:', e.message); }

  // collapse near-duplicates (same video + type within 4 s), keep the strongest
  hits.sort((a, b) => b.score - a.score);
  const kept = [];
  for (const h of hits) {
    if (kept.some((k) => k.video_id === h.video_id && k.type === h.type && Math.abs(k.t - h.t) < 4)) continue;
    kept.push(h);
    if (kept.length >= limit) break;
  }
  return kept;
}

/** Library-wide search, grouped by video. Also matches titles, tags and summaries. */
export async function searchLibrary(q) {
  q = String(q || '').trim();
  if (!q) return [];
  const hits = await search(q, { limit: 200 });
  const groups = new Map();
  for (const h of hits) {
    if (!groups.has(h.video_id)) groups.set(h.video_id, { score: 0, hits: [] });
    const g = groups.get(h.video_id);
    g.score = Math.max(g.score, h.score);
    if (g.hits.length < 8) g.hits.push(h);
  }
  const like = `%${q.toLowerCase()}%`;
  for (const v of all("SELECT id FROM videos WHERE status = 'ready' AND (lower(title) LIKE ? OR lower(tags) LIKE ? OR lower(coalesce(summary, '')) LIKE ?)", like, like, like)) {
    if (!groups.has(v.id)) groups.set(v.id, { score: 1, hits: [] });
    else groups.get(v.id).score += 0.5;
  }
  return [...groups.entries()]
    .map(([id, g]) => ({ video: serialize(get('SELECT * FROM videos WHERE id = ?', id)), score: g.score, hits: g.hits.sort((a, b) => a.t - b.t) }))
    .filter((g) => g.video)
    .sort((a, b) => b.score - a.score);
}

// ---------------- questions ----------------
const clipText = (s, n) => (s.length > n ? s.slice(0, n) + '\n…' : s);

/**
 * Answer a question from one video's transcript (videoId) or the whole library.
 * Single video: cite moments as [m:ss]. Library: cite as [video:<id> @ m:ss].
 */
export async function askVideo(question, { videoId = null, history = [], onToken } = {}) {
  const { chat } = await import('../llm.js');
  let system, context;
  if (videoId) {
    const v = get('SELECT * FROM videos WHERE id = ?', videoId);
    if (!v) throw new Error('Video not found');
    const segs = all('SELECT start, text FROM segments WHERE video_id = ? ORDER BY start', videoId);
    let transcript = segs.map((s) => `[${fmtTime(s.start)}] ${s.text}`).join('\n');
    if (transcript.length > 16000) {
      // long video: keep the most relevant lines in order, plus the summary for the big picture
      const rel = new Set((await search(question, { videoId, limit: 60 })).filter((h) => h.type === 'speech').map((h) => Math.round(h.t)));
      transcript = segs.filter((s) => rel.has(Math.round(s.start))).map((s) => `[${fmtTime(s.start)}] ${s.text}`).join('\n') || clipText(transcript, 16000);
    }
    const visual = (await search(question, { videoId, limit: 6 }).catch(() => [])).filter((h) => h.type === 'visual');
    system = `You answer questions about the video "${v.title}" using only its transcript and visual index. Cite moments with timestamps in square brackets like [1:23]. If the answer isn't in the video, say so briefly.`;
    context = [
      v.summary ? `Summary: ${v.summary}` : '',
      `Transcript:\n${transcript || '(no speech)'}`,
      visual.length ? `Moments that visually match the question: ${visual.map((h) => `[${fmtTime(h.t)}]`).join(', ')}` : '',
    ].filter(Boolean).join('\n\n');
  } else {
    const hits = await search(question, { limit: 40 });
    if (!hits.length) return { answer: "I couldn't find anything about that in your video library yet." };
    const titles = new Map(all('SELECT id, title, summary FROM videos').map((v) => [v.id, v]));
    const lines = hits.sort((a, b) => (a.video_id === b.video_id ? a.t - b.t : a.video_id.localeCompare(b.video_id)))
      .map((h) => `[video:${h.video_id} @ ${fmtTime(h.t)}] (${titles.get(h.video_id)?.title || 'video'}) ${h.type === 'visual' ? '(on screen: visual match)' : h.text}`);
    const summaries = [...new Set(hits.map((h) => h.video_id))].slice(0, 8)
      .map((id) => `- ${titles.get(id)?.title}: ${titles.get(id)?.summary || '(no summary)'}`);
    system = 'You answer questions about the user\'s video library using only the excerpts given. Cite every moment you use exactly as [video:<id> @ m:ss], copying the id and time from the excerpts.';
    context = `Videos:\n${summaries.join('\n')}\n\nExcerpts:\n${clipText(lines.join('\n'), 16000)}`;
  }
  const messages = [
    { role: 'system', content: `${system}\n\n${context}` },
    ...history.slice(-6).map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content || '') })),
    { role: 'user', content: question },
  ];
  const r = await chat({ messages, onToken });
  return { answer: r.content.trim() || "I couldn't find an answer in the video." };
}
