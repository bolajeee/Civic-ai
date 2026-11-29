/**
 * Removes everything seed-reports.ts created for one target, and nothing else.
 *
 * Scope is the target's seed ACCOUNT (targets.ts), never a content match:
 * - the account and, by cascade, its reports, media rows, AI jobs, duplicate
 *   candidates, cluster memberships and notifications;
 * - clusters whose every member was a seed report, unless an operator acted
 *   on them: review actions, report versions and approvals are append-only
 *   audit records (triggers block deletes), and this script never disables
 *   them. Such clusters are listed and left; reset the demo project instead;
 * - the seed reports' locations, once nothing references them;
 * - the photos in the `reports` storage bucket, after the database commit
 *   (a failed storage delete leaves only unreachable files, which are listed).
 *
 * Dry run by default: prints what would go. Add --yes to delete.
 *
 * Usage (from services/api):
 *   npx tsx scripts/visual-eval/cleanup-seed.ts [--target local|demo] [--confirm <ref>] [--yes]
 * Needs DATABASE_URL, and SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY for photos.
 */
import pg from 'pg';
import 'dotenv/config';
import { createClient } from '@supabase/supabase-js';
import { resolveSeedTarget } from './targets';

const STORAGE_BATCH = 100;

export interface CleanupPlan {
  userId: string | null;
  reportCount: number;
  storageKeys: string[];
  deletableClusterIds: string[];
  auditedClusterIds: string[];
  locationIds: string[];
}

export async function planCleanup(client: pg.PoolClient, seedEmail: string): Promise<CleanupPlan> {
  const user = await client.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [seedEmail]);
  const userId = user.rows[0]?.id ?? null;
  if (!userId) {
    return { userId, reportCount: 0, storageKeys: [], deletableClusterIds: [], auditedClusterIds: [], locationIds: [] };
  }
  const reports = await client.query<{ id: string; location_id: string | null }>(
    'SELECT id, location_id FROM reports WHERE citizen_id = $1', [userId]);
  const reportIds = reports.rows.map((r) => r.id);
  const media = await client.query<{ storage_key: string }>(
    'SELECT storage_key FROM report_media WHERE report_id = ANY($1::uuid[])', [reportIds]);
  // Clusters made only of seed reports. A cluster that also holds a real
  // report keeps existing; only the seed memberships disappear with them.
  const clusters = await client.query<{ id: string; audited: boolean }>(
    `SELECT c.id,
       (EXISTS (SELECT 1 FROM issue_cluster_review_actions a
                WHERE a.issue_cluster_id = c.id OR a.related_cluster_id = c.id)
        OR EXISTS (SELECT 1 FROM issue_report_versions v WHERE v.issue_cluster_id = c.id)) AS audited
     FROM issue_clusters c
     WHERE EXISTS (SELECT 1 FROM issue_cluster_reports m
                   WHERE m.issue_cluster_id = c.id AND m.report_id = ANY($1::uuid[]))
       AND NOT EXISTS (SELECT 1 FROM issue_cluster_reports m
                       WHERE m.issue_cluster_id = c.id AND NOT (m.report_id = ANY($1::uuid[])))`,
    [reportIds]);
  return {
    userId,
    reportCount: reportIds.length,
    storageKeys: media.rows.map((m) => m.storage_key),
    deletableClusterIds: clusters.rows.filter((c) => !c.audited).map((c) => c.id),
    auditedClusterIds: clusters.rows.filter((c) => c.audited).map((c) => c.id),
    locationIds: [...new Set(reports.rows.map((r) => r.location_id).filter((id): id is string => id !== null))],
  };
}

export async function applyCleanup(client: pg.PoolClient, plan: CleanupPlan): Promise<{ locations: number }> {
  if (!plan.userId) return { locations: 0 };
  // Review candidates point at clusters without a cascade; the ones for seed
  // reports go with the reports, these are any left on the deleted clusters.
  await client.query(
    'DELETE FROM issue_cluster_review_candidates WHERE issue_cluster_id = ANY($1::uuid[])',
    [plan.deletableClusterIds]);
  await client.query('DELETE FROM users WHERE id = $1', [plan.userId]);
  await client.query('DELETE FROM issue_clusters WHERE id = ANY($1::uuid[])', [plan.deletableClusterIds]);
  const locations = await client.query(
    `DELETE FROM locations l WHERE l.id = ANY($1::uuid[])
       AND NOT EXISTS (SELECT 1 FROM reports r WHERE r.location_id = l.id)
       AND NOT EXISTS (SELECT 1 FROM issue_clusters c WHERE c.anchor_location_id = l.id)`,
    [plan.locationIds]);
  return { locations: locations.rowCount ?? 0 };
}

async function main() {
  const args = process.argv.slice(2);
  const flag = (name: string, fallback: string) => {
    const index = args.indexOf(name);
    return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
  };
  const apply = args.includes('--yes');
  const target = resolveSeedTarget({
    target: flag('--target', 'local'),
    confirm: flag('--confirm', ''),
    databaseUrl: process.env.DATABASE_URL,
    supabaseUrl: process.env.SUPABASE_URL,
    allowlistedRef: process.env.DEMO_SUPABASE_PROJECT_REF,
  });
  if (apply && (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY)) {
    throw new Error('Deleting needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY to remove the photos too');
  }

  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const client = await db.connect();
  let plan: CleanupPlan;
  try {
    await client.query('BEGIN');
    plan = await planCleanup(client, target.seedEmail);
    console.log(`${apply ? 'Deleting' : 'Would delete (dry run, add --yes)'} from ${target.target}` +
      `${target.projectRef ? ` project ${target.projectRef}` : ''}, account ${target.seedEmail}:`);
    console.log(`  reports ${plan.reportCount}, photos ${plan.storageKeys.length}, ` +
      `clusters ${plan.deletableClusterIds.length}, locations up to ${plan.locationIds.length}`);
    if (plan.auditedClusterIds.length) {
      console.log(`  kept: ${plan.auditedClusterIds.length} seed-only clusters with operator audit history ` +
        `(append-only). Reset the demo project to remove them: ${plan.auditedClusterIds.join(', ')}`);
    }
    if (!apply || !plan.userId) {
      await client.query('ROLLBACK');
      return;
    }
    const result = await applyCleanup(client, plan);
    await client.query('COMMIT');
    console.log(`  database: done (${result.locations} locations removed)`);
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
    await db.end();
  }

  const storage = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { autoRefreshToken: false, persistSession: false },
  }).storage.from('reports');
  const failed: string[] = [];
  for (let i = 0; i < plan.storageKeys.length; i += STORAGE_BATCH) {
    const batch = plan.storageKeys.slice(i, i + STORAGE_BATCH);
    const { error } = await storage.remove(batch);
    if (error) failed.push(...batch);
  }
  console.log(failed.length
    ? `  photos: ${failed.length} could not be removed; delete these keys by hand:\n    ${failed.join('\n    ')}`
    : `  photos: ${plan.storageKeys.length} removed`);
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
