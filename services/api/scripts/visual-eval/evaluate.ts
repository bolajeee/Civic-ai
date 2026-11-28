/**
 * Offline check of the self-hosted visual model for duplicate detection
 * (docs/ai-models.md, section 7). Reads .visual-eval/manifest.json from
 * fetch-images.ts and embeds every photo through the production code path
 * (generateLocalVisualEmbedding), so preprocessing and normalisation match.
 *
 * Pairs:
 * - same problem: a photo vs two synthetic "second citizen" views of it
 *   (crop + tilt; darker + blur + heavy JPEG). Real second photos differ more
 *   (angle, distance, time of day), so recall here is an upper bound.
 * - hard negative: two different photos of the same category (two different
 *   potholes). This is the case that matters: within the 200 m radius these
 *   must not be merged.
 * - easy negative: photos of different categories.
 *
 * Usage (from services/api):
 *   npx tsx scripts/visual-eval/evaluate.ts [--data .visual-eval]
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import {
  generateLocalVisualEmbedding,
  localVisualEmbeddingModel,
  localVisualEmbeddingRevision,
} from '../../src/ai/local_visual_embedding';
import type { ManifestEntry } from './fetch-images';

type PairKind = 'same' | 'hardNegative' | 'easyNegative';
interface Pair { kind: PairKind; a: string; b: string; similarity: number }

/** Two plausible re-shoots of the same scene by another phone. */
export async function syntheticViews(image: Buffer): Promise<Buffer[]> {
  const meta = await sharp(image).metadata();
  const width = meta.width ?? 960;
  const height = meta.height ?? 720;
  const cropped = await sharp(image)
    .extract({
      left: Math.round(width * 0.1), top: Math.round(height * 0.05),
      width: Math.round(width * 0.75), height: Math.round(height * 0.8),
    })
    .rotate(8, { background: '#808080' })
    .resize(width, height, { fit: 'cover' })
    .jpeg({ quality: 85 })
    .toBuffer();
  const degraded = await sharp(image)
    .modulate({ brightness: 0.7, saturation: 0.85 })
    .blur(1.5)
    .jpeg({ quality: 45 })
    .toBuffer();
  return [cropped, degraded];
}

const dot = (a: number[], b: number[]) => a.reduce((sum, value, i) => sum + value * b[i], 0);

export function summarise(values: number[]) {
  if (values.length === 0) return null; // e.g. no easy negatives with one category
  const sorted = [...values].sort((x, y) => x - y);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  const mean = values.reduce((s, v) => s + v, 0) / values.length;
  return { n: values.length, min: sorted[0], p10: at(0.1), median: at(0.5), p90: at(0.9), max: sorted.at(-1)!, mean };
}

/** Precision/recall of "visual similarity >= t means same problem". */
export function sweep(pairs: Pair[], thresholds: number[]) {
  const positives = pairs.filter((p) => p.kind === 'same').length;
  return thresholds.map((t) => {
    const predicted = pairs.filter((p) => p.similarity >= t);
    const truePositives = predicted.filter((p) => p.kind === 'same').length;
    const hardFalse = predicted.filter((p) => p.kind === 'hardNegative').length;
    return {
      threshold: t,
      precision: predicted.length ? truePositives / predicted.length : 1,
      recall: positives ? truePositives / positives : 0,
      hardNegativesAbove: hardFalse,
    };
  });
}

async function main() {
  const args = process.argv.slice(2);
  const dataIndex = args.indexOf('--data');
  const dataDir = path.resolve(dataIndex >= 0 ? args[dataIndex + 1] : '.visual-eval');
  const manifest = JSON.parse(await readFile(path.join(dataDir, 'manifest.json'), 'utf8')) as ManifestEntry[];
  const model = localVisualEmbeddingModel();
  console.log(`Model ${model}@${localVisualEmbeddingRevision()}, ${manifest.length} photos`);

  const originals = new Map<string, number[]>();
  const views = new Map<string, number[][]>();
  const started = performance.now();
  for (const entry of manifest) {
    const image = await readFile(path.join(dataDir, entry.file));
    const embed = (buffer: Buffer, mimeType: string) =>
      generateLocalVisualEmbedding({ image: buffer, mimeType, model }).then((r) => r.vector);
    originals.set(entry.file, await embed(image, entry.mimeType));
    views.set(entry.file, await Promise.all(
      (await syntheticViews(image)).map((view) => embed(view, 'image/jpeg')),
    ));
  }
  const embedded = manifest.length * 3;
  const msPerPhoto = (performance.now() - started) / embedded;
  // Whole process after the model is loaded: what the API would grow by.
  const rssMb = Math.round(process.memoryUsage().rss / 1e6);

  const pairs: Pair[] = [];
  for (const entry of manifest) {
    const original = originals.get(entry.file)!;
    for (const view of views.get(entry.file)!) {
      pairs.push({ kind: 'same', a: entry.file, b: `${entry.file}#view`, similarity: dot(original, view) });
    }
  }
  for (let i = 0; i < manifest.length; i += 1) {
    for (let j = i + 1; j < manifest.length; j += 1) {
      const a = manifest[i];
      const b = manifest[j];
      pairs.push({
        kind: a.category === b.category ? 'hardNegative' : 'easyNegative',
        a: a.file, b: b.file,
        similarity: dot(originals.get(a.file)!, originals.get(b.file)!),
      });
    }
  }

  const byKind = (kind: PairKind) => summarise(pairs.filter((p) => p.kind === kind).map((p) => p.similarity));
  const perCategoryHard = Object.fromEntries(
    [...new Set(manifest.map((m) => m.category))].map((category) => {
      const files = new Set(manifest.filter((m) => m.category === category).map((m) => m.file));
      const values = pairs.filter((p) => p.kind === 'hardNegative' && files.has(p.a)).map((p) => p.similarity);
      return [category, summarise(values)];
    }),
  );
  const thresholds = [0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95];
  const result = {
    model, revision: localVisualEmbeddingRevision(), photos: manifest.length, msPerPhoto, rssMb,
    same: byKind('same'), hardNegative: byKind('hardNegative'), easyNegative: byKind('easyNegative'),
    perCategoryHard, sweep: sweep(pairs, thresholds),
    closestHardNegatives: pairs.filter((p) => p.kind === 'hardNegative')
      .sort((x, y) => y.similarity - x.similarity).slice(0, 5),
  };

  const fmt = (s: ReturnType<typeof summarise>) => !s ? 'n=   0' :
    `n=${String(s.n).padStart(4)}  min ${s.min.toFixed(3)}  p10 ${s.p10.toFixed(3)}  median ${s.median.toFixed(3)}  p90 ${s.p90.toFixed(3)}  max ${s.max.toFixed(3)}`;
  console.log(`\n${msPerPhoto.toFixed(0)} ms per photo (${embedded} embeddings), process RSS ${rssMb} MB\n`);
  console.log(`same problem    ${fmt(result.same)}`);
  console.log(`hard negative   ${fmt(result.hardNegative)}`);
  console.log(`easy negative   ${fmt(result.easyNegative)}\n`);
  for (const [category, s] of Object.entries(perCategoryHard)) {
    if (s) console.log(`  hard, ${category.padEnd(12)} ${fmt(s)}`);
  }
  console.log('\nthreshold  precision  recall  hard negatives above');
  for (const row of result.sweep) {
    console.log(`  ${row.threshold.toFixed(2)}      ${row.precision.toFixed(3)}    ${row.recall.toFixed(3)}   ${row.hardNegativesAbove}`);
  }
  const out = path.join(dataDir, `results-${model.replace(/\W+/g, '_')}.json`);
  await writeFile(out, `${JSON.stringify(result, null, 2)}\n`);
  console.log(`\nWrote ${out}`);
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
