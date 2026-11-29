import type { FastifyBaseLogger } from 'fastify';
import { pool, query } from '../db';
import { downloadImage } from '../lib/storage';
import {
  generateLocalVisualEmbedding,
  isLocalVisualEmbeddingEnabled,
  LocalVisualEmbeddingError,
  localVisualEmbeddingModel,
} from './local_visual_embedding';

// Same queue semantics as visual_embedding_worker.ts (Vertex). Kept as a
// separate file rather than a shared factory because the plan in
// docs/ai-models.md ends with one of the two workers deleted.
const POLL_INTERVAL_MS = 3_000;
const MAX_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [30_000, 120_000];

interface LocalVisualJob {
  id: string;
  storage_key: string;
  media_type: string;
  model_name: string;
  attempt_count: number;
}

export function startLocalVisualEmbeddingWorker(logger: FastifyBaseLogger): () => void {
  if (!isLocalVisualEmbeddingEnabled()) return () => {};
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  // Drain a backlog without waiting a full poll interval between jobs; an
  // empty queue or a failed poll waits the full interval.
  const run = async () => {
    let worked = false;
    try {
      worked = await processOneLocalVisualEmbeddingJob(logger);
    } catch (error) {
      logger.error({ err: error }, 'Local visual embedding queue poll failed');
    } finally {
      if (!stopped) timer = setTimeout(run, worked ? 0 : POLL_INTERVAL_MS);
    }
  };
  void run();
  return () => { stopped = true; if (timer) clearTimeout(timer); };
}

async function claimJob(): Promise<LocalVisualJob | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `UPDATE report_local_visual_embeddings SET status = 'FAILED',
         error_code = 'WORKER_CRASHED', completed_at = NOW()
       WHERE status = 'PROCESSING' AND updated_at < NOW() - INTERVAL '10 minutes'
         AND attempt_count >= $1`,
      [MAX_ATTEMPTS],
    );
    const candidate = await client.query<LocalVisualJob>(
      `SELECT e.id, m.storage_key, m.media_type, e.model_name, e.attempt_count
       FROM report_local_visual_embeddings e
       JOIN report_media m ON m.id = e.media_id
       WHERE ((e.status = 'PENDING' AND e.next_attempt_at <= NOW())
          OR (e.status = 'PROCESSING' AND e.updated_at < NOW() - INTERVAL '10 minutes'))
         AND e.attempt_count < $1
         -- Only the configured model: jobs queued under a previous model stay
         -- put (and resume if it is switched back) instead of making the
         -- worker reload a different model for every other job.
         AND e.model_name = $2::text
       ORDER BY e.created_at, e.id LIMIT 1
       FOR UPDATE OF e SKIP LOCKED`,
      [MAX_ATTEMPTS, localVisualEmbeddingModel()],
    );
    if (!candidate.rows[0]) {
      await client.query('COMMIT');
      return null;
    }
    const job = candidate.rows[0];
    const updated = await client.query(
      `UPDATE report_local_visual_embeddings SET status = 'PROCESSING',
         attempt_count = attempt_count + 1, started_at = COALESCE(started_at, NOW())
       WHERE id = $1 RETURNING attempt_count`,
      [job.id],
    );
    await client.query('COMMIT');
    return { ...job, attempt_count: updated.rows[0].attempt_count };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function processOneLocalVisualEmbeddingJob(logger: FastifyBaseLogger): Promise<boolean> {
  const job = await claimJob();
  if (!job) return false;
  try {
    const image = await downloadImage(job.storage_key);
    const result = await generateLocalVisualEmbedding({
      image,
      mimeType: job.media_type,
      model: job.model_name,
    });
    await query(
      `UPDATE report_local_visual_embeddings SET status = 'COMPLETED', model_version = $2,
         dimensions = $3, embedding = $4::extensions.vector, error_code = NULL,
         completed_at = NOW() WHERE id = $1`,
      [job.id, result.modelVersion, result.vector.length, JSON.stringify(result.vector)],
    );
  } catch (error) {
    const failure = error instanceof LocalVisualEmbeddingError
      ? error : new LocalVisualEmbeddingError('LOCAL_VISUAL_EMBEDDING_PROCESSING_FAILED', true);
    const retry = failure.retryable && job.attempt_count < MAX_ATTEMPTS;
    const delay = RETRY_DELAYS_MS[job.attempt_count - 1] ?? 0;
    await query(
      `UPDATE report_local_visual_embeddings SET status = $2, error_code = $3,
         next_attempt_at = NOW() + ($4 * INTERVAL '1 millisecond'),
         completed_at = CASE WHEN $2::varchar = 'FAILED' THEN NOW() ELSE NULL END
       WHERE id = $1`,
      [job.id, retry ? 'PENDING' : 'FAILED', failure.code, delay],
    );
    logger.error(
      {
        localVisualEmbeddingId: job.id,
        errorCode: failure.code,
        retryScheduled: retry,
        // Model-load errors name paths and hosts, never citizen data; decode
        // errors are not logged in detail because they describe the upload.
        cause: failure.code === 'LOCAL_MODEL_LOAD_FAILED' && failure.cause instanceof Error
          ? failure.cause.message : undefined,
      },
      'Local visual embedding job failed',
    );
  }
  return true;
}
