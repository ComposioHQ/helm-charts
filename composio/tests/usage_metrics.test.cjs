// Run with Node 22+, pg on NODE_PATH and USAGE_TEST_DATABASE_URL pointing to
// a local PostgreSQL server that permits creation of a disposable database.
const assert = require('node:assert/strict')
const { execFile } = require('node:child_process')
const { readFileSync } = require('node:fs')
const { createServer } = require('node:http')
const { join } = require('node:path')
const { test } = require('node:test')
const { promisify } = require('node:util')
const { Client } = require('pg')

const script = readFileSync(join(__dirname, '../scripts/usage-metrics.cjs'), 'utf8')
const fixture = `
  CREATE SCHEMA self_hosted;
  CREATE TABLE self_hosted.tool_execution_logs_self_hosted (
    "projectId" text, "userId" text, "entityId" text, provider text,
    "createdAt" timestamp, "errorRequest" text, deleted boolean DEFAULT false
  );
  CREATE TABLE public.connected_accounts (
    "projectId" text, "userId" text, status text, "statusReason" text,
    "createdAt" timestamp, "updatedAt" timestamp, enabled boolean DEFAULT true, deleted boolean DEFAULT false
  );
`

test('daily report sends only aggregate metrics and fails closed on errors', async (t) => {
  const url = new URL(process.env.USAGE_TEST_DATABASE_URL)
  const admin = new Client({ connectionString: url.href })
  await admin.connect()
  const name = 'usage_test_' + crypto.randomUUID().replaceAll('-', '')
  await admin.query('CREATE DATABASE ' + name)
  url.pathname = '/' + name
  const db = new Client({ connectionString: url.href })
  const requests = []
  let status = 204
  let headers = {}
  const sdk = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push({ method: req.method, path: req.url, body: JSON.parse(body) })
    res.writeHead(status, headers).end('private SDK error')
  })
  t.after(async () => {
    sdk.close()
    await db.end()
    await admin.query('DROP DATABASE ' + name)
    await admin.end()
  })
  await db.connect()
  await db.query(fixture)
  await new Promise(resolve => sdk.listen(0, '127.0.0.1', resolve))
  const run = () => promisify(execFile)(process.execPath, ['-e', script], {
    env: {
      NODE_PATH: process.env.NODE_PATH,
      DATABASE_URL: url.href,
      REPLICATED_SDK_URL: 'http://127.0.0.1:' + sdk.address().port,
    },
  })
  const report_date = new Date(Date.now() - 86400000).toISOString().slice(0, 10)
  const expected = {
    report_date, tool_calls_success_1d: 3, tool_calls_failed_1d: 1,
    active_users_1d: 3, active_users_7d: 4, active_users_30d: 5, onboarded_users: 2,
    calls_per_user_p50_7d: 1.5, calls_per_user_p90_7d: 3.4,
    active_connections: 3, new_connections_1d: 2, expired_connections_1d: 1, active_toolkits_30d: 3,
  }
  await run()
  const zeros = Object.fromEntries(Object.keys(expected).map(key => [key, 0]))
  assert.deepEqual(requests.pop().body, { data: { ...zeros, report_date } })

  await db.query(`
    SET TIME ZONE 'UTC';
    INSERT INTO self_hosted.tool_execution_logs_self_hosted VALUES
      ('a','u',NULL,'mail',current_date - 1,NULL,false),
      ('a','u',NULL,'mail',current_date - interval '1 ms','private error',false),
      ('b','u',NULL,'chat',current_date - 1,NULL,false),
      ('a',NULL,'v','mail',current_date - 1,NULL,false),
      ('a','v',NULL,'mail',current_date - 3,NULL,false),
      ('a','u',NULL,'mail',current_date - 4,NULL,false),
      ('a','u',NULL,'mail',current_date - 7,NULL,false),
      ('a','x',NULL,'mail',current_date - 7,NULL,false),
      ('a','y',NULL,'docs',current_date - 30,NULL,false),
      ('a','z',NULL,'old',current_date - 31,NULL,false),
      ('a','z',NULL,'recent',current_date,NULL,false),
      ('a','z',NULL,'removed',current_date - 1,NULL,true);
    INSERT INTO public.connected_accounts VALUES
      ('a','u','ACTIVE',NULL,current_date - 1,current_date - 1,true,false),
      ('a','u','ACTIVE',NULL,current_date - 2,current_date - 1,true,false),
      ('b','u','ACTIVE',NULL,current_date - 3,current_date - 1,true,false),
      ('a','v','ACTIVE',NULL,current_date - 3,current_date - 1,false,false),
      ('a','w','ACTIVE',NULL,current_date - 1,current_date - 1,true,true),
      ('a','x','EXPIRED','Access revoked; Details: private',current_date - 5,current_date - 1,true,false),
      ('a','y','EXPIRED','Connection expired before authorization was started',current_date - 1,current_date - 1,true,false),
      ('a','z','EXPIRED','Max auth failures reached',current_date - 4,current_date,true,false);
  `)
  assert.deepEqual(await run(), { stdout: '', stderr: '' })
  assert.deepEqual(requests.pop(), { method: 'PATCH', path: '/api/v1/app/custom-metrics', body: { data: expected } })
  const failed = stage => assert.rejects(run(), {
    code: 1, stdout: '', stderr: 'Daily usage report failed during ' + stage + '\n',
  })
  status = 503
  await failed('SDK submission')
  status = 200
  headers = { 'X-Replicated-Rate-Limited': 'true' }
  await failed('SDK submission')
  headers = { 'X-Replicated-Served-From-Cache': 'true' }
  await failed('SDK submission')
  status = 307
  headers = { Location: '/redirect' }
  await failed('SDK submission')
  assert.equal(requests.length, 4)
  await db.query('DROP TABLE public.connected_accounts')
  await failed('collection')
  assert.equal(requests.length, 4)
})
