/**
 * Seeds the evaluation photos as real citizen reports, so the whole pipeline
 * runs on them: upload -> storage -> job rows -> visual embedding workers ->
 * (with text embeddings on) duplicates and clustering.
 *
 * Targets (see targets.ts for the guards):
 * - local (default): API and database on this machine.
 * - demo: the hosted demo Supabase project only. Needs
 *   DEMO_SUPABASE_PROJECT_REF, --confirm <ref>, DATABASE_URL for that project,
 *   DEMO_SEED_PASSWORD, and an API (--api) that writes to the same database;
 *   the first report is read back from DATABASE_URL to prove it.
 * Remove seeded data with cleanup-seed.ts.
 *
 * Layout across five cities, per category, so the database holds the cases
 * that matter:
 * - every even photo sits on its own grid point, 1 km from any other;
 * - every odd photo is a DIFFERENT problem of the same category 120 m from the
 *   even one before it (inside the 200 m duplicate radius: must stay apart);
 * - each even photo also gets a "second citizen" report 30 m away using a
 *   synthetic re-shoot (must be matched).
 * seed-pairs.json lists those pairs; this script reads the shadow vectors
 * back and prints their pgvector similarity once the worker has run.
 *
 * Idempotent: reruns reuse the same clientSubmissionId per photo, which the
 * API deduplicates.
 *
 * Usage (from services/api, with the API running and
 * AI_LOCAL_IMAGE_EMBEDDINGS_ENABLED=true):
 *   npx tsx scripts/visual-eval/seed-reports.ts [--target local|demo] [--confirm <ref>]
 *     [--api http://127.0.0.1:3000] [--data .visual-eval]
 */
import crypto from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import 'dotenv/config';
import { syntheticViews } from './evaluate';
import type { ManifestEntry } from './fetch-images';
import { resolveSeedTarget } from './targets';

// Inside the nigeria_states polygons, so set_location_state() assigns a state
// and STATE-level operators see only their own city's reports in a demo.
const CITIES = [
  { name: 'Lagos', lat: 6.5244, lng: 3.3792 },
  { name: 'Abuja', lat: 9.0765, lng: 7.3986 },
  { name: 'Port Harcourt', lat: 4.8156, lng: 7.0498 },
  { name: 'Ibadan', lat: 7.3775, lng: 3.947 },
  { name: 'Kano', lat: 12.0022, lng: 8.592 },
];
const METERS_PER_DEG_LAT = 111_320;
// A fixed password is fine on localhost; a hosted project needs its own.
const LOCAL_SEED_PASSWORD = 'visual-eval-seed-only';

// Operators read these in a demo, so they sound like reports, not test data.
const DESCRIPTIONS: Record<string, string[]> = {
  POTHOLE: [
    'Deep pothole in the middle of the lane. Cars swerve into oncoming traffic to avoid it.',
    'Road surface has broken up and the hole keeps growing after rain.',
    'Pothole near the junction, hard to see at night.',
  ],
  FLOODING: ['Street floods after every heavy rain and the drain is blocked.', 'Water stands on the road for days; pedestrians cannot pass.'],
  WASTE: ['Refuse dumped by the roadside and not collected for weeks.', 'Overflowing waste blocking the drainage channel.'],
  STREETLIGHT: ['Streetlight out for over a week; the stretch is completely dark at night.', 'Damaged streetlight pole leaning over the walkway.'],
  WATER_LEAK: ['Burst pipe leaking clean water onto the road.', 'Water main leaking for days, the road is getting washed out.'],
};
const describe = (category: string, index: number) => {
  const options = DESCRIPTIONS[category] ?? ['Problem reported by a resident.'];
  return options[index % options.length];
};

const offset = (lat: number, lng: number, northMeters: number, eastMeters: number) => ({
  lat: lat + northMeters / METERS_PER_DEG_LAT,
  lng: lng + eastMeters / (METERS_PER_DEG_LAT * Math.cos((lat * Math.PI) / 180)),
});

/** Stable UUID per photo, so a rerun hits the API's idempotency check. */
function submissionId(key: string): string {
  const hex = crypto.createHash('sha256').update(`visual-eval:${key}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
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
  const target = resolveSeedTarget({
    target: flag('--target', 'local'),
    confirm: flag('--confirm', ''),
    databaseUrl,
    apiUrl: api,
    allowlistedRef: process.env.DEMO_SUPABASE_PROJECT_REF,
  });
  const seedPassword = target.target === 'local'
    ? LOCAL_SEED_PASSWORD : process.env.DEMO_SEED_PASSWORD ?? '';
  if (seedPassword.length < 12) throw new Error('--target demo needs DEMO_SEED_PASSWORD (12+ characters)');
  console.log(`Seeding ${target.target}${target.projectRef ? ` project ${target.projectRef}` : ''} as ${target.seedEmail}`);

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
    fullName: 'Demo resident', email: target.seedEmail, password: seedPassword, nin: '00000000000',
  }); // 400 on reruns: the account already exists
  const login = await post('/api/auth/login', { email: target.seedEmail, password: seedPassword });
  if (!login.ok) throw new Error(`login failed: ${login.status} ${await login.text()}`);
  const { accessToken } = await login.json() as { accessToken: string };

  let verifiedWrite = false;
  async function submit(key: string, entry: ManifestEntry, image: Buffer, mimeType: string,
    at: { lat: number; lng: number; city: string }, note: string): Promise<string> {
    const form = new FormData();
    form.set('clientSubmissionId', submissionId(key));
    form.set('categoryId', categories.get(entry.category)!);
    // Attribution travels with the report, as the licences require.
    form.set('description', `${note}\n\nPhoto: ${entry.title} by ${entry.author}, ${entry.licence} (${entry.sourcePage})`.slice(0, 2000));
    form.set('address', `${at.city}, Nigeria`);
    form.set('latitude', at.lat.toFixed(6));
    form.set('longitude', at.lng.toFixed(6));
    form.set('accuracy', '8');
    form.set('photos', new Blob([new Uint8Array(image)], { type: mimeType }), path.basename(entry.file));
    const response = await fetch(`${api}/api/reports`, {
      method: 'POST', headers: { authorization: `Bearer ${accessToken}` }, body: form,
    });
    const body = await response.json() as { report?: { id: string }; error?: string };
    if (!body.report?.id) throw new Error(`report ${key} failed: ${response.status} ${body.error ?? ''}`);
    if (!verifiedWrite) {
      // The API has its own DATABASE_URL. If it is not the one the guard
      // checked, stop before a second report lands somewhere unintended.
      const found = await db.query('SELECT 1 FROM reports WHERE id = $1', [body.report.id]);
      if (found.rowCount !== 1) {
        throw new Error(`The API at ${api} is not writing to the ${target.target} database; stopped after one report (${body.report.id})`);
      }
      verifiedWrite = true;
    }
    return body.report.id;
  }

  const pairs: Array<{ kind: 'duplicate' | 'differentNearby'; a: string; b: string; category: string; meters: number }> = [];
  const byCategory = new Map<string, ManifestEntry[]>();
  for (const entry of manifest) {
    byCategory.set(entry.category, [...(byCategory.get(entry.category) ?? []), entry]);
  }
  let cell = 0;
  const at = (city: typeof CITIES[number], north: number, east: number) =>
    ({ ...offset(city.lat, city.lng, north, east), city: city.name });
  for (const [category, entries] of byCategory) {
    let anchor = at(CITIES[0], 0, 0);
    let anchorReport = '';
    for (const [index, entry] of entries.entries()) {
      const image = await readFile(path.join(dataDir, entry.file));
      if (index % 2 === 0) {
        // Round-robin over cities, then a 1 km grid inside each city.
        const city = CITIES[cell % CITIES.length];
        const slot = Math.floor(cell / CITIES.length);
        anchor = at(city, Math.floor(slot / 6) * 1000, (slot % 6) * 1000);
        cell += 1;
        anchorReport = await submit(entry.file, entry, image, entry.mimeType, anchor, describe(category, index));
        const [reshoot] = await syntheticViews(image);
        const twin = await submit(`${entry.file}#reshoot`, entry, reshoot, 'image/jpeg',
          { ...offset(anchor.lat, anchor.lng, 30, 0), city: anchor.city }, describe(category, index + 1));
        pairs.push({ kind: 'duplicate', a: anchorReport, b: twin, category, meters: 30 });
      } else {
        const report = await submit(entry.file, entry, image, entry.mimeType,
          { ...offset(anchor.lat, anchor.lng, 0, 120), city: anchor.city }, describe(category, index + 2));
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
