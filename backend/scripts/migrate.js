/**
 * Apply the self-hosted PostgreSQL schema and functions with the pg driver.
 * `npm run db:migrate` is idempotent; `--fresh` first drops the app tables.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { env, BACKEND_ROOT } from '../src/config/env.js';

const schemaPath = path.join(BACKEND_ROOT, 'src', 'db', 'schema.sql');
const functionsPath = path.join(BACKEND_ROOT, 'src', 'db', 'functions.sql');

const REQUIRED_TABLES = [
  'webhook_deliveries',
  'webhook_endpoints',
  'api_keys',
  'refresh_tokens',
  'subscriptions',
  'unanswered_questions',
  'message_feedback',
  'notes',
  'messages',
  'conversations',
  'social_accounts',
  'channels',
  'faqs',
  'workspace_members',
  'workspaces',
  'system_settings',
  'users',
];

const REQUIRED_FUNCTIONS = [
  'bootstrap_workspace',
  'join_workspace',
  'increment_subscription_usage',
  'record_faq_match',
  'record_faq_miss',
  'record_unanswered_question',
  'resolve_api_key',
  'lookup_widget_channel',
  'poll_widget_messages',
  'record_inbound_message',
  'increment_conversation_ai_messages',
  'save_meta_settings',
  'queue_webhook_event',
];

const checkOnly = process.argv.includes('--check');
const fresh = process.argv.includes('--fresh');

async function loadSqlFiles() {
  for (const file of [schemaPath, functionsPath]) {
    try {
      await fs.access(file);
    } catch {
      throw new Error(`Missing SQL file: ${path.relative(BACKEND_ROOT, file)}`);
    }
  }
  return Promise.all([fs.readFile(schemaPath, 'utf8'), fs.readFile(functionsPath, 'utf8')]);
}

function validateSql(schemaSql, functionsSql) {
  const tables = new Set([
    ...schemaSql.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?"?([a-z_][a-z0-9_]*)"?/gi),
  ].map((match) => match[1]));
  const functions = new Set([
    ...functionsSql.matchAll(/CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+(?:public\.)?"?([a-z_][a-z0-9_]*)"?/gi),
  ].map((match) => match[1]));

  const missingTables = REQUIRED_TABLES.filter((table) => !tables.has(table));
  const missingFunctions = REQUIRED_FUNCTIONS.filter((name) => !functions.has(name));
  if (missingTables.length || missingFunctions.length) {
    throw new Error(
      `SQL validation failed; missing tables: ${missingTables.join(', ') || 'none'}; ` +
        `missing functions: ${missingFunctions.join(', ') || 'none'}.`,
    );
  }
  return { tableCount: tables.size, functionCount: functions.size };
}

async function main() {
  const [schemaSql, functionsSql] = await loadSqlFiles();
  const { tableCount, functionCount } = validateSql(schemaSql, functionsSql);

  if (checkOnly) {
    console.log(
      `Schema validation passed: ${tableCount} tables in schema.sql, ${functionCount} functions in functions.sql ` +
        `(${REQUIRED_TABLES.length} tables and ${REQUIRED_FUNCTIONS.length} functions required).`,
    );
    return;
  }

  const { default: pg } = await import('pg');
  const client = new pg.Client({
    connectionString: env.DATABASE_URL,
    ...(env.DATABASE_SSL ? { ssl: { rejectUnauthorized: false } } : {}),
  });

  try {
    await client.connect();

    if (fresh) {
      await client.query('DROP VIEW IF EXISTS public.vw_conversation_metrics CASCADE');
      for (const table of REQUIRED_TABLES) {
        await client.query(`DROP TABLE IF EXISTS public.${table} CASCADE`);
      }
      console.log(`Dropped the metrics view and ${REQUIRED_TABLES.length} app tables (--fresh).`);
    }

    await client.query(schemaSql);
    await client.query(functionsSql);
    console.log('Applied schema.sql then functions.sql.');

    const { rows } = await client.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
    );
    const present = new Set(rows.map((row) => row.table_name));
    const missing = REQUIRED_TABLES.filter((table) => !present.has(table));
    if (missing.length) {
      throw new Error(`Migration verification failed; missing tables: ${missing.join(', ')}.`);
    }
    console.log(`Verified ${present.size} public tables (${REQUIRED_TABLES.length} required tables present).`);
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(`\nMigration failed: ${error.message}\n`);
  process.exitCode = 1;
});
