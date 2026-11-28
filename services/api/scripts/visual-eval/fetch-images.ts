/**
 * Downloads openly licensed civic-infrastructure photos for the offline
 * visual-embedding evaluation (docs/ai-models.md, section 7): Roboflow
 * exports mirrored on Hugging Face where a set was checked by hand, then
 * Wikimedia Commons (best effort: it rate-limits shared cloud IPs).
 *
 * Rules from that doc, enforced here:
 * - only licences we could ship with (CC0, public domain, CC BY, CC BY-SA);
 *   anything NC or ND is skipped;
 * - every file's source page, author and licence go into manifest.json, so
 *   attribution survives and any file can be traced and removed;
 * - images land in .visual-eval/ (gitignored), never in the repo;
 * - never real citizen photos.
 *
 * Usage (from services/api):
 *   npx tsx scripts/visual-eval/fetch-images.ts [--per-category 15] [--out .visual-eval]
 */
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/**
 * Roboflow exports on Hugging Face, checked by hand: the photos must look like
 * citizen reports, and the export's COCO `licenses` must be shippable (it is
 * re-checked at download). Rejected: keremberke/garbage-object-detection -
 * close-up stock photos of produce, some watermarked, so its CC BY label is
 * not trustworthy and it does not show street waste.
 */
export const ROBOFLOW_SOURCES: Record<string, { dataset: string; split: string; page: string }> = {
  POTHOLE: {
    dataset: 'keremberke/pothole-segmentation',
    split: 'train',
    page: 'https://universe.roboflow.com/imacs-pothole-detection-wo8mu/pothole-detection-irkz9/dataset/4',
  },
};

// Commons categories per CivicAI category slug. Nigerian categories come first
// so local scenes are preferred when there are more files than we need.
export const SOURCES: Record<string, string[]> = {
  POTHOLE: ['Potholes_in_Nigeria', 'Potholes', 'Water-filled_potholes', 'Damaged_roads'],
  FLOODING: ['Floods_in_Nigeria', '2022_floods_in_Nigeria', '2024_floods_in_Nigeria', '2012_floods_in_Nigeria'],
  WASTE: ['Waste_in_Nigeria', 'Illegal_dumping'],
  STREETLIGHT: ['Street_lights_in_Nigeria', 'Street_lights', 'Broken_street_lights'],
  WATER_LEAK: ['Water_leakage', 'Pipe_bursts', 'Water_main_breaks'],
};

const API = 'https://commons.wikimedia.org/w/api.php';
// Wikimedia asks automated clients for a descriptive User-Agent.
const USER_AGENT = 'CivicAI-visual-eval/0.1 (offline model evaluation; open-source civic project)';
const REQUEST_GAP_MS = 3_000; // anonymous traffic from shared cloud IPs is throttled hard
// Must be one of Wikimedia's standard thumbnail steps: odd widths are rendered
// on demand and automated requests for them get HTTP 429.
const THUMB_WIDTH = 960;
const ALLOWED_MIME = new Set(['image/jpeg', 'image/png']);

export interface ManifestEntry {
  file: string;
  category: string;
  /** Commons category or Hugging Face dataset the file came from. */
  collection: string;
  title: string;
  sourcePage: string;
  author: string;
  licence: string;
  licenceUrl: string | null;
  mimeType: string;
  width: number;
  height: number;
}

/** CC0 / PD / CC BY / CC BY-SA, any version. NC and ND are refused. */
export function isShippableLicence(shortName: string): boolean {
  const name = shortName.trim().toLowerCase();
  if (/\bnc\b|non-?commercial|\bnd\b|no ?deriv/.test(name)) return false;
  return /^(cc0|cc-zero|public domain|pd\b|pd-)/.test(name) ||
    /^cc[ -]by(-sa)?(\s|-|$)/.test(name);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const stripHtml = (html: string) => html.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();

let lastRequest = 0;
async function politeFetch(url: string): Promise<Response> {
  let lastProblem = '';
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const wait = lastRequest + REQUEST_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastRequest = Date.now();
    let response: Response;
    try {
      response = await fetch(url, {
        headers: { 'user-agent': USER_AGENT },
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      lastProblem = `network error: ${(error as Error).message}`;
      console.warn(`  request failed (${(error as Error).message}), retrying`);
      await sleep(2 ** attempt * 2_000);
      continue;
    }
    if (response.status !== 429 && response.status < 500) return response;
    lastProblem = `HTTP ${response.status}`;
    // Capped so a long ban fails loudly instead of looking like a hang.
    const retryAfter = Math.min(60, Number(response.headers.get('retry-after')) || 2 ** attempt * 5);
    console.warn(`  ${response.status} from Commons, retrying in ${retryAfter}s`);
    await sleep(retryAfter * 1000);
  }
  // HTTP 429 means this IP is throttled; wait a few minutes and rerun.
  throw new Error(`Commons kept failing (${lastProblem})`);
}

interface CommonsPage {
  title: string;
  imageinfo?: Array<{
    mime: string; thumburl?: string; thumbwidth?: number; thumbheight?: number;
    descriptionurl: string;
    extmetadata?: Record<string, { value: string } | undefined>;
  }>;
}

async function filesIn(category: string): Promise<CommonsPage[]> {
  const params = new URLSearchParams({
    action: 'query', format: 'json', formatversion: '2',
    generator: 'categorymembers', gcmtitle: `Category:${category}`,
    gcmtype: 'file', gcmlimit: '100',
    prop: 'imageinfo', iiprop: 'url|mime|extmetadata', iiurlwidth: String(THUMB_WIDTH),
    iiextmetadatafilter: 'LicenseShortName|LicenseUrl|Artist',
  });
  const response = await politeFetch(`${API}?${params}`);
  if (!response.ok) throw new Error(`Commons API ${response.status} for ${category}`);
  const body = await response.json() as { query?: { pages?: CommonsPage[] } };
  return body.query?.pages ?? [];
}

/** Takes up to `limit` photos from a Roboflow export zip. Needs the `unzip` CLI. */
async function fromRoboflow(category: string, limit: number, outDir: string): Promise<ManifestEntry[]> {
  const source = ROBOFLOW_SOURCES[category];
  const cacheDir = path.join(outDir, 'cache');
  await mkdir(cacheDir, { recursive: true });
  const zipPath = path.join(cacheDir, `${source.dataset.replace(/\W+/g, '_')}-${source.split}.zip`);
  const response = await fetch(
    `https://huggingface.co/datasets/${source.dataset}/resolve/main/data/${source.split}.zip`,
    { signal: AbortSignal.timeout(300_000) },
  );
  if (!response.ok) throw new Error(`Hugging Face ${response.status} for ${source.dataset}`);
  await writeFile(zipPath, Buffer.from(await response.arrayBuffer()));
  const { stdout: listing } = await run('unzip', ['-Z1', zipPath]);
  const annotations = JSON.parse((await run('unzip', ['-p', zipPath, '_annotations.coco.json'],
    { maxBuffer: 64 * 1024 * 1024 })).stdout) as {
    licenses?: Array<{ name: string; url?: string }>;
    images?: Array<{ file_name: string; width: number; height: number }>;
  };
  const licence = annotations.licenses?.[0];
  if (!licence || !isShippableLicence(licence.name)) {
    throw new Error(`${source.dataset} declares licence "${licence?.name}", not shippable`);
  }
  const sizes = new Map((annotations.images ?? []).map((image) => [image.file_name, image]));
  // Sorted, so reruns pick the same photos.
  const names = listing.split('\n').filter((name) => /\.jpe?g$/i.test(name)).sort().slice(0, limit);
  const entries: ManifestEntry[] = [];
  for (const [index, name] of names.entries()) {
    const file = `images/${category.toLowerCase()}-${String(index + 1).padStart(2, '0')}.jpg`;
    const { stdout } = await run('unzip', ['-p', zipPath, name],
      { encoding: 'buffer', maxBuffer: 32 * 1024 * 1024 });
    await writeFile(path.join(outDir, file), stdout);
    entries.push({
      file, category, collection: source.dataset, title: name,
      sourcePage: source.page, author: `Roboflow Universe contributors (${source.page})`,
      licence: licence.name, licenceUrl: licence.url ?? null,
      mimeType: 'image/jpeg', width: sizes.get(name)?.width ?? 0, height: sizes.get(name)?.height ?? 0,
    });
  }
  return entries;
}

async function main() {
  const args = process.argv.slice(2);
  const flag = (name: string, fallback: string) => {
    const index = args.indexOf(name);
    return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
  };
  const perCategory = Number(flag('--per-category', '15'));
  const outDir = path.resolve(flag('--out', '.visual-eval'));
  await mkdir(path.join(outDir, 'images'), { recursive: true });

  const manifest: ManifestEntry[] = [];
  const seen = new Set<string>();
  const skipped = { licence: 0, mime: 0 };

  let commonsAvailable = true;
  for (const [category, commonsCategories] of Object.entries(SOURCES)) {
    let taken = 0;
    if (ROBOFLOW_SOURCES[category]) {
      try {
        const entries = await fromRoboflow(category, perCategory, outDir);
        manifest.push(...entries);
        taken = entries.length;
      } catch (error) {
        console.warn(`  skip Roboflow ${category}: ${(error as Error).message}`);
      }
    }
    for (const commonsCategory of commonsCategories) {
      if (taken >= perCategory || !commonsAvailable) break;
      let pages: CommonsPage[];
      try {
        pages = await filesIn(commonsCategory);
      } catch (error) {
        const message = (error as Error).message;
        // A 429 means the whole IP is throttled; keep what we have and stop
        // asking, rather than extend the ban for every remaining category.
        if (message.startsWith('Commons kept failing')) {
          console.warn(`  Commons unavailable: ${message}`);
          commonsAvailable = false;
          break;
        }
        console.warn(`  skip ${commonsCategory}: ${message}`);
        continue;
      }
      for (const page of pages) {
        if (taken >= perCategory) break;
        const info = page.imageinfo?.[0];
        if (!info?.thumburl || seen.has(page.title)) continue;
        if (!ALLOWED_MIME.has(info.mime)) { skipped.mime += 1; continue; }
        const licence = info.extmetadata?.LicenseShortName?.value ?? '';
        if (!isShippableLicence(licence)) { skipped.licence += 1; continue; }
        let image: Response;
        try {
          image = await politeFetch(info.thumburl);
        } catch (error) {
          console.warn(`  Commons unavailable: ${(error as Error).message}`);
          commonsAvailable = false;
          break;
        }
        if (!image.ok) continue;
        const ext = info.mime === 'image/png' ? 'png' : 'jpg';
        const file = `images/${category.toLowerCase()}-${String(taken + 1).padStart(2, '0')}.${ext}`;
        await writeFile(path.join(outDir, file), Buffer.from(await image.arrayBuffer()));
        seen.add(page.title);
        manifest.push({
          file, category, collection: commonsCategory, title: page.title,
          sourcePage: info.descriptionurl,
          author: stripHtml(info.extmetadata?.Artist?.value ?? 'unknown'),
          licence, licenceUrl: info.extmetadata?.LicenseUrl?.value ?? null,
          mimeType: info.mime, width: info.thumbwidth ?? 0, height: info.thumbheight ?? 0,
        });
        taken += 1;
        console.log(`  ${file}  ${licence}  ${page.title}`);
      }
    }
    console.log(`${category}: ${taken} images`);
  }

  await writeFile(path.join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`Wrote ${manifest.length} images to ${outDir} ` +
    `(skipped ${skipped.licence} for licence, ${skipped.mime} for format)`);
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
