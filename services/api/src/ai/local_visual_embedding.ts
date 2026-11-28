/**
 * Self-hosted visual embeddings (CLIP-family) for the shadow evaluation in
 * docs/ai-models.md. Photos never leave our infrastructure and there is no
 * per-call fee; the price is RAM in the API process and a model download on
 * first use.
 *
 * The model runtime is loaded lazily and only through `loadRuntime`, so tests
 * inject a fake and CI never downloads weights.
 */

export class LocalVisualEmbeddingError extends Error {
  constructor(readonly code: string, readonly retryable: boolean, options?: { cause?: unknown }) {
    super(code, options);
    this.name = 'LocalVisualEmbeddingError';
  }
}

// sharp (used by the runtime to decode) handles WebP too, unlike Vertex.
// HEIC/HEIF stay SKIPPED: sharp's prebuilt binaries don't decode them.
const SUPPORTED_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

export function supportedLocalVisualEmbeddingTypes(): string[] {
  return [...SUPPORTED_TYPES];
}

export function isSupportedLocalVisualEmbeddingType(mimeType: string): boolean {
  return SUPPORTED_TYPES.has(mimeType);
}

export function isLocalVisualEmbeddingEnabled(): boolean {
  return process.env.AI_LOCAL_IMAGE_EMBEDDINGS_ENABLED?.trim().toLowerCase() === 'true';
}

/**
 * CLIP ViT-B/32 is the default because it is the model the proposal names.
 * Its weights licence is not stated on the upstream repo; SigLIP
 * (`Xenova/siglip-base-patch16-224`, Apache-2.0) is supported as the
 * licence-safe alternative. Confirm before production either way.
 */
export function localVisualEmbeddingModel(): string {
  return process.env.AI_LOCAL_IMAGE_EMBEDDING_MODEL?.trim() || 'Xenova/clip-vit-base-patch32';
}

/** Hub revision. Pin a commit hash in production so vectors stay comparable. */
export function localVisualEmbeddingRevision(): string {
  return process.env.AI_LOCAL_IMAGE_EMBEDDING_REVISION?.trim() || 'main';
}

export type ImageEmbedder = (image: Buffer) => Promise<ArrayLike<number>>;

/**
 * Builds the embedder for one model. Isolated so the heavy import (ONNX
 * Runtime native binaries) happens only when the flag is on and a job exists.
 */
async function loadRuntime(model: string): Promise<ImageEmbedder> {
  const transformers = await import('@huggingface/transformers');
  const cacheDir = process.env.AI_LOCAL_MODEL_CACHE_DIR?.trim();
  if (cacheDir) transformers.env.cacheDir = cacheDir;
  const options = { revision: localVisualEmbeddingRevision() };
  const processor = await transformers.AutoProcessor.from_pretrained(model, options);
  // SigLIP's vision tower exposes the pooled embedding as pooler_output; CLIP
  // needs the projection head to land in the shared image-text space.
  const isSiglip = /siglip/i.test(model);
  const vision = isSiglip
    ? await transformers.SiglipVisionModel.from_pretrained(model, options)
    : await transformers.CLIPVisionModelWithProjection.from_pretrained(model, options);
  return async (image) => {
    const raw = await transformers.RawImage.fromBlob(new Blob([new Uint8Array(image)]));
    const inputs = await processor(raw);
    const output = await vision(inputs);
    const tensor = isSiglip ? output.pooler_output : output.image_embeds;
    if (!tensor?.data) throw new LocalVisualEmbeddingError('LOCAL_MODEL_INVALID_OUTPUT', false);
    return tensor.data as ArrayLike<number>;
  };
}

// One loaded model per process. A failed load is forgotten so the next job
// retries it (e.g. after a transient download failure) instead of failing
// forever.
let runtime: { model: string; embedder: Promise<ImageEmbedder> } | undefined;
let loader: (model: string) => Promise<ImageEmbedder> = loadRuntime;

function embedderFor(model: string): Promise<ImageEmbedder> {
  if (runtime?.model !== model) {
    const embedder = loader(model).catch((error) => {
      if (runtime?.embedder === embedder) runtime = undefined;
      // The cause (blocked download, missing file, out of memory) is the only
      // clue an operator gets, so it is kept rather than flattened to a code.
      throw error instanceof LocalVisualEmbeddingError
        ? error : new LocalVisualEmbeddingError('LOCAL_MODEL_LOAD_FAILED', true, { cause: error });
    });
    runtime = { model, embedder };
  }
  return runtime.embedder;
}

/** Test seam: replaces the model runtime and drops any cached one. */
export function setLocalVisualEmbeddingLoaderForTests(
  next: ((model: string) => Promise<ImageEmbedder>) | undefined,
): void {
  loader = next ?? loadRuntime;
  runtime = undefined;
}

/**
 * Cosine similarity downstream assumes comparable magnitudes, and pgvector's
 * `<=>` does not care, but unit-normalising here keeps stored vectors stable
 * across model output conventions (CLIP does not normalise image_embeds).
 */
export function normalizeEmbedding(values: ArrayLike<number>): number[] {
  const vector = Array.from(values, Number);
  if (vector.length === 0 || !vector.every(Number.isFinite)) {
    throw new LocalVisualEmbeddingError('LOCAL_MODEL_INVALID_OUTPUT', false);
  }
  const norm = Math.hypot(...vector);
  if (norm === 0) throw new LocalVisualEmbeddingError('LOCAL_MODEL_INVALID_OUTPUT', false);
  return vector.map((value) => value / norm);
}

export async function generateLocalVisualEmbedding(input: {
  image: Buffer;
  mimeType: string;
  model: string;
}): Promise<{ vector: number[]; modelVersion: string }> {
  if (!isSupportedLocalVisualEmbeddingType(input.mimeType)) {
    throw new LocalVisualEmbeddingError('UNSUPPORTED_IMAGE_TYPE', false);
  }
  if (input.image.length === 0) throw new LocalVisualEmbeddingError('EMPTY_IMAGE', false);
  const embed = await embedderFor(input.model);
  let values: ArrayLike<number>;
  try {
    values = await embed(input.image);
  } catch (error) {
    if (error instanceof LocalVisualEmbeddingError) throw error;
    // Almost always an image the decoder rejects (corrupt or truncated upload);
    // retrying the same bytes would fail the same way.
    throw new LocalVisualEmbeddingError('LOCAL_IMAGE_DECODE_FAILED', false);
  }
  return {
    vector: normalizeEmbedding(values),
    modelVersion: `${input.model}@${localVisualEmbeddingRevision()}`,
  };
}
