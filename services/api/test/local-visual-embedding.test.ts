import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import {
  modelFamily,
  pickEmbedding,
  generateLocalVisualEmbedding,
  isLocalVisualEmbeddingEnabled,
  localVisualEmbeddingModel,
  localVisualEmbeddingRevision,
  LocalVisualEmbeddingError,
  normalizeEmbedding,
  setLocalVisualEmbeddingLoaderForTests,
} from '../src/ai/local_visual_embedding';

for (const name of ['AI_LOCAL_IMAGE_EMBEDDING_MODEL', 'AI_LOCAL_IMAGE_EMBEDDING_REVISION']) {
  delete process.env[name];
}
const savedEnv = { ...process.env };
afterEach(() => {
  setLocalVisualEmbeddingLoaderForTests(undefined);
  process.env = { ...savedEnv };
});

const isCode = (code: string, retryable?: boolean) => (error: unknown) =>
  error instanceof LocalVisualEmbeddingError && error.code === code &&
  (retryable === undefined || error.retryable === retryable);

test('local embeddings need an explicit flag and default to pinned DINOv2-small', () => {
  delete process.env.AI_LOCAL_IMAGE_EMBEDDINGS_ENABLED;
  assert.equal(isLocalVisualEmbeddingEnabled(), false);
  process.env.AI_LOCAL_IMAGE_EMBEDDINGS_ENABLED = ' TRUE ';
  assert.equal(isLocalVisualEmbeddingEnabled(), true);
  delete process.env.AI_LOCAL_IMAGE_EMBEDDING_MODEL;
  assert.equal(localVisualEmbeddingModel(), 'Xenova/dinov2-small');
  assert.equal(localVisualEmbeddingRevision(), 'c2bb04a51fab207c420665f1946016107bffc701');
  // A commit hash belongs to one repository: another model is not given it.
  process.env.AI_LOCAL_IMAGE_EMBEDDING_MODEL = 'Xenova/clip-vit-base-patch32';
  assert.equal(localVisualEmbeddingRevision(), 'main');
  process.env.AI_LOCAL_IMAGE_EMBEDDING_REVISION = 'abc123';
  assert.equal(localVisualEmbeddingRevision(), 'abc123');
  // A job queued under another model never borrows the configured pin.
  assert.equal(localVisualEmbeddingRevision('Xenova/dinov2-small'), 'c2bb04a51fab207c420665f1946016107bffc701');
  assert.equal(localVisualEmbeddingRevision('Xenova/siglip-base-patch16-224'), 'main');
});

test('unsupported and empty images fail before the model is loaded', async () => {
  let loads = 0;
  setLocalVisualEmbeddingLoaderForTests(async () => { loads += 1; return async () => [1]; });
  await assert.rejects(
    generateLocalVisualEmbedding({ image: Buffer.from('x'), mimeType: 'image/heic', model: 'm' }),
    isCode('UNSUPPORTED_IMAGE_TYPE', false),
  );
  await assert.rejects(
    generateLocalVisualEmbedding({ image: Buffer.alloc(0), mimeType: 'image/jpeg', model: 'm' }),
    isCode('EMPTY_IMAGE', false),
  );
  assert.equal(loads, 0);
});

test('vectors are unit-normalised, versioned with the revision, and the model loads once', async () => {
  process.env.AI_LOCAL_IMAGE_EMBEDDING_MODEL = 'Xenova/clip-vit-base-patch32';
  process.env.AI_LOCAL_IMAGE_EMBEDDING_REVISION = 'abc123';
  let loads = 0;
  setLocalVisualEmbeddingLoaderForTests(async (model) => {
    loads += 1;
    assert.equal(model, 'Xenova/clip-vit-base-patch32');
    return async () => new Float32Array([3, 4]);
  });
  const input = { image: Buffer.from('jpg'), mimeType: 'image/webp', model: 'Xenova/clip-vit-base-patch32' };
  const first = await generateLocalVisualEmbedding(input);
  await generateLocalVisualEmbedding(input);
  assert.deepEqual(first.vector, [0.6, 0.8]);
  assert.equal(first.modelVersion, 'Xenova/clip-vit-base-patch32@abc123');
  assert.equal(loads, 1);
});

test('a failed model load is retryable and is attempted again on the next job', async () => {
  let loads = 0;
  setLocalVisualEmbeddingLoaderForTests(async () => {
    loads += 1;
    if (loads === 1) throw new Error('download interrupted');
    return async () => [1, 0];
  });
  const input = { image: Buffer.from('png'), mimeType: 'image/png', model: 'm' };
  await assert.rejects(generateLocalVisualEmbedding(input), (error: unknown) =>
    isCode('LOCAL_MODEL_LOAD_FAILED', true)(error) &&
    (error as Error).cause instanceof Error &&
    ((error as Error).cause as Error).message === 'download interrupted');
  assert.deepEqual((await generateLocalVisualEmbedding(input)).vector, [1, 0]);
  assert.equal(loads, 2);
});

test('an image the runtime cannot decode fails permanently', async () => {
  setLocalVisualEmbeddingLoaderForTests(async () => async () => { throw new Error('bad header'); });
  await assert.rejects(
    generateLocalVisualEmbedding({ image: Buffer.from('junk'), mimeType: 'image/jpeg', model: 'm' }),
    isCode('LOCAL_IMAGE_DECODE_FAILED', false),
  );
});

test('normalisation rejects empty, non-finite and zero vectors', () => {
  for (const bad of [[], [Number.NaN, 1], [0, 0]]) {
    assert.throws(() => normalizeEmbedding(bad), isCode('LOCAL_MODEL_INVALID_OUTPUT'));
  }
});

test('model family is chosen from the model id', () => {
  assert.equal(modelFamily('Xenova/clip-vit-base-patch32'), 'clip');
  assert.equal(modelFamily('Xenova/siglip-base-patch16-224'), 'siglip');
  assert.equal(modelFamily('onnx-community/DINOv2-small'), 'dinov2');
});

test('each family reads its own output, and DINOv2 falls back to the CLS token', () => {
  const tensor = (data: number[], dims?: number[]) => ({ data: Float32Array.from(data), dims });
  assert.deepEqual([...pickEmbedding('clip', { image_embeds: tensor([1, 2]) })], [1, 2]);
  assert.deepEqual([...pickEmbedding('siglip', { pooler_output: tensor([3, 4]) })], [3, 4]);
  assert.deepEqual([...pickEmbedding('dinov2', { pooler_output: tensor([5, 6]) })], [5, 6]);
  // [batch=1, tokens=3, width=2]: CLS is the first row.
  assert.deepEqual(
    [...pickEmbedding('dinov2', { last_hidden_state: tensor([7, 8, 0, 0, 9, 9], [1, 3, 2]) })],
    [7, 8],
  );
  // CLIP must not silently use an unprojected vector.
  assert.throws(() => pickEmbedding('clip', { pooler_output: tensor([1]) }),
    (error: unknown) => error instanceof LocalVisualEmbeddingError);
  assert.throws(() => pickEmbedding('siglip', { last_hidden_state: tensor([1, 2], [1, 1, 2]) }),
    (error: unknown) => error instanceof LocalVisualEmbeddingError);
});
