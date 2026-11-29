# Pipeline scale test

`scale-test.ts` submits photo reports through the real API on a **local** stack and measures, from the database rows' own timestamps, how long each stage takes to catch up: shadow visual embedding → text embedding → duplicate search → clustering. It never runs in CI and refuses any non-local target.

## Run it

1. `npx supabase start` from the repo root, then fetch the evaluation photos once (`scripts/visual-eval/fetch-images.ts`).
2. Start the API with the OpenAI embeddings stub preloaded and the pipeline on:

   ```bash
   OPENAI_API_KEY=stub AI_EMBEDDINGS_ENABLED=true AI_LOCAL_IMAGE_EMBEDDINGS_ENABLED=true \
   AI_DUPLICATE_DETECTION_ENABLED=true AI_CLUSTERING_ENABLED=true AI_PRIORITY_ENABLED=true \
   STUB_OPENAI_LATENCY_MS=300 \
     node --import ./scripts/load/openai-embeddings-stub.mjs --import tsx src/index.ts
   ```

3. In another shell, pass the Node process's PID (not a shell wrapper's) to sample its memory:

   ```bash
   npx tsx scripts/load/scale-test.ts --reports 300 --label after --api-pid <pid>
   ```

4. Remove the run with `npx tsx scripts/visual-eval/cleanup-seed.ts --yes`.

Results go to `.visual-eval/scale-<label>.json`.

## What it does and does not measure

- **Real:** the API's upload path and Supabase storage, the shadow visual model (DINOv2-small, CPU), Postgres/PostGIS/pgvector queries, every worker's queue handling, and clustering.
- **Simulated:** the OpenAI text-embedding call, answered by `openai-embeddings-stub.mjs` after `STUB_OPENAI_LATENCY_MS` with a hashed bag-of-words vector. Duplicate scores and cluster decisions from a stubbed run measure load, not quality.
- **Off:** classification and severity (hosted chat models) and Vertex.
- **One client IP:** the API allows 300 requests a minute per IP, so submissions are paced (`--rate`, default 4/s, about 14,000 reports an hour). The test measures whether the pipeline keeps up with that arrival rate, not how many requests the HTTP server can take.
- Every report gets a unique photo (a deterministic crop, tilt and exposure variant). About 15% are a second report of an earlier problem, 30 m away, so duplicates and clusters occur.

## Results so far

Recorded in [docs/product-and-technical-defense.md](../../../../docs/product-and-technical-defense.md), section 12.1. With seed 1, 300 reports at 4/s: the pipeline caught up 101 s after the first submission with queue draining, against 997 s with one job per poll, with identical clustering outcomes.
