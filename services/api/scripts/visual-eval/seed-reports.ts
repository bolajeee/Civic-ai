/**
 * Seeds a LOCAL stack with the evaluation photos as real citizen reports, so
 * the whole pipeline runs on them: upload -> storage -> job rows -> visual
 * embedding workers -> (with text embeddings on) duplicates and clustering.
 *
 * Layout in Lagos, per category, so the database holds the cases that matter:
 * - every even photo sits on its own grid point, 1 km from any other;
 * - every odd photo is a DIFFERENT problem of the same category 120 m from the
 *   even one before it (inside the 200 m duplicate radius: must stay apart);
 * - each even photo also gets a "second citizen" report 30 m away using a
 *   synthetic re-shoot (must be matched).
 * seed-pairs.json lists those pairs; this script reads the shadow vectors
 * back and prints their pgvector similarity once the worker has run.
 *
 * Refuses to run against anything but localhost. Idempotent: reruns reuse
 * the same clientSubmissionId per photo, which the API deduplicates.
 *
 * Usage (from services/api, with the API running and
 * AI_LOCAL_IMAGE_EMBEDDINGS_ENABLED=true):
 *   npx tsx scripts/visual-eval/seed-reports.ts [--api http://127.0.0.1:3000] [--data .visual-eval]
 */
import crypto from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import 'dotenv/config';
import { syntheticViews } from './evaluate';
import type { ManifestEntry } from './fetch-images';

const LAGOS = { lat: 6.5244, lng: 3.3792 };
const METERS_PER_DEG_LAT = 111_320;
const SEED_EMAIL = 'visual-eval-seed@civicai.test';
const SEED_PASSWORD = 'visual-eval-seed-only';

const offset = (lat: number, lng: number, northMeters: number, eastMeters: number) => ({
  lat: lat + northMeters / METERS_PER_DEG_LAT,
  lng: lng + eastMeters / (METERS_PER_DEG_LAT * Math.cos((lat * Math.PI) / 180)),
});

/** Stable UUID per photo, so a rerun hits the API's idempotency check. */
function submissionId(key: string): string {
  const hex = crypto.createHash('sha256').update(`visual-eval:${key}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function assertLocal(url: string, what: string) {
  const host = new URL(url).hostname;
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) {
    throw new Error(`${what} must point at a local stack, got ${host}`);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const flag = (name: string, fallback: string) => {
    const index = args.indexOf(name);
    return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
  };
  const api = flag('--api', 'http://127.0.0.1:3000');
  const dataDir = path.resolve(flag('--data', '.visual-eval'));
  const databaseUrl = process.env.DATABASE_URL ?? '';
  assertLocal(api, '--api');
  assertLocal(databaseUrl.replace(/^postgres(ql)?:/, 'http:'), 'DATABASE_URL');

  const manifest = JSON.parse(await readFile(path.join(dataDir, 'manifest.json'), 'utf8')) as ManifestEntry[];
  const db = new pg.Pool({ connectionString: databaseUrl });
  const categories = new Map(
    (await db.query<{ id: string; slug: string }>('SELECT id, slug FROM report_categories')).rows
      .map((row) => [row.slug, row.id]),
  );

  const post = (url: string, body: unknown) => fetch(`${api}${url}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  await post('/api/auth/register', {
    fullName: 'Visual eval seed', email: SEED_EMAIL, password: SEED_PASSWORD, nin: '00000000000',
  }); // 400 on reruns: the account already exists
  const login = await post('/api/auth/login', { email: SEED_EMAIL, password: SEED_PASSWORD });
  if (!login.ok) throw new Error(`login failed: ${login.status} ${await login.text()}`);
  const { accessToken } = await login.json() as { accessToken: string };

  async function submit(key: string, entry: ManifestEntry, image: Buffer, mimeType: string,
    at: { lat: number; lng: number }, note: string): Promise<string> {
    const form = new FormData();
    form.set('clientSubmissionId', submissionId(key));
    form.set('categoryId', categories.get(entry.category)!);
    // Attribution travels with the report, as the licences require.
    form.set('description', `${note}. Photo: ${entry.title} by ${entry.author}, ${entry.licence} (${entry.sourcePage})`.slice(0, 2000));
    form.set('address', 'Visual-eval seed, Lagos');
    form.set('latitude', at.lat.toFixed(6));
    form.set('longitude', at.lng.toFixed(6));
    form.set('accuracy', '8');
    form.set('photos', new Blob([new Uint8Array(image)], { type: mimeType }), path.basename(entry.file));
    const response = await fetch(`${api}/api/reports`, {
      method: 'POST', headers: { authorization: `Bearer ${accessToken}` }, body: form,
    });
    const body = await response.json() as { report?: { id: string }; error?: string };
    if (!body.report?.id) throw new Error(`report ${key} failed: ${response.status} ${body.error ?? ''}`);
    return body.report.id;
  }

  const pairs: Array<{ kind: 'duplicate' | 'differentNearby'; a: string; b: string; category: string; meters: number }> = [];
  const byCategory = new Map<string, ManifestEntry[]>();
  for (const entry of manifest) {
    byCategory.set(entry.category, [...(byCategory.get(entry.category) ?? []), entry]);
  }
  let cell = 0;
  for (const [category, entries] of byCategory) {
    let anchor = LAGOS;
    let anchorReport = '';
    for (const [index, entry] of entries.entries()) {
      const image = await readFile(path.join(dataDir, entry.file));
      if (index % 2 === 0) {
        anchor = offset(LAGOS.lat, LAGOS.lng, Math.floor(cell / 8) * 1000, (cell % 8) * 1000);
        cell += 1;
        anchorReport = await submit(entry.file, entry, image, entry.mimeType, anchor, `${category} seed`);
        const [reshoot] = await syntheticViews(image);
        const twin = await submit(`${entry.file}#reshoot`, entry, reshoot, 'image/jpeg',
          offset(anchor.lat, anchor.lng, 30, 0), `${category} seed, second citizen`);
        pairs.push({ kind: 'duplicate', a: anchorReport, b: twin, category, meters: 30 });
      } else {
        const report = await submit(entry.file, entry, image, entry.mimeType,
          offset(anchor.lat, anchor.lng, 0, 120), `${category} seed, different problem nearby`);
        pairs.push({ kind: 'differentNearby', a: anchorReport, b: report, category, meters: 120 });
      }
    }
    console.log(`${category}: ${entries.length} photos submitted`);
  }
  await writeFile(path.join(dataDir, 'seed-pairs.json'), `${JSON.stringify(pairs, null, 2)}\n`);

  // Wait for the shadow worker, then read the similarity straight from pgvector.
  const ids = [...new Set(pairs.flatMap((p) => [p.a, p.b]))];
  for (let waited = 0; waited < 600; waited += 5) {
    const pending = await db.query<{ status: string; count: string }>(
      `SELECT status, COUNT(*) FROM report_local_visual_embeddings
       WHERE report_id = ANY($1::uuid[]) GROUP BY status`, [ids]);
    const counts = Object.fromEntries(pending.rows.map((r) => [r.status, Number(r.count)]));
    if (!pending.rows.length) {
      console.log('No shadow jobs were created: is AI_LOCAL_IMAGE_EMBEDDINGS_ENABLED=true on the API?');
      break;
    }
    if (!counts.PENDING && !counts.PROCESSING) { console.log('Shadow embeddings:', counts); break; }
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
  const similarities = await db.query<{ a: string; b: string; similarity: number }>(
    `SELECT p.a, p.b, 1 - (ea.embedding <=> eb.embedding) AS similarity
     FROM jsonb_to_recordset($1::jsonb) AS p(a uuid, b uuid)
     JOIN report_local_visual_embeddings ea ON ea.report_id = p.a AND ea.status = 'COMPLETED'
     JOIN report_local_visual_embeddings eb ON eb.report_id = p.b AND eb.status = 'COMPLETED'
       AND eb.model_name = ea.model_name`,
    [JSON.stringify(pairs.map(({ a, b }) => ({ a, b })))],
  );
  const lookup = new Map(similarities.rows.map((r) => [`${r.a}:${r.b}`, Number(r.similarity)]));
  for (const kind of ['duplicate', 'differentNearby'] as const) {
    const values = pairs.filter((p) => p.kind === kind)
      .map((p) => lookup.get(`${p.a}:${p.b}`)).filter((v): v is number => v !== undefined);
    if (!values.length) continue;
    values.sort((x, y) => x - y);
    console.log(`${kind.padEnd(16)} n=${values.length}  min ${values[0].toFixed(3)}  ` +
      `median ${values[Math.floor(values.length / 2)].toFixed(3)}  max ${values.at(-1)!.toFixed(3)}`);
  }
  await db.end();
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
