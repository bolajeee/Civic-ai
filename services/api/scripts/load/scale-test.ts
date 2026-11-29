/**
 * Pipeline scale test on a LOCAL stack. Submits N photo reports through the
 * real API at a fixed rate, then measures from the database how long each
 * stage took to catch up: shadow visual embedding -> text embedding ->
 * duplicate search -> clustering.
 *
 * - Every report gets a unique photo (a deterministic crop/tilt/exposure
 *   variant of the evaluation photos), and ~15% are a "second citizen"
 *   re-shoot 30 m from an earlier report, so duplicates and clusters happen.
 * - Submissions are paced (--rate, default 4/s) because the API limits each
 *   client IP to 300 requests a minute; one IP cannot simulate many citizens.
 * - Stage times come from the rows' own timestamps, not from polling.
 * - Run the API with scripts/load/openai-embeddings-stub.mjs preloaded (see
 *   README): text-embedding latency is simulated, so scores mean nothing.
 *
 * Seeds as the local seed account, so cleanup-seed.ts removes a run.
 *
 * Usage (from services/api):
 *   npx tsx scripts/load/scale-test.ts --reports 300 --label before [--rate 4]
 *     [--concurrency 8] [--seed 1] [--api-pid <pid>] [--timeout-min 40]
 * The same --seed and --reports give the same locations, photos and
 * duplicate pairs, so two runs differ only in the code under test.
 */
import crypto from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import sharp from 'sharp';
import 'dotenv/config';
import type { ManifestEntry } from '../visual-eval/fetch-images';
import { resolveSeedTarget } from '../visual-eval/targets';

const CITIES = [
  { name: 'Lagos', lat: 6.5244, lng: 3.3792 },
  { name: 'Abuja', lat: 9.0765, lng: 7.3986 },
  { name: 'Port Harcourt', lat: 4.8156, lng: 7.0498 },
  { name: 'Ibadan', lat: 7.3775, lng: 3.947 },
  { name: 'Kano', lat: 12.0022, lng: 8.592 },
];
const DESCRIPTIONS = [
  'Deep pothole in the middle of the lane. Cars swerve into oncoming traffic to avoid it.',
  'Road surface has broken up and the hole keeps growing after rain.',
  'Pothole near the junction, hard to see at night.',
  'Several potholes on this stretch; buses slow to walking pace.',
];
const DUPLICATE_SHARE = 0.15;
const METERS_PER_DEG_LAT = 111_320;

/** Small deterministic PRNG so two runs submit the same reports. */
function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function percentile(values: number[], q: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
}

interface Planned { key: string; base: ManifestEntry; variant: number; lat: number; lng: number; city: string; description: string }

function plan(manifest: ManifestEntry[], count: number, runSeed: number): Planned[] {
  const random = rng(runSeed);
  const planned: Planned[] = [];
  for (let i = 0; i < count; i += 1) {
    const earlier = planned.length > 0 && random() < DUPLICATE_SHARE
      ? planned[Math.floor(random() * planned.length)] : null;
    if (earlier) {
      // Another citizen, same problem: 30 m away, a different view of the photo.
      planned.push({ ...earlier, key: `${runSeed}:${i}`, variant: i, lat: earlier.lat + 30 / METERS_PER_DEG_LAT });
      continue;
    }
    const city = CITIES[i % CITIES.length];
    const north = (random() - 0.5) * 8000;
    const east = (random() - 0.5) * 8000;
    planned.push({
      key: `${runSeed}:${i}`, base: manifest[Math.floor(random() * manifest.length)], variant: i,
      lat: city.lat + north / METERS_PER_DEG_LAT,
      lng: city.lng + east / (METERS_PER_DEG_LAT * Math.cos((city.lat * Math.PI) / 180)),
      city: city.name, description: DESCRIPTIONS[i % DESCRIPTIONS.length],
    });
  }
  return planned;
}

/** A unique, plausible re-shoot of the base photo for report `variant`. */
async function variantPhoto(image: Buffer, variant: number): Promise<Buffer> {
  const random = rng(variant + 1);
  const meta = await sharp(image).metadata();
  const width = meta.width ?? 640;
  const height = meta.height ?? 640;
  const crop = 0.75 + random() * 0.2;
  const cropWidth = Math.round(width * crop);
  const cropHeight = Math.round(height * crop);
  return sharp(image)
    .extract({
      left: Math.floor(random() * (width - cropWidth)), top: Math.floor(random() * (height - cropHeight)),
      width: cropWidth, height: cropHeight,
    })
    .rotate((random() - 0.5) * 12, { background: '#808080' })
    .modulate({ brightness: 0.8 + random() * 0.4 })
    .resize(width, height, { fit: 'cover' })
    .jpeg({ quality: 70 + Math.floor(random() * 20) })
    .toBuffer();
}

function readRssMb(pid: number | null): Promise<number | null> {
  if (!pid) return Promise.resolve(null);
  return readFile(`/proc/${pid}/status`, 'utf8')
    .then((status) => Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] ?? 0) / 1024)
    .catch(() => null);
}

async function main() {
  const args = process.argv.slice(2);
  const flag = (name: string, fallback: string) => {
    const index = args.indexOf(name);
    return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
  };
  const count = Number(flag('--reports', '300'));
  const rate = Number(flag('--rate', '4'));
  const concurrency = Number(flag('--concurrency', '8'));
  const label = flag('--label', 'run');
  const api = flag('--api', 'http://127.0.0.1:3000');
  const apiPid = Number(flag('--api-pid', '0')) || null;
  const timeoutMs = Number(flag('--timeout-min', '40')) * 60_000;
  const dataDir = path.resolve(flag('--data', '.visual-eval'));
  // Local only: a scale test must never run against the demo project.
  const target = resolveSeedTarget({
    target: 'local', databaseUrl: process.env.DATABASE_URL, apiUrl: api, allowlistedRef: undefined,
  });

  const manifest = JSON.parse(await readFile(path.join(dataDir, 'manifest.json'), 'utf8')) as ManifestEntry[];
  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const categories = new Map((await db.query<{ id: string; slug: string }>(
    'SELECT id, slug FROM report_categories')).rows.map((row) => [row.slug, row.id]));

  const post = (url: string, body: unknown) => fetch(`${api}${url}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  await post('/api/auth/register', {
    fullName: 'Demo resident', email: target.seedEmail, password: 'visual-eval-seed-only', nin: '00000000000',
  });
  const login = await post('/api/auth/login', { email: target.seedEmail, password: 'visual-eval-seed-only' });
  if (!login.ok) throw new Error(`login failed: ${login.status}`);
  const { accessToken } = await login.json() as { accessToken: string };

  // Prepare every photo before the clock starts, so image work is not timed.
  const runSeed = Number(flag('--seed', '1'));
  const reports = plan(manifest, count, runSeed);
  const bases = new Map<string, Buffer>();
  for (const entry of manifest) bases.set(entry.file, await readFile(path.join(dataDir, entry.file)));
  const photos = await Promise.all(reports.map((r) => variantPhoto(bases.get(r.base.file)!, r.variant)));
  console.log(`[${label}] ${count} reports prepared; submitting at ${rate}/s with ${concurrency} in flight`);

  const ids: string[] = [];
  const latencies: number[] = [];
  const failures: string[] = [];
  let peakRss = await readRssMb(apiPid) ?? 0;
  const started = Date.now();
  let next = 0;
  const submitter = async () => {
    while (next < reports.length) {
      const index = next++;
      // Pace by schedule, not by sleep-after-send, so slow responses do not
      // lower the offered load.
      const due = started + (index * 1000) / rate;
      if (due > Date.now()) await new Promise((r) => setTimeout(r, due - Date.now()));
      const report = reports[index];
      const form = new FormData();
      form.set('clientSubmissionId', crypto.randomUUID());
      form.set('categoryId', categories.get(report.base.category)!);
      form.set('description', `${report.description}\n\nPhoto: ${report.base.title} by ${report.base.author}, ${report.base.licence} (${report.base.sourcePage})`);
      form.set('address', `${report.city}, Nigeria`);
      form.set('latitude', report.lat.toFixed(6));
      form.set('longitude', report.lng.toFixed(6));
      form.set('accuracy', '10');
      form.set('photos', new Blob([new Uint8Array(photos[index])], { type: 'image/jpeg' }), 'photo.jpg');
      const t0 = performance.now();
      try {
        const response = await fetch(`${api}/api/reports`, {
          method: 'POST', headers: { authorization: `Bearer ${accessToken}` }, body: form,
        });
        latencies.push(performance.now() - t0);
        const body = await response.json() as { report?: { id: string }; error?: string };
        if (body.report?.id) ids.push(body.report.id);
        else failures.push(`${response.status} ${body.error ?? ''}`);
      } catch (error) {
        failures.push((error as Error).message);
      }
    }
  };
  const sampler = setInterval(async () => {
    peakRss = Math.max(peakRss, await readRssMb(apiPid) ?? 0);
  }, 1000);
  await Promise.all(Array.from({ length: concurrency }, submitter));
  const submitSeconds = (Date.now() - started) / 1000;
  console.log(`[${label}] submitted ${ids.length}/${count} in ${submitSeconds.toFixed(0)} s, ${failures.length} failed`);

  // Wait until every report has a terminal clustering decision (or timeout).
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const decided = await db.query<{ n: string }>(
      'SELECT COUNT(*) AS n FROM report_cluster_decisions WHERE report_id = ANY($1::uuid[])', [ids]);
    const done = Number(decided.rows[0].n);
    if (done >= ids.length || Date.now() > deadline) {
      console.log(`[${label}] clustering decided ${done}/${ids.length}`);
      break;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  clearInterval(sampler);

  // Per-report latency from submission to each stage, straight from the rows.
  const stages = await db.query<{
    submitted: Date; visual: Date | null; text: Date | null; searched: Date | null; decided: Date | null;
    visual_status: string | null; text_status: string | null; search_status: string | null; decision: string | null;
  }>(
    `SELECT r.submitted_at AS submitted,
       (SELECT MAX(v.completed_at) FROM report_local_visual_embeddings v WHERE v.report_id = r.id) AS visual,
       (SELECT MIN(v.status) FROM report_local_visual_embeddings v WHERE v.report_id = r.id) AS visual_status,
       e.completed_at AS text, e.status AS text_status,
       s.searched_at AS searched, s.status AS search_status,
       d.decided_at AS decided, d.outcome AS decision
     FROM reports r
     LEFT JOIN report_embeddings e ON e.report_id = r.id AND e.embedding_type = 'SEMANTIC_TEXT'
     LEFT JOIN report_duplicate_searches s ON s.report_id = r.id
     LEFT JOIN report_cluster_decisions d ON d.report_id = r.id
     WHERE r.id = ANY($1::uuid[])`, [ids]);
  const rows = stages.rows;
  const firstSubmit = Math.min(...rows.map((r) => r.submitted.getTime()));
  const stage = (name: 'visual' | 'text' | 'searched' | 'decided') => {
    const done = rows.filter((r) => r[name]);
    const lag = done.map((r) => (r[name]!.getTime() - r.submitted.getTime()) / 1000);
    const last = done.length ? Math.max(...done.map((r) => r[name]!.getTime())) : null;
    return {
      done: done.length,
      p50Seconds: percentile(lag, 0.5), p95Seconds: percentile(lag, 0.95), maxSeconds: percentile(lag, 1),
      drainedAfterSeconds: last === null ? null : (last - firstSubmit) / 1000,
    };
  };
  const tally = (values: Array<string | null>) =>
    values.reduce<Record<string, number>>((acc, v) => ({ ...acc, [v ?? 'MISSING']: (acc[v ?? 'MISSING'] ?? 0) + 1 }), {});

  const result = {
    label, at: new Date().toISOString(), reports: count, submitted: ids.length, failedSubmissions: failures.length,
    failureSamples: failures.slice(0, 5), offeredRatePerSecond: rate, submitSeconds,
    submitLatencyMs: { p50: percentile(latencies, 0.5), p95: percentile(latencies, 0.95), max: percentile(latencies, 1) },
    stages: { visualEmbedding: stage('visual'), textEmbedding: stage('text'), duplicateSearch: stage('searched'), clustering: stage('decided') },
    outcomes: {
      visual: tally(rows.map((r) => r.visual_status)), text: tally(rows.map((r) => r.text_status)),
      search: tally(rows.map((r) => r.search_status)), clustering: tally(rows.map((r) => r.decision)),
    },
    apiPeakRssMb: apiPid ? Math.round(peakRss) : null,
  };
  const fmt = (v: number | null) => (v === null ? '   -' : v.toFixed(1).padStart(6));
  console.log(`\n[${label}] submit latency p50 ${fmt(result.submitLatencyMs.p50)} ms  p95 ${fmt(result.submitLatencyMs.p95)} ms`);
  console.log('stage              done   p50 s   p95 s   max s   all done after s');
  for (const [name, s] of Object.entries(result.stages)) {
    console.log(`${name.padEnd(17)} ${String(s.done).padStart(5)} ${fmt(s.p50Seconds)}  ${fmt(s.p95Seconds)}  ${fmt(s.maxSeconds)}  ${fmt(s.drainedAfterSeconds)}`);
  }
  console.log('outcomes', JSON.stringify(result.outcomes));
  if (result.apiPeakRssMb) console.log(`API peak RSS ${result.apiPeakRssMb} MB`);
  const out = path.join(dataDir, `scale-${label}.json`);
  await writeFile(out, `${JSON.stringify(result, null, 2)}\n`);
  console.log(`Wrote ${out}`);
  await db.end();
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
