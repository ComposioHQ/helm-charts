// Runs once in the Apollo DB init image. Only the aggregate row leaves Postgres.
const { Client } = require('pg')

// Prisma's createdAt / updatedAt columns store UTC timestamps without a time zone.
// Grouping sets let PostgreSQL count both user pairs and toolkits in one log scan.
const query = `
  WITH bounds AS (
    SELECT date_trunc('day', now() AT TIME ZONE 'UTC') AS cutoff
  ), activity AS (
    SELECT
      grouping(provider) = 1 AS is_user,
      count(*) FILTER (WHERE "createdAt" >= cutoff - interval '7 days') AS calls_7d,
      count(*) FILTER (WHERE "createdAt" >= cutoff - interval '1 day'
                       AND "errorRequest" IS NULL) AS successes,
      count(*) FILTER (WHERE "createdAt" >= cutoff - interval '1 day'
                       AND "errorRequest" IS NOT NULL) AS failures
    FROM self_hosted.tool_execution_logs_self_hosted CROSS JOIN bounds
    WHERE NOT deleted AND "createdAt" >= cutoff - interval '30 days' AND "createdAt" < cutoff
    GROUP BY GROUPING SETS (("projectId", coalesce("userId", "entityId", 'default')), (provider))
  ), usage AS (
    SELECT
      coalesce(sum(successes) FILTER (WHERE is_user), 0) AS tool_calls_success_1d,
      coalesce(sum(failures) FILTER (WHERE is_user), 0) AS tool_calls_failed_1d,
      count(*) FILTER (WHERE is_user AND successes + failures > 0) AS active_users_1d,
      count(*) FILTER (WHERE is_user AND calls_7d > 0) AS active_users_7d,
      count(*) FILTER (WHERE is_user) AS active_users_30d,
      round(coalesce(percentile_cont(0.5) WITHIN GROUP (ORDER BY calls_7d)
        FILTER (WHERE is_user AND calls_7d > 0), 0)::numeric, 1) AS calls_per_user_p50_7d,
      round(coalesce(percentile_cont(0.9) WITHIN GROUP (ORDER BY calls_7d)
        FILTER (WHERE is_user AND calls_7d > 0), 0)::numeric, 1) AS calls_per_user_p90_7d,
      count(*) FILTER (WHERE NOT is_user) AS active_toolkits_30d
    FROM activity
  ), connections AS (
    SELECT
      count(DISTINCT ("projectId", "userId")) FILTER (WHERE status = 'ACTIVE' AND enabled) AS onboarded_users,
      count(*) FILTER (WHERE status = 'ACTIVE' AND enabled) AS active_connections,
      count(*) FILTER (WHERE "createdAt" >= cutoff - interval '1 day' AND "createdAt" < cutoff) AS new_connections_1d,
      -- Current state only. Match Apollo's refresh failures, excluding abandoned sign-ins.
      count(*) FILTER (
        WHERE status = 'EXPIRED' AND "updatedAt" >= cutoff - interval '1 day' AND "updatedAt" < cutoff
          AND ("statusReason" LIKE 'Access revoked; Details: %'
            OR "statusReason" LIKE 'Credential refresh failing persistently, unable to establish liveness; Details: %'
            OR "statusReason" LIKE 'Permanent auth error during token refresh%'
            OR "statusReason" LIKE 'Max auth failures reached%')
      ) AS expired_connections_1d
    FROM public.connected_accounts CROSS JOIN bounds
    WHERE deleted IS NOT TRUE
  )
  SELECT to_char(cutoff - interval '1 day', 'YYYY-MM-DD') AS report_date, usage.*, connections.*
  FROM bounds CROSS JOIN usage CROSS JOIN connections
`

async function collect() {
  const url = new URL(process.env.DATABASE_URL)
  const params = url.searchParams
  // Prisma calls the server CA sslcert. node-postgres uses sslrootcert for it.
  if (params.has('sslcert') && !params.has('sslkey') && !params.has('sslrootcert')) {
    params.set('sslrootcert', params.get('sslcert'))
    params.delete('sslcert')
  }
  if (params.get('sslaccept') === 'strict') params.set('sslmode', 'verify-full')
  const db = new Client({
    connectionString: url.toString(),
    connectionTimeoutMillis: 10000,
    statement_timeout: 120000,
    options: '-c default_transaction_read_only=on',
  })
  try {
    await db.connect()
    const { rows } = await db.query(query)
    return rows[0]
  } finally {
    await db.end()
  }
}

// Explicit allowlist: never serialize the database row or pass through text fields.
function payload(row) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(row.report_date)) throw new Error()
  const data = { report_date: row.report_date }
  for (const key of [
    'tool_calls_success_1d', 'tool_calls_failed_1d',
    'active_users_1d', 'active_users_7d', 'active_users_30d', 'onboarded_users',
    'calls_per_user_p50_7d', 'calls_per_user_p90_7d',
    'active_connections', 'new_connections_1d', 'expired_connections_1d', 'active_toolkits_30d',
  ]) {
    // pg returns bigint and numeric aggregates as strings.
    const value = Number(row[key])
    if (row[key] == null || !Number.isFinite(value) || value < 0) throw new Error()
    data[key] = value
  }
  return { data }
}

async function send(body) {
  const response = await fetch(new URL('/api/v1/app/custom-metrics', process.env.REPLICATED_SDK_URL), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  })
  if (!response.ok || response.headers.get('X-Replicated-Rate-Limited') === 'true' ||
      response.headers.get('X-Replicated-Served-From-Cache') === 'true') {
    throw new Error()
  }
}

async function report() {
  let stage = 'collection'
  try {
    const body = JSON.stringify(payload(await collect()))
    stage = 'SDK submission'
    await send(body)
  } catch {
    // Never log database errors, SDK responses or the report itself.
    console.error('Daily usage report failed during ' + stage)
    process.exitCode = 1
  }
}

report()
