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
 * DINOv2-small (Apache-2.0 upstream) is the default: it is trained to match
 * the same object across photos, and on the first pothole evaluation it told
 * different potholes on one road apart where CLIP could not, at ~40% less
 * memory (docs/ai_strategy.md). Also supported: CLIP
 * (`Xenova/clip-vit-base-patch32`, MIT mirror) and SigLIP
 * (`Xenova/siglip-base-patch16-224`).
 */
export const DEFAULT_LOCAL_VISUAL_MODEL = 'Xenova/dinov2-small';
// The commit the evaluation ran on. Pinned so an upstream re-export cannot
// silently move the vector space under stored vectors.
const DEFAULT_LOCAL_VISUAL_REVISION = 'c2bb04a51fab207c420665f1946016107bffc701';

export function localVisualEmbeddingModel(): string {
  return process.env.AI_LOCAL_IMAGE_EMBEDDING_MODEL?.trim() || DEFAULT_LOCAL_VISUAL_MODEL;
}

/**
 * Hub revision for a model. A commit hash belongs to one repository, so
 * AI_LOCAL_IMAGE_EMBEDDING_REVISION applies only to the configured model and
 * the built-in pin only to the default one; any other model (e.g. a job
 * queued before the model was changed) gets `main`.
 */
export function localVisualEmbeddingRevision(model = localVisualEmbeddingModel()): string {
  const configured = process.env.AI_LOCAL_IMAGE_EMBEDDING_REVISION?.trim();
  if (configured && model === localVisualEmbeddingModel()) return configured;
  return model === DEFAULT_LOCAL_VISUAL_MODEL ? DEFAULT_LOCAL_VISUAL_REVISION : 'main';
}

export type ImageEmbedder = (image: Buffer) => Promise<ArrayLike<number>>;

export type ModelFamily = 'clip' | 'siglip' | 'dinov2';

export function modelFamily(model: string): ModelFamily {
  if (/dinov2/i.test(model)) return 'dinov2';
  if (/siglip/i.test(model)) return 'siglip';
  return 'clip';
}

interface TensorLike { data?: ArrayLike<number>; dims?: number[] }

/**
 * Picks the image vector out of a model's outputs. Each family names it
 * differently; DINOv2 exports do not always include pooler_output, and its
 * pooler is the (already layer-normed) CLS token, i.e. row 0 of
 * last_hidden_state, so that is the fallback.
 */
export function pickEmbedding(
  family: ModelFamily,
  output: Record<string, TensorLike | undefined>,
): ArrayLike<number> {
  const invalid = () => new LocalVisualEmbeddingError('LOCAL_MODEL_INVALID_OUTPUT', false);
  if (family === 'clip') {
    if (!output.image_embeds?.data) throw invalid();
    return output.image_embeds.data;
  }
  if (output.pooler_output?.data) return output.pooler_output.data;
  const hidden = output.last_hidden_state;
  if (family === 'dinov2' && hidden?.data && hidden.dims?.length === 3) {
    const width = hidden.dims[2];
    return Array.prototype.slice.call(hidden.data, 0, width) as number[];
  }
  throw invalid();
}

/**
 * Builds the embedder for one model. Isolated so the heavy import (ONNX
 * Runtime native binaries) happens only when the flag is on and a job exists.
 */
async function loadRuntime(model: string): Promise<ImageEmbedder> {
  const transformers = await import('@huggingface/transformers');
  const cacheDir = process.env.AI_LOCAL_MODEL_CACHE_DIR?.trim();
  if (cacheDir) transformers.env.cacheDir = cacheDir;
  const options = { revision: localVisualEmbeddingRevision(model) };
  const processor = await transformers.AutoProcessor.from_pretrained(model, options);
  // CLIP needs its projection head to land in the shared image-text space;
  // SigLIP's vision tower and DINOv2 return the pooled vector directly.
  const family = modelFamily(model);
  const vision = family === 'dinov2'
    ? await transformers.Dinov2Model.from_pretrained(model, options)
    : family === 'siglip'
      ? await transformers.SiglipVisionModel.from_pretrained(model, options)
      : await transformers.CLIPVisionModelWithProjection.from_pretrained(model, options);
  return async (image) => {
    const raw = await transformers.RawImage.fromBlob(new Blob([new Uint8Array(image)]));
    const inputs = await processor(raw);
    return pickEmbedding(family, await vision(inputs));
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
    modelVersion: `${input.model}@${localVisualEmbeddingRevision(input.model)}`,
  };
}
