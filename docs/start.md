# Local testing guide

How to run the whole system on your machine with seeded photo reports, so you can watch the AI pipeline and use the government dashboard on realistic data. For a first install without seeding, the [README](../README.md#run-locally) is enough.

Everything here is local. The seed lives only in your local Supabase, and `cleanup-seed.ts` removes it.

## 1. Prerequisites

- Node.js 22, Docker (running), and `openssl` (on Windows it ships with Git for Windows; use Git Bash for the bash commands below).
- The `unzip` command, used once to extract the pothole photo set.
- Several GB of free disk for the Supabase Docker images, plus about 100 MB for the image model.

## 2. Start local Supabase

From the repository root:

```bash
npm install
```

```bash
npx supabase start
```

`supabase/config.toml` enables `[api.tls]`, so the local API is `https://127.0.0.1:54321` with a self-signed certificate. Save it once so Node can trust it:

```bash
openssl s_client -connect 127.0.0.1:54321 -showcerts </dev/null 2>/dev/null | awk '/BEGIN CERT/,/END CERT/' > supabase/.temp/local-ca.pem
```

`supabase/.temp` is gitignored. Save it again if photo uploads start failing after a Supabase CLI upgrade.

## 3. Configure the API

```bash
cd services/api
npm ci
cp .env.example .env
```

Copy `API_URL` and `SERVICE_ROLE_KEY` from `npx supabase status -o env` into `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`, set `JWT_SECRET` to a long random string, then set the AI flags for what you want to test.

| Flag | Cost | What it does in a seeded test |
|---|---|---|
| `AI_LOCAL_IMAGE_EMBEDDINGS_ENABLED=true` | Free; ~430 MB RAM, 88 MB download on first use | DINOv2-small photo vectors (shadow mode) |
| `AI_DUPLICATE_DETECTION_ENABLED=true` | Free | Finds duplicate candidates. **Needs text embeddings** |
| `AI_CLUSTERING_ENABLED=true` | Free | Groups reports into issue clusters |
| `AI_PRIORITY_ENABLED=true` | Free | Priority scores on clusters |
| `AI_EMBEDDINGS_ENABLED=true` + `OPENAI_API_KEY` | Billed, very small | Text embeddings, which duplicate search waits for |
| `AI_CLASSIFICATION_ENABLED`, `AI_SEVERITY_ENABLED` | Billed per photo (vision model) | Category and severity suggestions |
| `AI_IMAGE_EMBEDDINGS_ENABLED` + Vertex settings | Billed per photo | Vertex image vectors, which today's duplicate score uses |

**Duplicates and clusters need text embeddings.** Without `AI_EMBEDDINGS_ENABLED` and an OpenAI key, reports get photo vectors but never reach duplicate search or clustering. To try the pipeline without a key, preload the load-test stub (step 4). Its vectors are fake, so the resulting clusters say nothing about quality.

Turning a flag on also queues the whole back catalogue for that stage at the next start (`src/ai/backfill.ts`).

## 4. Run the API

From `services/api`:

```bash
NODE_EXTRA_CA_CERTS=../../supabase/.temp/local-ca.pem npm run dev
```

Without an OpenAI key, use the stub instead. It answers only the text-embedding call, after 300 ms:

```bash
OPENAI_API_KEY=stub AI_EMBEDDINGS_ENABLED=true NODE_EXTRA_CA_CERTS=../../supabase/.temp/local-ca.pem node --import ./scripts/load/openai-embeddings-stub.mjs --import tsx src/index.ts
```

The startup log lists every worker as `enabled: true/false`. Check the ones you expect are on.

## 5. Get the photos

```bash
npx tsx scripts/visual-eval/fetch-images.ts --per-category 12
```

This downloads openly licensed photos into `services/api/.visual-eval/` (gitignored), with the author and licence of each in `manifest.json`: potholes from a CC BY 4.0 Roboflow set, and the other four categories from Wikimedia Commons. Commons throttles busy IPs (HTTP 429); the script then keeps what it has, so rerun it a few minutes later to fill the gaps.

## 6. Seed

With the API running:

```bash
npx tsx scripts/visual-eval/seed-reports.ts
```

It signs in as a seed citizen (`visual-eval-seed@civicai.test`, password `visual-eval-seed-only`) and submits every photo through the real API, spread over five cities: Lagos, Abuja (FCT), Port Harcourt (Rivers), Ibadan (Oyo) and Kano. Per category:

- every other photo is a new problem on its own spot;
- each of those also gets a "second citizen" report 30 m away, made from a re-shot copy of the photo, which **should** be grouped with it;
- the photos in between are a different problem of the same category 120 m away, which **should not** be grouped.

When the image worker has run, it prints the pgvector similarity for both kinds of pair. Reruns are safe: every photo has a fixed submission id, which the API deduplicates.

## 7. Look at it

- **Government dashboard:** run it as in the README (step 3), create the first admin with the invite steps there, and open Reports, Clusters and the Map. A FEDERAL account sees all five cities. A STATE account for Lagos sees only the Lagos reports, which is a quick check of state scoping.
- **Citizen app:** sign in as the seed citizen to see the reports from the citizen side.
- **Pipeline progress, in SQL** (`psql postgresql://postgres:postgres@127.0.0.1:54322/postgres`):

```sql
SELECT
  (SELECT COUNT(*) FROM reports) AS reports,
  (SELECT COUNT(*) FROM report_local_visual_embeddings WHERE status = 'COMPLETED') AS photo_vectors,
  (SELECT COUNT(*) FROM report_embeddings WHERE status = 'COMPLETED') AS text_vectors,
  (SELECT COUNT(*) FROM report_duplicate_searches) AS duplicate_searches,
  (SELECT COUNT(*) FROM report_cluster_decisions) AS cluster_decisions;
```

Each stage should catch up within seconds of the one before it.

## 8. Measure (optional)

- Compare image models on the fetched photos: `npx tsx scripts/visual-eval/evaluate.ts` (pick one with `AI_LOCAL_IMAGE_EMBEDDING_MODEL`). See [the scripts README](../services/api/scripts/visual-eval/README.md).
- Throughput under load: [scripts/load/README.md](../services/api/scripts/load/README.md). Results so far are in [product-and-technical-defense.md, section 12.1](product-and-technical-defense.md#121-measured-pipeline-capacity-local-scale-test-2026-11-28).

## 9. Clean up

```bash
npx tsx scripts/visual-eval/cleanup-seed.ts
```

```bash
npx tsx scripts/visual-eval/cleanup-seed.ts --yes
```

The first command is a dry run that prints what would go; `--yes` deletes the seed account's reports, photos, clusters made only of seed reports, and their locations. Clusters an operator acted on keep their append-only audit history and are listed instead of deleted. To start completely fresh, run `npx supabase db reset` from the repository root, which reapplies every migration to an empty database.

`npx supabase stop` stops the containers and keeps the data.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Photo uploads fail, or the API logs a certificate error | Node does not trust the local Supabase certificate. Save it again (step 2) and start the API with `NODE_EXTRA_CA_CERTS`. |
| `SUPABASE_URL` with `http://` gets HTTP 400 | Local TLS is on; use the `https://` `API_URL` from `npx supabase status -o env`. |
| `LOCAL_MODEL_LOAD_FAILED` in the API log | The model download from huggingface.co failed. The log line includes the cause. Behind a proxy, also set `NODE_USE_ENV_PROXY=1` (Node 22.21+), because Node's `fetch` ignores `HTTPS_PROXY`. |
| Photos get vectors but no clusters appear | Text embeddings are off, and duplicate search waits for them. See step 3. |
| `fetch-images` stops with HTTP 429 | Wikimedia is throttling your IP. Wait a few minutes and rerun. |
| `Cannot connect to the Docker daemon` | Start Docker, then `npx supabase start` again. Data is kept in Docker volumes. |
| Seed says no shadow jobs were created | `AI_LOCAL_IMAGE_EMBEDDINGS_ENABLED` is not `true` in the API's environment. |
