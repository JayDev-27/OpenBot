// Local AI models for the video brain, via transformers.js. Everything runs on this machine.
// Models download once into <data>/models on first use, then work offline.
//   Whisper  → speech to text with timestamps
//   CLIP     → images and text in one vector space ("find the whiteboard")
//   MiniLM   → sentence embeddings for meaning-based transcript search
import path from 'node:path';
import { DATA, getSetting } from '../db.js';

let tf = null;
async function lib() {
  if (tf) return tf;
  tf = await import('@huggingface/transformers');
  tf.env.cacheDir = path.join(DATA, 'models');
  tf.env.allowLocalModels = true;
  return tf;
}

const cache = new Map();
// Load each model once, even if several callers ask at the same time.
function once(key, load) {
  if (!cache.has(key)) cache.set(key, load().catch((e) => { cache.delete(key); throw e; }));
  return cache.get(key);
}

export const CLIP_MODEL = 'Xenova/clip-vit-base-patch32';
export const TEXT_MODEL = 'Xenova/all-MiniLM-L6-v2';

/** Transcribe 16 kHz mono float32 audio. Returns [{start, end, text}]. */
export async function transcribe(audio, { onProgress } = {}) {
  const { pipeline } = await lib();
  const model = getSetting('whisperModel', 'Xenova/whisper-base');
  const asr = await once(`asr:${model}`, () => pipeline('automatic-speech-recognition', model));
  const english = /\.en$/.test(model);
  // Whisper works on 30 s windows; feed it chunks so we can report progress and keep memory flat.
  const SR = 16000, CHUNK = 30 * SR;
  const out = [];
  let language = english ? 'en' : null;
  for (let offset = 0; offset < audio.length; offset += CHUNK) {
    const piece = audio.subarray(offset, Math.min(audio.length, offset + CHUNK));
    if (piece.length < SR * 0.3) break;
    const base = offset / SR;
    const r = await asr(piece, { return_timestamps: true, ...(english ? {} : { task: 'transcribe' }) });
    for (const c of r.chunks || [{ timestamp: [0, piece.length / SR], text: r.text }]) {
      const text = String(c.text || '').trim();
      if (!text || /^\[(BLANK_AUDIO|MUSIC|NOISE)\]$/i.test(text) || /^\(.*\)$/.test(text)) continue;
      const [s, e] = c.timestamp || [0, null];
      out.push({ start: base + (s ?? 0), end: base + (e ?? Math.min(30, piece.length / SR)), text });
    }
    if (r.language && !language) language = r.language;
    onProgress?.(Math.min(1, (offset + CHUNK) / audio.length));
  }
  return { segments: out, language };
}

/** Sentence embeddings (normalized), one Float32 vector per text. */
export async function embedText(texts) {
  if (!texts.length) return [];
  const { pipeline } = await lib();
  const fe = await once('minilm', () => pipeline('feature-extraction', TEXT_MODEL));
  const vectors = [];
  for (let i = 0; i < texts.length; i += 32) {
    const t = await fe(texts.slice(i, i + 32), { pooling: 'mean', normalize: true });
    vectors.push(...t.tolist());
  }
  return vectors;
}

async function clipVision() {
  const { AutoProcessor, CLIPVisionModelWithProjection } = await lib();
  return once('clip-vision', async () => ({
    processor: await AutoProcessor.from_pretrained(CLIP_MODEL),
    model: await CLIPVisionModelWithProjection.from_pretrained(CLIP_MODEL),
  }));
}
async function clipText() {
  const { AutoTokenizer, CLIPTextModelWithProjection } = await lib();
  return once('clip-text', async () => ({
    tokenizer: await AutoTokenizer.from_pretrained(CLIP_MODEL),
    model: await CLIPTextModelWithProjection.from_pretrained(CLIP_MODEL),
  }));
}

const normalize = (arr) => {
  let n = 0;
  for (const x of arr) n += x * x;
  n = Math.sqrt(n) || 1;
  return arr.map((x) => x / n);
};

/** CLIP image embeddings for image files on disk. */
export async function embedImages(files, { onProgress } = {}) {
  const { RawImage } = await lib();
  const { processor, model } = await clipVision();
  const out = [];
  for (let i = 0; i < files.length; i++) {
    const image = await RawImage.read(files[i]);
    const inputs = await processor(image);
    const { image_embeds } = await model(inputs);
    out.push(normalize(Array.from(image_embeds.data)));
    onProgress?.((i + 1) / files.length);
  }
  return out;
}

/** CLIP text embedding for a search query (matches against image embeddings). */
export async function embedClipText(text) {
  const { tokenizer, model } = await clipText();
  const inputs = tokenizer([text], { padding: true, truncation: true });
  const { text_embeds } = await model(inputs);
  return normalize(Array.from(text_embeds.data));
}

export const cosine = (a, b) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
};
