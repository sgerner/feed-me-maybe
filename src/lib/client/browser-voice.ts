import type { KokoroRequest, KokoroResponse } from './kokoro-worker.ts';

const READY_KEY = 'feed-me-maybe:browser-voice';
// Cache names used by kokoro-js and its model loader.
const CACHE_NAMES = ['transformers-cache', 'kokoro-voices'];
const DEFAULT_VOICE = 'af_heart';
const SPEED_TEST_TEXT =
  'This short sample checks how quickly your device can read articles aloud.';

type Backend = 'webgpu' | 'wasm';
type Result = { audio?: Blob; seconds?: number };
type Pending = {
  resolve: (result: Result) => void;
  reject: (error: Error) => void;
  onProgress?: (fraction: number) => void;
};
type RequestBody =
  | Omit<Extract<KokoroRequest, { type: 'load' }>, 'id'>
  | Omit<Extract<KokoroRequest, { type: 'generate' }>, 'id'>;

let worker: Worker | null = null;
let loading: Promise<unknown> | null = null;
let nextId = 0;
const pending = new Map<number, Pending>();

function resetWorker(message: string): void {
  worker?.terminate();
  worker = null;
  loading = null;
  for (const { reject } of pending.values()) reject(new Error(message));
  pending.clear();
}

function getWorker(): Worker {
  if (worker) return worker;
  worker = new Worker(new URL('./kokoro-worker.ts', import.meta.url), {
    type: 'module',
  });
  worker.onmessage = ({ data }: MessageEvent<KokoroResponse>) => {
    const request = pending.get(data.id);
    if (!request) return;
    if (data.type === 'progress') {
      if (data.total > 0) request.onProgress?.(data.loaded / data.total);
      return;
    }
    pending.delete(data.id);
    if (data.type === 'done') request.resolve(data);
    else request.reject(new Error(data.message));
  };
  worker.onerror = () => resetWorker('The downloaded voice stopped working');
  return worker;
}

function send(
  body: RequestBody,
  onProgress?: (fraction: number) => void,
): Promise<Result> {
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject, onProgress });
    getWorker().postMessage({ ...body, id });
  });
}

function readBackend(): Backend | null {
  try {
    const value = localStorage.getItem(READY_KEY);
    return value === 'webgpu' || value === 'wasm' ? value : null;
  } catch {
    return null;
  }
}

export function isBrowserVoiceReady(): boolean {
  return readBackend() !== null;
}

export async function detectBrowserVoiceBackend(): Promise<Backend> {
  const gpu = (
    navigator as { gpu?: { requestAdapter: () => Promise<unknown> } }
  ).gpu;
  try {
    return (await gpu?.requestAdapter()) ? 'webgpu' : 'wasm';
  } catch {
    return 'wasm';
  }
}

async function loadVoice(
  backend: Backend,
  onProgress?: (fraction: number) => void,
): Promise<void> {
  loading ??= send(
    { type: 'load', webgpu: backend === 'webgpu' },
    onProgress,
  ).catch((error: unknown) => {
    loading = null;
    throw error;
  });
  await loading;
}

/**
 * Downloads the voice and returns how many seconds of speech this device can
 * generate per second. Below 1, playback has to pause between passages.
 */
export async function downloadBrowserVoice(
  backend: Backend,
  onProgress: (fraction: number) => void,
): Promise<number> {
  await loadVoice(backend, onProgress);
  // The first run includes one-off setup, so time the second.
  await send({ type: 'generate', text: 'Ready.', voice: DEFAULT_VOICE });
  const startedAt = performance.now();
  const { seconds = 0 } = await send({
    type: 'generate',
    text: SPEED_TEST_TEXT,
    voice: DEFAULT_VOICE,
  });
  const elapsed = (performance.now() - startedAt) / 1000;
  localStorage.setItem(READY_KEY, backend);
  return seconds / elapsed;
}

export async function removeBrowserVoice(): Promise<void> {
  localStorage.removeItem(READY_KEY);
  resetWorker('The downloaded voice was removed');
  await Promise.all(CACHE_NAMES.map((name) => caches.delete(name)));
}

export async function generateBrowserSpeech(
  text: string,
  voice = '',
): Promise<Blob> {
  const backend = readBackend();
  if (!backend) throw new Error('The voice is not downloaded');
  await loadVoice(backend);
  const { audio } = await send({
    type: 'generate',
    text,
    voice: voice || DEFAULT_VOICE,
  });
  if (!audio) throw new Error('The downloaded voice made no audio');
  return audio;
}
