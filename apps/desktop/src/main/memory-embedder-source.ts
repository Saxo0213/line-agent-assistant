/**
 * The model files of the local memory embedder: one block. To switch the source, change only this block.
 * The fallback if the Xenova source is refused is the official intfloat repository:
 *   repository 'intfloat/multilingual-e5-small', dtype 'fp32' (file onnx/model.onnx, about 470 MB), a pinned commit of that repository,
 *   and the SHA-256 values of onnx/model.onnx and tokenizer.json at that commit (the Hugging Face API lists them as lfs.oid).
 * The vectors that the database stores use the model name MEMORY_EMBEDDING_MODEL in both cases (the same weights).
 */
export interface MemoryEmbeddingSource {
  /** The Hugging Face repository that holds the ONNX files. */
  readonly repository: string;
  /** A commit hash. Every file is downloaded at this revision, never at a branch name. */
  readonly revision: string;
  /** The ONNX Runtime data type. It selects the file name: q8 gives onnx/model_quantized.onnx, fp32 gives onnx/model.onnx. */
  readonly dtype: 'q8' | 'fp32';
  /**
   * The expected SHA-256 (lower-case hex) of the files that are checked after the download and before the marker file.
   * It must list the model file and tokenizer.json. The Hugging Face API shows the value of a large file as lfs.oid.
   */
  readonly sha256: Readonly<Record<string, string>>;
}

export const MEMORY_EMBEDDING_SOURCE: MemoryEmbeddingSource = {
  repository: 'Xenova/multilingual-e5-small',
  revision: '761b726dd34fb83930e26aab4e9ac3899aa1fa78',
  dtype: 'q8',
  sha256: {
    'onnx/model_quantized.onnx': 'f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193',
    'tokenizer.json': '0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39',
    // The two small files too: they prove that config and tokenizer settings come from the pinned revision.
    'config.json': 'cb99455288675345e1a4f411438d5d0adbba5fbd3a67ea4fb03c015433b996c1',
    'tokenizer_config.json': 'a1d6bc8734a6f635dc158508bef000f8e2e5a759c7d92f984b2c86e5ff53425b',
  },
};
