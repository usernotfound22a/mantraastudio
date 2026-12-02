/**
 * Environment doctor: `npm run check`
 * Verifies that .env parses and the self-hosted PostgreSQL server is reachable.
 * Run this whenever something is not working - it prints the exact fix.
 */
import { env, logConfigWarnings, BACKEND_ROOT } from '../src/config/env.js';
import { getAdminDb, pingDatabase, queryAll, withDbContext } from '../src/db/database.js';
import { isMetaConfigured, loadMetaSettings } from '../src/services/meta-settings.service.js';

const REQUIRED_TABLES = [
  'users',
  'workspaces',
  'workspace_members',
  'channels',
  'conversations',
  'messages',
  'notes',
  'faqs',
  'subscriptions',
  'system_settings',
  'api_keys',
  'webhook_endpoints',
  'webhook_deliveries',
  'refresh_tokens',
];

const ok = (message) => console.log(`  [ok]   ${message}`);
const bad = (message) => console.log(`  [FAIL] ${message}`);
const warn = (message) => console.log(`  [warn] ${message}`);

async function main() {
  console.log(`\nSocialHub backend check (${BACKEND_ROOT})\n`);

  ok(`Node ${process.version}`);
  ok(`NODE_ENV=${env.NODE_ENV}, PORT=${env.PORT}`);
  ok(`CORS origins: ${env.CORS_ORIGINS.join(', ')}`);

  let databaseUrl;
  try {
    databaseUrl = new URL(env.DATABASE_URL);
    if (!['postgres:', 'postgresql:'].includes(databaseUrl.protocol)) {
      throw new Error('protocol must be postgres: or postgresql:');
    }
    ok(`DATABASE_URL points to ${databaseUrl.hostname}${databaseUrl.pathname}`);
  } catch (error) {
    bad(`DATABASE_URL is invalid: ${error.message}`);
    console.log('         -> set DATABASE_URL, start `docker compose up -d`, run `npm run db:migrate`.');
    process.exit(1);
  }

  try {
    const latency = await pingDatabase();
    ok(`PostgreSQL reachable (${latency}ms)`);
  } catch (error) {
    bad(`PostgreSQL not reachable: ${error.message}`);
    console.log('         -> set DATABASE_URL, start `docker compose up -d`, run `npm run db:migrate`.');
    process.exit(1);
  }

  await withDbContext(getAdminDb(), async () => {
    await loadMetaSettings();
    for (const warning of logConfigWarnings({ metaConfigured: isMetaConfigured() })) warn(warning);

    const rows = await queryAll('SELECT table_name FROM information_schema.tables WHERE table_schema = $1', [
      'public',
    ]);
    const present = new Set(rows.map((row) => row.table_name));
    const missing = REQUIRED_TABLES.filter((table) => !present.has(table));
    if (missing.length) {
      bad(`Missing tables: ${missing.join(', ')}`);
      console.log('         -> run `npm run db:migrate`.');
    } else {
      ok(`All ${REQUIRED_TABLES.length} required tables present`);
    }
  });
  console.log('\nDone.\n');
}

main().catch((error) => {
  console.error(`\nUnexpected error: ${error.message}\n`);
  process.exit(1);
});
