/**
 * Where the seed and cleanup scripts are allowed to write. Pure, so the
 * guards are unit-tested (test/seed-targets.test.ts) rather than trusted.
 *
 * - local: everything must be on this machine.
 * - demo: a hosted Supabase project kept only for demos. Its ref must be
 *   allowlisted in DEMO_SUPABASE_PROJECT_REF, repeated with --confirm, and
 *   every URL must belong to that project. Nothing else is accepted, so a
 *   mistyped or production DATABASE_URL fails before any write.
 *
 * Each target has its own seed account; cleanup deletes only that account's
 * data, never anything matched by content.
 */
export type SeedTarget = 'local' | 'demo';

export interface ResolvedTarget {
  target: SeedTarget;
  seedEmail: string;
  projectRef: string | null;
}

export const SEED_EMAILS: Record<SeedTarget, string> = {
  local: 'visual-eval-seed@civicai.test',
  demo: 'demo-seed@civicai.test',
};

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const PROJECT_REF = /^[a-z0-9]{20}$/;

function parse(url: string, what: string): URL {
  try {
    // postgres:// URLs parse fine; only the host and username are read.
    return new URL(url);
  } catch {
    throw new Error(`${what} is not a valid URL`);
  }
}

export function resolveSeedTarget(input: {
  target: string;
  confirm?: string;
  databaseUrl: string | undefined;
  supabaseUrl?: string;
  apiUrl?: string;
  allowlistedRef: string | undefined;
}): ResolvedTarget {
  if (!input.databaseUrl) throw new Error('DATABASE_URL is not set');
  const database = parse(input.databaseUrl, 'DATABASE_URL');

  if (input.target === 'local') {
    const urls: Array<[string, string | undefined]> = [
      ['DATABASE_URL', input.databaseUrl], ['SUPABASE_URL', input.supabaseUrl], ['--api', input.apiUrl],
    ];
    for (const [what, url] of urls) {
      if (url && !LOCAL_HOSTS.has(parse(url, what).hostname)) {
        throw new Error(`--target local needs ${what} on this machine, got ${parse(url, what).hostname}`);
      }
    }
    return { target: 'local', seedEmail: SEED_EMAILS.local, projectRef: null };
  }

  if (input.target === 'demo') {
    const ref = input.allowlistedRef?.trim() ?? '';
    if (!PROJECT_REF.test(ref)) {
      throw new Error('--target demo needs DEMO_SUPABASE_PROJECT_REF set to the demo project ref (20 lowercase letters/digits)');
    }
    if (input.confirm !== ref) {
      throw new Error(`--target demo needs --confirm ${ref} to show which project you mean`);
    }
    const directHost = database.hostname === `db.${ref}.supabase.co`;
    const poolerUser = database.hostname.endsWith('.pooler.supabase.com') &&
      decodeURIComponent(database.username) === `postgres.${ref}`;
    if (!directHost && !poolerUser) {
      throw new Error(`DATABASE_URL does not belong to demo project ${ref}`);
    }
    if (input.supabaseUrl && parse(input.supabaseUrl, 'SUPABASE_URL').origin !== `https://${ref}.supabase.co`) {
      throw new Error(`SUPABASE_URL does not belong to demo project ${ref}`);
    }
    return { target: 'demo', seedEmail: SEED_EMAILS.demo, projectRef: ref };
  }

  throw new Error(`Unknown --target "${input.target}" (use local or demo)`);
}
