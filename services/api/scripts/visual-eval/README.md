# Visual-embedding evaluation

Offline tooling for the self-hosted image-model evaluation in [docs/ai-models.md](../../../../docs/ai-models.md) (section 7). Nothing here runs in CI or production.

| Step | Script | Needs |
|---|---|---|
| 1. Fetch photos | `npx tsx scripts/visual-eval/fetch-images.ts --per-category 12` | `huggingface.co` and its CDN (Roboflow exports), `commons.wikimedia.org` and `upload.wikimedia.org`; the `unzip` CLI |
| 2. Measure | `npx tsx scripts/visual-eval/evaluate.ts` (pick the model with `AI_LOCAL_IMAGE_EMBEDDING_MODEL`, e.g. `Xenova/dinov2-small`) | The model download (first run) from `huggingface.co` and its CDN |
| 3. Seed | `npx tsx scripts/visual-eval/seed-reports.ts [--target local\|demo]` | An API running with `AI_LOCAL_IMAGE_EMBEDDINGS_ENABLED=true`, writing to the target database |
| 4. Remove the seed | `npx tsx scripts/visual-eval/cleanup-seed.ts [--target local\|demo] [--yes]` | `DATABASE_URL`, plus `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` to delete photos |

Data goes to `services/api/.visual-eval/`, which is gitignored: `images/`, `manifest.json` (source page, author and licence of every file), `results-<model>.json`, and `seed-pairs.json`.

## Targets

`targets.ts` decides where the seed and cleanup scripts may write, and is unit-tested (`test/seed-targets.test.ts`).

- `local` (default): database, API and storage must be on this machine.
- `demo`: a hosted Supabase project kept only for demos. All of these must hold, or nothing is written:
  - `DEMO_SUPABASE_PROJECT_REF` is set to its project ref, and `--confirm <ref>` repeats it;
  - `DATABASE_URL` belongs to that project (`db.<ref>.supabase.co`, or the pooler user `postgres.<ref>`), and `SUPABASE_URL` is `https://<ref>.supabase.co`;
  - `DEMO_SEED_PASSWORD` (12+ characters) is set for the seed account;
  - the first report is read back from `DATABASE_URL`, so an API writing to any other database is stopped after one report.

Run the demo seed from a machine that can open a Postgres connection to the project. The cloud sessions here only allow HTTPS.

Example, with the API running locally against the demo project:

```bash
DEMO_SUPABASE_PROJECT_REF=<ref> DEMO_SEED_PASSWORD=<password> DATABASE_URL=<demo pooler url> \
  npx tsx scripts/visual-eval/seed-reports.ts --target demo --confirm <ref>
```

## Cleanup

`cleanup-seed.ts` is a dry run until `--yes`. It removes only the target's seed account (`demo-seed@civicai.test` or `visual-eval-seed@civicai.test`) and what hangs off it: reports, media rows and photos, AI jobs, duplicate candidates, clusters made only of seed reports, and their locations.

Clusters an operator acted on keep their review actions and report versions. Those are append-only audit records, and the script never bypasses that. It lists such clusters and leaves them; resetting the demo project is the way to clear them.

## Rules

- Only CC0, public domain, CC BY and CC BY-SA files are downloaded; NC/ND licences are refused (`isShippableLicence`). Attribution is kept in the manifest and copied into each seeded report's description.
- Never real citizen photos, and the images never go into the repo.
- `seed-reports.ts` refuses any API or database URL that is not localhost.

## What the numbers mean

- **same**: a photo vs synthetic re-shoots (crop and tilt; darker, blurred, heavy JPEG). Real second photos differ more, so recall here is an upper bound.
- **hard negative**: two different photos of the same category. This is the case that matters for duplicates: two different potholes 120 m apart must not be merged.
- The seed lays out each category in Lagos as: a report, a "second citizen" re-shoot 30 m away (should match), and a different same-category problem 120 m away (should not).

## Gotchas

- Wikimedia rate-limits anonymous traffic from shared cloud IPs hard (HTTP 429). The fetcher waits 3 s between requests and only asks for standard thumbnail widths (960 px); odd widths are rendered on demand and get throttled. If it still fails, wait a few minutes and rerun.
- Node's built-in `fetch` ignores `HTTPS_PROXY`. Behind a proxy, run with `NODE_USE_ENV_PROXY=1` (Node ≥ 22.21) or the model download fails with `LOCAL_MODEL_LOAD_FAILED`.
- The local Supabase serves HTTPS with a self-signed certificate. Add it to `NODE_EXTRA_CA_CERTS` rather than disabling TLS checks.
- The model files are served from a Hugging Face CDN host (`us.aws.cdn.hf.co` here), not `huggingface.co` itself. A production firewall needs both, or pre-bake the model into the image and point `AI_LOCAL_MODEL_CACHE_DIR` at it.
