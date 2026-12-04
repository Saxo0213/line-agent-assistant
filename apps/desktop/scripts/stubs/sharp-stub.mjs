// Stand-in for the "sharp" image package in the memory embedder worker bundle.
// @huggingface/transformers imports sharp at load time for image models. The embedder runs a text model only, so it never calls sharp.
// The stub keeps the native sharp package (about 20 MB) out of the packaged app.
export default function sharp() {
  throw new Error('sharp is not available in the memory embedder worker');
}
