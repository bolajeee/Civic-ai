import assert from 'node:assert/strict';
import { after, afterEach, mock, test } from 'node:test';
import type { FastifyBaseLogger } from 'fastify';

process.env.SUPABASE_URL = 'http://127.0.0.1:54321';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-only-key';
const { pool } = await import('../src/db');
const { supabase } = await import('../src/lib/storage');
const { enqueueMissingLocalVisualEmbeddings } = await import('../src/ai/backfill');
const { processOneLocalVisualEmbeddingJob } = await import('../src/ai/local_visual_embedding_worker');
const { setLocalVisualEmbeddingLoaderForTests } = await import('../src/ai/local_visual_embedding');
const { startDuplicateWorker } = await import('../src/ai/duplicate_worker');

// A developer's .env (loaded by src/db) must not change what these tests see.
for (const name of ['AI_LOCAL_IMAGE_EMBEDDING_MODEL', 'AI_LOCAL_IMAGE_EMBEDDING_REVISION',
  'AI_LOCAL_IMAGE_EMBEDDINGS_ENABLED', 'AI_IMAGE_EMBEDDINGS_ENABLED', 'AI_DUPLICATE_DETECTION_ENABLED']) {
  delete process.env[name];
}
const savedEnv = { ...process.env };
const logger = { error() {} } as unknown as FastifyBaseLogger;
afterEach(() => {
  mock.restoreAll();
  setLocalVisualEmbeddingLoaderForTests(undefined);
  process.env = { ...savedEnv };
});
after(async () => { await pool.end(); });

type Call = { sql: string; params?: unknown[] };

function mockClaim(calls: Call[], mediaType = 'image/jpeg') {
  const client = {
    async query(sql: string, params?: unknown[]) {
      calls.push({ sql, params });
      if (sql.includes('FOR UPDATE OF e SKIP LOCKED')) return { rows: [{
        id: 'local', storage_key: 'report/photo.jpg', media_type: mediaType,
        model_name: 'Xenova/clip-vit-base-patch32', attempt_count: 0,
      }] };
      if (sql.includes('RETURNING attempt_count')) return { rows: [{ attempt_count: 1 }] };
      return { rows: [], rowCount: 1 };
    },
    release() {},
  };
  mock.method(pool, 'connect', async () => client);
  mock.method(pool, 'query', async (sql: string, params?: unknown[]) => {
    calls.push({ sql, params });
    return { rows: [], rowCount: 1 };
  });
  mock.method(supabase.storage, 'from', () => ({
    download: async () => ({ data: new Blob(['photo']), error: null }),
  }));
}

test('local worker embeds one photo and stores its size and model version', async () => {
  const calls: Call[] = [];
  mockClaim(calls);
  const fetch = mock.method(globalThis, 'fetch', async () => new Response('{}'));
  setLocalVisualEmbeddingLoaderForTests(async () => async () => new Float32Array(512).fill(2));

  assert.equal(await processOneLocalVisualEmbeddingJob(logger), true);

  const claim = calls.find((call) => call.sql.includes('FOR UPDATE OF e SKIP LOCKED'));
  assert.deepEqual(claim?.params, [3, 'Xenova/dinov2-small']);
  const completed = calls.find((call) => call.sql.includes("SET status = 'COMPLETED'"));
  assert.ok(completed);
  assert.match(completed.sql, /report_local_visual_embeddings/);
  assert.equal(completed.params?.[1], 'Xenova/clip-vit-base-patch32@main');
  assert.equal(completed.params?.[2], 512);
  const vector = JSON.parse(String(completed.params?.[3])) as number[];
  assert.equal(vector.length, 512);
  assert.ok(Math.abs(Math.hypot(...vector) - 1) < 1e-9);
  // No photo leaves the process: the whole point of the local model.
  assert.equal(fetch.mock.callCount(), 0);
});

test('an empty queue reports no work, so the loop waits instead of spinning', async () => {
  mock.method(pool, 'connect', async () => ({
    async query(sql: string) {
      return sql.includes('FOR UPDATE OF e SKIP LOCKED') ? { rows: [] } : { rows: [], rowCount: 0 };
    },
    release() {},
  }));
  const loads = { count: 0 };
  setLocalVisualEmbeddingLoaderForTests(async () => { loads.count += 1; return async () => [1]; });
  assert.equal(await processOneLocalVisualEmbeddingJob(logger), false);
  assert.equal(loads.count, 0);
});

test('a retryable load failure goes back to PENDING with a delay', async () => {
  const calls: Call[] = [];
  mockClaim(calls);
  setLocalVisualEmbeddingLoaderForTests(async () => { throw new Error('offline'); });

  // A failed job still changed state (PENDING with a delay), so it counts as work.
  assert.equal(await processOneLocalVisualEmbeddingJob(logger), true);

  const failed = calls.find((call) => call.sql.includes('error_code = $3'));
  assert.ok(failed);
  assert.deepEqual(failed.params, ['local', 'PENDING', 'LOCAL_MODEL_LOAD_FAILED', 30_000]);
});

test('backfill is keyed by media and model so a model change re-queues every photo', async () => {
  process.env.AI_LOCAL_IMAGE_EMBEDDING_MODEL = 'Xenova/siglip-base-patch16-224';
  const query = mock.method(pool, 'query', async (sql: string, params: unknown[]) => {
    assert.match(sql, /INSERT INTO report_local_visual_embeddings/);
    assert.match(sql, /e\.model_name = \$1::text/);
    assert.match(sql, /ON CONFLICT \(media_id, model_name\) DO NOTHING/);
    assert.deepEqual(params, [
      'Xenova/siglip-base-patch16-224', ['image/jpeg', 'image/png', 'image/webp'],
    ]);
    return { rows: [], rowCount: 7 };
  });
  assert.equal(await enqueueMissingLocalVisualEmbeddings(), 7);
  assert.equal(query.mock.callCount(), 1);
});

async function runDuplicateSearch(shadowSimilarity: number | null): Promise<Call[]> {
  process.env.AI_DUPLICATE_DETECTION_ENABLED = 'true';
  process.env.AI_LOCAL_IMAGE_EMBEDDINGS_ENABLED = 'true';
  const calls: Call[] = [];
  let released = false;
  mock.method(pool, 'query', async (sql: string, params?: unknown[]) => {
    calls.push({ sql, params });
    return { rows: sql.includes('LIMIT 1') ? [{ id: 'new-report' }] : [], rowCount: 1 };
  });
  mock.method(pool, 'connect', async () => ({
    async query(sql: string, params?: unknown[]) {
      calls.push({ sql, params });
      if (sql.includes('has_location')) return { rows: [{ has_location: true }] };
      if (sql.includes('RETURNING report_id')) return { rows: [{ report_id: 'new-report' }], rowCount: 1 };
      if (sql.includes('AS candidate_id')) return { rows: [{
        candidate_id: 'old-report', distance_meters: 10, semantic_similarity: 0.9,
        visual_similarity: null, shadow_visual_similarity: shadowSimilarity, category_match: true,
      }] };
      return { rows: [], rowCount: 1 };
    },
    release() { released = true; },
  }));
  const stop = startDuplicateWorker(logger);
  for (let i = 0; i < 50 && !released; i += 1) await new Promise((r) => setImmediate(r));
  stop();
  assert.ok(released, 'duplicate search did not finish');
  return calls;
}

test('duplicate search records the shadow similarity without changing the score', async () => {
  const calls = await runDuplicateSearch(0.93);

  const next = calls.find((call) => call.sql.includes('report_local_visual_embeddings shadow'));
  assert.deepEqual(next?.params, [false, 'Xenova/dinov2-small']);
  const search = calls.find((call) => call.sql.includes('AS candidate_id'));
  assert.match(String(search?.sql), /report_shadow\.model_name = \$4::text/);
  // Clamping must happen per row: GREATEST(-1, NULL) is -1 in Postgres, so a
  // clamp around MAX would report "no vectors" as -1 and skip the fallback.
  assert.match(String(search?.sql), /MAX\(LEAST\(1, GREATEST\(-1,\s+1 - \(candidate_visual/);
  assert.match(String(search?.sql), /MAX\(LEAST\(1, GREATEST\(-1,\s+1 - \(candidate_shadow/);
  assert.doesNotMatch(String(search?.sql), /GREATEST\(-1,\s+MAX\(/);
  assert.equal(search?.params?.[3], 'Xenova/dinov2-small');

  const insert = calls.find((call) => call.sql.includes('INSERT INTO report_duplicate_candidates'));
  assert.ok(insert);
  // No Vertex vector: 0.4 geo (0.95) + 0.4 semantic (0.9) + 0.2 category, as before.
  assert.equal(insert.params?.[6], '0.9400');
  assert.equal(insert.params?.[4], null);
  assert.equal(insert.params?.[8], 0.93);
  assert.equal(insert.params?.[9], 'Xenova/dinov2-small');
});

test('no shadow vector means no shadow model is recorded either', async () => {
  const calls = await runDuplicateSearch(null);
  const insert = calls.find((call) => call.sql.includes('INSERT INTO report_duplicate_candidates'));
  assert.equal(insert?.params?.[8], null);
  assert.equal(insert?.params?.[9], null);
});
