import { env, KokoroTTS } from 'kokoro-js';

type GenerateOptions = NonNullable<Parameters<KokoroTTS['generate']>[1]>;

const MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX';

export type KokoroRequest =
  | { id: number; type: 'load'; webgpu: boolean }
  | { id: number; type: 'generate'; text: string; voice: string };

export type KokoroResponse =
  | { id: number; type: 'progress'; loaded: number; total: number }
  | { id: number; type: 'done'; audio?: Blob; seconds?: number }
  | { id: number; type: 'error'; message: string };

let model: Promise<KokoroTTS> | null = null;

function reply(message: KokoroResponse): void {
  self.postMessage(message);
}

function loadModel(id: number, webgpu: boolean): Promise<KokoroTTS> {
  // Load the runtime bundled with this app instead of the library's CDN copy.
  (env as { wasmPaths: unknown }).wasmPaths = undefined;
  return KokoroTTS.from_pretrained(MODEL_ID, {
    device: webgpu ? 'webgpu' : 'wasm',
    dtype: webgpu ? 'fp32' : 'q8',
    progress_callback: (progress) => {
      if (progress.status === 'progress' && progress.file.endsWith('.onnx')) {
        const { loaded, total } = progress;
        reply({ id, type: 'progress', loaded, total });
      }
    },
  });
}

async function handle(request: KokoroRequest): Promise<void> {
  const { id } = request;
  try {
    if (request.type === 'load') {
      model ??= loadModel(id, request.webgpu);
      await model;
      reply({ id, type: 'done' });
      return;
    }
    if (!model) throw new Error('The voice is not loaded');
    const audio = await (
      await model
    ).generate(request.text, {
      voice: request.voice as GenerateOptions['voice'],
    });
    reply({
      id,
      type: 'done',
      audio: audio.toBlob(),
      seconds: audio.audio.length / audio.sampling_rate,
    });
  } catch (error) {
    if (request.type === 'load') model = null;
    reply({
      id,
      type: 'error',
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

// The model handles one passage at a time.
let queue = Promise.resolve();
self.onmessage = (event: MessageEvent<KokoroRequest>) => {
  queue = queue.then(() => handle(event.data));
};
