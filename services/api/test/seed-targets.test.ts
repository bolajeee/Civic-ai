import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveSeedTarget, SEED_EMAILS } from '../scripts/visual-eval/targets';

const REF = 'abcdefghijklmnopqrst';
const demo = (overrides: Record<string, string | undefined> = {}) => resolveSeedTarget({
  target: 'demo',
  confirm: REF,
  allowlistedRef: REF,
  databaseUrl: `postgresql://postgres:pw@db.${REF}.supabase.co:5432/postgres`,
  supabaseUrl: `https://${REF}.supabase.co`,
  ...overrides,
});

test('local target accepts only this machine', () => {
  const local = resolveSeedTarget({
    target: 'local', databaseUrl: 'postgresql://postgres:postgres@127.0.0.1:54322/postgres',
    supabaseUrl: 'https://127.0.0.1:54321', apiUrl: 'http://localhost:3000', allowlistedRef: undefined,
  });
  assert.equal(local.seedEmail, SEED_EMAILS.local);
  assert.throws(() => resolveSeedTarget({
    target: 'local', databaseUrl: `postgresql://postgres:pw@db.${REF}.supabase.co:5432/postgres`,
    allowlistedRef: undefined,
  }), /DATABASE_URL on this machine/);
  assert.throws(() => resolveSeedTarget({
    target: 'local', databaseUrl: 'postgresql://postgres:postgres@127.0.0.1:54322/postgres',
    apiUrl: 'https://api.example.org', allowlistedRef: undefined,
  }), /--api on this machine/);
});

test('demo target accepts the allowlisted project by direct host or pooler user', () => {
  assert.deepEqual(demo(), { target: 'demo', seedEmail: SEED_EMAILS.demo, projectRef: REF });
  assert.equal(demo({
    databaseUrl: `postgresql://postgres.${REF}:pw@aws-0-eu-west-2.pooler.supabase.com:6543/postgres`,
  }).projectRef, REF);
});

test('demo target refuses anything it cannot tie to the allowlisted project', () => {
  assert.throws(() => demo({ allowlistedRef: undefined }), /DEMO_SUPABASE_PROJECT_REF/);
  assert.throws(() => demo({ allowlistedRef: 'prod' }), /DEMO_SUPABASE_PROJECT_REF/);
  assert.throws(() => demo({ confirm: undefined }), /--confirm abcdefghijklmnopqrst/);
  assert.throws(() => demo({ confirm: 'zzzzzzzzzzzzzzzzzzzz' }), /--confirm/);
  // Another project's database, directly or through the shared pooler host.
  assert.throws(() => demo({ databaseUrl: 'postgresql://postgres:pw@db.zzzzzzzzzzzzzzzzzzzz.supabase.co:5432/postgres' }),
    /DATABASE_URL does not belong/);
  assert.throws(() => demo({ databaseUrl: 'postgresql://postgres.zzzzzzzzzzzzzzzzzzzz:pw@aws-0-eu-west-2.pooler.supabase.com:6543/postgres' }),
    /DATABASE_URL does not belong/);
  // A look-alike host that merely contains the ref.
  assert.throws(() => demo({ databaseUrl: `postgresql://postgres:pw@db.${REF}.supabase.co.evil.example:5432/postgres` }),
    /DATABASE_URL does not belong/);
  assert.throws(() => demo({ supabaseUrl: 'https://zzzzzzzzzzzzzzzzzzzz.supabase.co' }), /SUPABASE_URL does not belong/);
  assert.throws(() => demo({ supabaseUrl: `http://${REF}.supabase.co` }), /SUPABASE_URL does not belong/);
  assert.throws(() => demo({ databaseUrl: undefined }), /DATABASE_URL is not set/);
});

test('unknown targets are refused', () => {
  assert.throws(() => resolveSeedTarget({
    target: 'production', databaseUrl: 'postgresql://x@127.0.0.1/db', allowlistedRef: REF,
  }), /Unknown --target/);
});
