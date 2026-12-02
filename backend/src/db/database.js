import { AsyncLocalStorage } from 'node:async_hooks';
import pg from 'pg';
import { env } from '../config/env.js';

const { Pool } = pg;

const pool = new Pool({
  connectionString: env.DATABASE_URL,
  max: 20,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
  ...(env.DATABASE_SSL ? { ssl: { rejectUnauthorized: false } } : {}),
});

const contextStorage = new AsyncLocalStorage();

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/i;
const BOOLEAN_COLUMNS = new Set([
  'is_active',
  'is_default',
  'ai_enabled',
  'ai_auto_send',
  'ai_handover',
  'ai_resolved',
  'pinned',
  'cancel_at_period_end',
]);

function identifier(name) {
  if (!IDENTIFIER.test(name)) throw new Error(`Invalid SQL identifier: ${name}`);
  return `"${name}"`;
}

function coerce(column, value) {
  if (!BOOLEAN_COLUMNS.has(column)) return value;
  if (value === 1 || value === '1' || value === 'true' || value === true) return true;
  if (value === 0 || value === '0' || value === 'false' || value === false) return false;
  return value;
}

function splitTopLevel(input) {
  const parts = [];
  let depth = 0;
  let current = '';
  for (const char of input) {
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (char === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function relationJoin(table, alias, hint, params) {
  const target = identifier(alias);
  if (hint === 'fk_conv_assignee' || (alias === 'users' && table === 'conversations' && hint)) {
    return `LEFT JOIN ${identifier('users')} AS ${target} ON t.assignee_id = ${target}.${identifier('id')}`;
  }
  if (alias === 'users') {
    const userColumns = {
      channels: 'connected_by',
      conversations: 'assignee_id',
      messages: 'sender_id',
      notes: 'user_id',
    };
    const column = userColumns[table] ?? 'user_id';
    return `LEFT JOIN ${identifier('users')} AS ${target} ON t.${identifier(column)} = ${target}.${identifier('id')}`;
  }
  if (alias === 'channels') {
    return `LEFT JOIN ${identifier('channels')} AS ${target} ON t.channel_id = ${target}.${identifier('id')}`;
  }
  if (alias === 'conversations') {
    return `LEFT JOIN ${identifier('conversations')} AS ${target} ON t.conversation_id = ${target}.${identifier('id')}`;
  }
  throw new Error(`Unsupported embedded relation: ${alias}`);
}

function parseColumns(columns, table) {
  const specs = splitTopLevel(String(columns || '*'));
  const base = [];
  const relations = [];
  for (const spec of specs) {
    if (spec === '*') {
      base.push('t.*');
      continue;
    }
    const match = spec.match(/^([a-z_][a-z0-9_]*)(?:!([a-z_][a-z0-9_]*))?\((.+)\)$/i);
    if (!match) {
      base.push(`t.${identifier(spec)}`);
      continue;
    }
    const [, relation, hint, fieldsRaw] = match;
    const fields = splitTopLevel(fieldsRaw).map(identifier);
    const alias = identifier(relation);
    const object = fields
      .flatMap((field) => [`'${field.slice(1, -1)}'`, `${alias}.${field}`])
      .join(', ');
    relations.push({
      join: relationJoin(table, relation, hint),
      select: `CASE WHEN ${alias}.${identifier('id')} IS NULL THEN NULL ELSE jsonb_build_object(${object}) END AS ${alias}`,
    });
  }
  return {
    select: [...base, ...relations.map((relation) => relation.select)].join(', '),
    joins: relations.map((relation) => relation.join).join(' '),
  };
}

function resolveColumn(column) {
  const parts = String(column).split('.');
  if (parts.length === 2) return { prefix: parts[0], column: parts[1] };
  return { prefix: 't', column: parts[0] };
}

function pushComparison(column, operator, value, params) {
  const { prefix, column: name } = resolveColumn(column);
  const left = `${identifier(prefix)}.${identifier(name)}`;
  if (operator === 'is') {
    if (value === null || value === 'null') return `${left} IS NULL`;
    return `${left} IS NOT NULL`;
  }
  if (operator === 'neq') {
    params.push(coerce(name, value));
    return `${left} <> $${params.length}`;
  }
  if (operator === 'like' || operator === 'ilike') {
    params.push(value);
    return `${left} ${operator.toUpperCase()} $${params.length}`;
  }
  params.push(coerce(column, value));
  const sqlOperator = { eq: '=', gt: '>', gte: '>=', lt: '<', lte: '<=' }[operator] ?? '=';
  return `${left} ${sqlOperator} $${params.length}`;
}

function parseClause(clause, params) {
  const trimmed = String(clause).trim();
  const andMatch = trimmed.match(/^and\((.+)\)$/i);
  if (andMatch) {
    return `(${splitTopLevel(andMatch[1]).map((part) => parseClause(part, params)).join(' AND ')})`;
  }
  const orMatch = trimmed.match(/^or\((.+)\)$/i);
  if (orMatch) {
    return `(${splitTopLevel(orMatch[1]).map((part) => parseClause(part, params)).join(' OR ')})`;
  }
  const match = trimmed.match(/^([a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)?)\.(is|eq|neq|gt|gte|lt|lte|like|ilike)\.(.+)$/i);
  if (!match) throw new Error(`Invalid filter clause: ${clause}`);
  return pushComparison(match[1], match[2], match[3], params);
}

function buildWhere(filters, options, params) {
  const clauses = [];
  for (const [column, value] of Object.entries(filters ?? {})) {
    const { prefix, column: name } = resolveColumn(column);
    if (value === null) clauses.push(`${identifier(prefix)}.${identifier(name)} IS NULL`);
    else if (Array.isArray(value)) {
      params.push(value.map((item) => coerce(name, item)));
      clauses.push(`${identifier(prefix)}.${identifier(name)} = ANY($${params.length})`);
    } else clauses.push(pushComparison(column, 'eq', value, params));
  }
  for (const [column, values] of Object.entries(options?.in ?? {})) {
    const { prefix, column: name } = resolveColumn(column);
    params.push(values.map((item) => coerce(name, item)));
    clauses.push(`${identifier(prefix)}.${identifier(name)} = ANY($${params.length})`);
  }
  for (const [column, value] of Object.entries(options?.ilike ?? {})) {
    clauses.push(pushComparison(column, 'ilike', value, params));
  }
  for (const operator of ['gt', 'gte', 'lt', 'lte']) {
    for (const [column, value] of Object.entries(options?.[operator] ?? {})) {
      clauses.push(pushComparison(column, operator, value, params));
    }
  }
  if (options?.or) {
    const orClauses = splitTopLevel(String(options.or)).map((clause) => parseClause(clause, params));
    if (orClauses.length) clauses.push(`(${orClauses.join(' OR ')})`);
  }
  for (const clause of options?.and ?? []) {
    clauses.push(parseClause(clause, params));
  }
  for (const [column, operator, value] of options?.not ?? []) {
    clauses.push(`NOT (${pushComparison(column, operator, value, params)})`);
  }
  return clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
}

function buildOrder(order) {
  if (!order?.length) return '';
  const parts = order.map((item) => {
    const direction = item.ascending === false ? 'DESC' : 'ASC';
    const nulls = item.nullsFirst === true ? ' NULLS FIRST' : item.nullsFirst === false ? ' NULLS LAST' : '';
    return `t.${identifier(item.column)} ${direction}${nulls}`;
  });
  return `ORDER BY ${parts.join(', ')}`;
}

export async function query(text, params = []) {
  const client = contextStorage.getStore()?.client;
  return client ? client.query(text, params) : pool.query(text, params);
}

export async function queryOne(text, params = []) {
  const result = await query(text, params);
  return result.rows[0] ?? null;
}

export async function queryAll(text, params = []) {
  const result = await query(text, params);
  return result.rows;
}

export async function withTransaction(callback) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await contextStorage.run({ kind: 'transaction', client }, () => callback(client));
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export function getDbContext() {
  return contextStorage.getStore() ?? { kind: 'admin' };
}

export function withDbContext(context, callback) {
  return contextStorage.run(context ?? { kind: 'admin' }, callback);
}

export function createUserDbContext(accessToken) {
  return { kind: 'user', accessToken };
}

export function createApiKeyDbContext(apiKeyHash) {
  return { kind: 'apiKey', apiKeyHash };
}

export function getAdminDb() {
  return { kind: 'admin' };
}

export const getDb = getDbContext;

export async function selectRows(table, columns = '*', filters = {}, options = {}) {
  identifier(table);
  const { select, joins } = parseColumns(columns, table);
  const params = [];
  const where = buildWhere(filters, options, params);
  const order = buildOrder(options.order);
  const limit = options.limit != null ? `LIMIT ${Number(options.limit)}` : '';
  const offset = options.offset != null ? `OFFSET ${Number(options.offset)}` : '';
  const sql = `SELECT ${select} FROM ${identifier(table)} AS t ${joins} ${where} ${order} ${limit} ${offset}`;
  const { rows } = await query(sql, params);
  return rows;
}

export async function selectAllRows(table, columns = '*', filters = {}, options = {}) {
  const pageSize = 500;
  const rows = [];
  for (let offset = 0; ; offset += pageSize) {
    const page = await selectRows(table, columns, filters, { ...options, limit: pageSize, offset });
    rows.push(...page);
    if (page.length < pageSize) return rows;
  }
}

export async function selectOne(table, columns = '*', filters = {}) {
  const rows = await selectRows(table, columns, filters, { limit: 1 });
  return rows[0] ?? null;
}

function insertSql(table, values) {
  const rows = Array.isArray(values) ? values : [values];
  if (!rows.length) throw new Error('insertRow requires at least one row');
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  const placeholders = rows
    .map((_, rowIndex) =>
      `(${columns.map((__, columnIndex) => `$${rowIndex * columns.length + columnIndex + 1}`).join(', ')})`,
    )
    .join(', ');
  return {
    sql: `INSERT INTO ${identifier(table)} (${columns.map(identifier).join(', ')}) VALUES ${placeholders} RETURNING *`,
    params: rows.flatMap((row) => columns.map((column) => coerce(column, row[column]))),
  };
}

export async function insertRow(table, values, columns = '*') {
  const { sql, params } = insertSql(table, values);
  const { rows } = await query(sql, params);
  return Array.isArray(values) ? rows : (rows[0] ?? null);
}

export async function updateRows(table, values, filters = {}, columns = '*') {
  identifier(table);
  const entries = Object.entries(values).filter(([, value]) => value !== undefined);
  if (!entries.length) {
    const { rows } = await query(`SELECT * FROM ${identifier(table)} AS t ${buildWhere(filters, {}, [])}`);
    return rows;
  }
  const params = [];
  const sets = entries.map(([column, value]) => {
    params.push(coerce(column, value));
    return `${identifier(column)} = $${params.length}`;
  });
  const where = buildWhere(filters, {}, params);
  const returning = columns === '*' ? '*' : columns.split(',').map((column) => `t.${identifier(column.trim())}`).join(', ');
  const { rows } = await query(
    `UPDATE ${identifier(table)} AS t SET ${sets.join(', ')} ${where} RETURNING ${returning}`,
    params,
  );
  return rows;
}

export async function deleteRows(table, filters = {}) {
  identifier(table);
  const params = [];
  const where = buildWhere(filters, {}, params);
  const { rows } = await query(`DELETE FROM ${identifier(table)} AS t ${where} RETURNING t.*`, params);
  return rows;
}

export async function upsertRow(table, values, onConflict, columns = '*') {
  const { sql, params } = insertSql(table, values);
  const conflictColumns = String(onConflict).split(',').map((column) => identifier(column.trim()));
  const allColumns = Array.isArray(values) ? Object.keys(values[0]) : Object.keys(values);
  const updates = allColumns
    .filter((column) => !conflictColumns.includes(identifier(column)))
    .map((column) => `${identifier(column)} = EXCLUDED.${identifier(column)}`);
  const suffix = updates.length
    ? `ON CONFLICT (${conflictColumns.join(', ')}) DO UPDATE SET ${updates.join(', ')}`
    : `ON CONFLICT (${conflictColumns.join(', ')}) DO NOTHING`;
  const { rows } = await query(`${sql.replace('RETURNING *', '')} ${suffix} RETURNING *`, params);
  return rows[0] ?? null;
}

export async function callRpc(name, parameters = {}) {
  identifier(name);
  const entries = Object.entries(parameters).filter(([, value]) => value !== undefined);
  const named = entries.map(([key], index) => `${identifier(key)} => $${index + 1}`);
  const values = entries.map(([, value]) => value);
  const { rows } = await query(
    `SELECT * FROM public.${identifier(name)}(${named.join(', ')})`,
    values,
  );
  if (!rows.length) return null;
  const keys = Object.keys(rows[0]);
  if (keys.length === 1) return rows[0][keys[0]];
  return rows.length === 1 ? rows[0] : rows;
}

export async function pingDatabase() {
  const startedAt = Date.now();
  await query('SELECT 1');
  return Date.now() - startedAt;
}

export async function closeDatabase() {
  await pool.end();
}

