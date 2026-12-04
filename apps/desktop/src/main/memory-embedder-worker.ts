/**
 * Worker thread of the local memory embedder (step P4). It runs the ONNX model, so the main thread never blocks.
 * Build: esbuild bundles this file with @huggingface/transformers into dist/memory-embedder-worker.mjs. The native package
 * onnxruntime-node stays external and loads from node_modules (staged in resources when the app is packaged).
 *
 * Model files: the first start downloads them from Hugging Face (a pinned revision) into modelsDir. This is the only network use.
 * After the download, the worker checks the SHA-256 of the model file and of tokenizer.json. Only when both are correct, it writes a marker file.
 * A wrong hash, or any failure, deletes the model folder, so the next try downloads again.
 * With the marker, the worker turns remote access off and loads from modelsDir only.
 * The worker never sends text to any service.
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { AutoModel, AutoTokenizer, env, FeatureExtractionPipeline, pipeline } from '@huggingface/transformers';
import type { PretrainedConfig } from '@huggingface/transformers';
import type { MemoryEmbeddingSource } from './memory-embedder-source.js';
import { assertModelFiles } from './memory-embedder-verify.js';

export interface EmbedderWorkerData { modelsDir: string; source: MemoryEmbeddingSource; dimensions: number }
export type EmbedderWorkerRequest = { type: 'embed'; id: number; input: string };
export type EmbedderWorkerReply =
  | { type: 'ready' }
  | { type: 'error'; message: string }
  | { type: 'result'; id: number; vector: number[] }
  | { type: 'failure'; id: number; message: string };

const MARKER = '.download-complete';
const data = workerData as EmbedderWorkerData;
const port = parentPort!;
const post = (reply: EmbedderWorkerReply): void => port.postMessage(reply);
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

type Extractor = (input: string, options: { pooling: 'mean'; normalize: boolean }) => Promise<{ data: Float32Array | number[] }>;

/**
 * Loads the verified files from the local revision folder.
 * transformers.js 4.3.2 finds tokenizer.json only at a path without the revision (get_tokenizer_files has no revision option),
 * so a pipeline() call with `revision` loads the model but gives it no tokenizer. The folder path as model id avoids that.
 * config.json lives in modelFolder/ (the library fetches it without the revision), so the worker passes it as `config`.
 */
async function loadLocalExtractor(modelFolder: string): Promise<Extractor> {
  const { source } = data;
  const revisionFolder = path.join(modelFolder, source.revision);
  const configFile = [path.join(revisionFolder, 'config.json'), path.join(modelFolder, 'config.json')].find((file) => existsSync(file));
  if (!configFile) throw new Error('model file missing: config.json');
  const config = JSON.parse(await readFile(configFile, 'utf8')) as PretrainedConfig;
  const [tokenizer, model] = await Promise.all([
    AutoTokenizer.from_pretrained(revisionFolder, { local_files_only: true }),
    AutoModel.from_pretrained(revisionFolder, { config, dtype: source.dtype, device: 'cpu', subfolder: 'onnx', local_files_only: true }),
  ]);
  return new FeatureExtractionPipeline({ task: 'feature-extraction', model, tokenizer }) as unknown as Extractor;
}

async function loadModel(): Promise<Extractor> {
  const { source } = data;
  const modelFolder = path.join(data.modelsDir, ...source.repository.split('/'));
  const marker = path.join(modelFolder, MARKER);
  const downloaded = existsSync(marker);
  await mkdir(data.modelsDir, { recursive: true });
  env.cacheDir = data.modelsDir;
  env.localModelPath = data.modelsDir;
  env.allowLocalModels = true;
  // With a finished download the worker stays offline. Without it, the worker may download once.
  env.allowRemoteModels = !downloaded;
  try {
    // Every start with a finished download checks the hashes before the model loads.
    if (downloaded) {
      await assertModelFiles(modelFolder, source.sha256, source.revision);
    } else {
      // The first start fetches the pinned revision into modelFolder/<revision>/ (and config.json into modelFolder/).
      const fetched = await pipeline('feature-extraction', source.repository, { dtype: source.dtype, device: 'cpu', revision: source.revision });
      await assertModelFiles(modelFolder, source.sha256, source.revision);
      await writeFile(marker, `${source.revision}\n`);
      await fetched.dispose();
    }
    env.allowRemoteModels = false;
    return await loadLocalExtractor(modelFolder);
  } catch (error) {
    // Damaged, wrong or partial files: delete the folder (and with it the marker) so the next attempt downloads again.
    await rm(modelFolder, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

let extractor: Extractor | null = null;
const ready = loadModel().then((loaded) => { extractor = loaded; post({ type: 'ready' }); }, (error) => { post({ type: 'error', message: messageOf(error) }); });

port.on('message', (request: EmbedderWorkerRequest) => {
  if (request.type !== 'embed') return;
  void ready.then(async () => {
    if (!extractor) { post({ type: 'failure', id: request.id, message: 'model not loaded' }); return; }
    try {
      const output = await extractor(request.input, { pooling: 'mean', normalize: true });
      const vector = Array.from(output.data);
      if (vector.length !== data.dimensions) throw new Error(`vector length ${vector.length}, expected ${data.dimensions}`);
      post({ type: 'result', id: request.id, vector });
    } catch (error) {
      post({ type: 'failure', id: request.id, message: messageOf(error) });
    }
  });
});
