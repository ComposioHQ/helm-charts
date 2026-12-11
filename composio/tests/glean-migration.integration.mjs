// Run with Bun against a disposable PostgreSQL server, using a login with CREATEDB and CREATEROLE.
import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { SQL } from "bun";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { migrate } from "../files/glean-migration.mjs";

const serverUrl = new URL(process.env.GLEAN_TEST_POSTGRES_URL);
const admin = new SQL(serverUrl.href);
const dbName = "glean_test_" + randomUUID().replaceAll("-", "");
const testUrl = new URL("/" + dbName, serverUrl);
const db = new SQL(testUrl.href);
const secret = "fixture-signing-secret";
const fingerprint = createHash("sha256").update(secret).digest();
const hash = createHmac("sha256", fingerprint).update("fixture-active-key").digest("hex");
let api, env, snapshot;

beforeAll(async () => {
  await admin.unsafe("CREATE DATABASE " + dbName);
  await db.unsafe(`
    CREATE SCHEMA self_hosted;
    CREATE TABLE orgs (id text PRIMARY KEY, "nanoId" text UNIQUE, name text, plan text DEFAULT 'HOBBY', deleted boolean DEFAULT false, "createdAt" timestamp DEFAULT now(), "updatedAt" timestamp);
    CREATE TABLE projects (id text PRIMARY KEY, "nanoId" text UNIQUE, "orgId" text REFERENCES orgs, name text, deleted boolean DEFAULT false,
      "updatedAt" timestamp, email text, "webhookVersion" text DEFAULT 'V2', "webhookURL" text, "eventWebhookURL" text, "triggersEnabled" boolean DEFAULT true, type text DEFAULT 'DEVELOPER', config jsonb DEFAULT '{}');
    CREATE TABLE users (id text PRIMARY KEY, email text, "deletedAt" timestamp);
    CREATE TABLE user_org_mapping (id text PRIMARY KEY, "orgId" text REFERENCES orgs, "userId" text REFERENCES users, role text DEFAULT 'ADMIN', "deletedAt" timestamp, "updatedAt" timestamp);
    CREATE TABLE project_api_keys (id text PRIMARY KEY, "projectId" text REFERENCES projects, "orgMemberId" text REFERENCES users, "hashedKey" text, "updatedAt" timestamp, deleted boolean DEFAULT false, "deletedAt" timestamp);
    CREATE TABLE self_hosted.recoverable_project_api_keys (id text PRIMARY KEY, "apiKeyId" text REFERENCES project_api_keys ON DELETE CASCADE);
    CREATE TABLE auth_configs ("projectId" text REFERENCES projects, deleted boolean DEFAULT false, id text PRIMARY KEY DEFAULT gen_random_uuid()::text, enabled boolean DEFAULT true, "updatedAt" timestamp);
    CREATE TABLE connected_accounts ("projectId" text REFERENCES projects, deleted boolean DEFAULT false, "authConfigId" text REFERENCES auth_configs(id) ON DELETE CASCADE, enabled boolean DEFAULT true, "updatedAt" timestamp, id text PRIMARY KEY DEFAULT gen_random_uuid()::text);
    CREATE TABLE mcp_servers ("clientId" text REFERENCES projects, id text PRIMARY KEY DEFAULT gen_random_uuid()::text);
    CREATE TABLE org_api_keys ("userOrgMappingId" text REFERENCES user_org_mapping, "deletedAt" timestamp, "updatedAt" timestamp, id text PRIMARY KEY DEFAULT gen_random_uuid()::text);
  `).simple();
  api = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    if (req.method !== "GET" || new URL(req.url).pathname !== "/api/v3/self_hosted/tenancy" ||
        req.headers.get("x-composio-admin-token") !== "fixture-admin") return new Response(null, { status: 403 });
    return Response.json({ structure: snapshot });
  } });
  env = { MIGRATION_MODE: "dry-run", DATABASE_URL: testUrl.href, APOLLO_URL: api.url,
    ADMIN_TOKEN: "fixture-admin", SIGNING_SECRET: secret, DEPLOYED_PROJECT_KEY: "fixture-active-key" };
});

afterAll(async () => {
  api?.stop(true);
  await db.close();
  await admin.unsafe("DROP DATABASE IF EXISTS " + dbName);
  await admin.close();
});

const counts = total => ({ total, valid: total, invalid: 0 });
function project(id, configs, keys) {
  return { project_id: id, keys, decryption_counts: { auth_configs: counts(configs), connected_accounts: counts(0) } };
}
beforeEach(async () => {
  await db.unsafe(`
    TRUNCATE orgs, users CASCADE;
    INSERT INTO orgs(id,"nanoId",name) VALUES ('o1','ok_live','admin_workspace'),('o2','ok_duplicate','admin@glean.com_workspace');
    INSERT INTO projects(id,"nanoId","orgId",name) VALUES
      ('p1','pr_live','o1','admin_workspace_first_project'),('p2','pr_duplicate','o2','admin@glean.com_workspace_first_project');
    INSERT INTO users(id,email) VALUES ('u1','admin@localhost'),('u2','admin@glean.com@test-composio.dev');
    INSERT INTO user_org_mapping(id,"orgId","userId") VALUES ('m1','o1','u1'),('m2','o2','u2');
    INSERT INTO auth_configs("projectId") VALUES ('p1');
  `).simple();
  await db`INSERT INTO project_api_keys(id,"projectId","orgMemberId","hashedKey") VALUES ('k1','p1','u1',${hash})`;
  snapshot = { keys: { org_api_key_encryption_key_fingerprint: fingerprint.toString("hex") }, organisations: [
    { org_id: "ok_live", projects: [project("pr_live", 1, [{ key_id: "k1", key_hash: hash, is_hash_valid: true, is_encrypted_key_valid: false }])] },
    { org_id: "ok_duplicate", projects: [project("pr_duplicate", 0, [])] },
  ] };
});

const apply = () => migrate({ ...env, MIGRATION_MODE: "apply" });
const applyWithLegacyDigest = digest => migrate({ ...env, MIGRATION_MODE: "apply", EXPECTED_PLAN: digest });
const singleOrg = (overrides = {}) => migrate({ ...env, MIGRATION_STRATEGY: "keep-org-by-key", ...overrides });
async function addAlternateKey() {
  const alternateHash = createHmac("sha256", fingerprint).update("fixture-alternate-key").digest("hex");
  await db`INSERT INTO project_api_keys(id,"projectId","orgMemberId","hashedKey") VALUES ('k2','p2','u2',${alternateHash})`;
  snapshot.organisations[1].projects[0].keys.push({
    key_id: "k2", key_hash: alternateHash, is_hash_valid: true, is_encrypted_key_valid: false,
  });
}

test("archive-empty-tenant accepts the reviewed plan digest from Glean .47", async () => {
  const previous = await migrate({ ...env, MIGRATION_STRATEGY: "historical-pair" });
  const digest = createHash("sha256").update(JSON.stringify({ version: 1, plan: previous.plan })).digest("hex");
  const cleanup = { ...env, MIGRATION_STRATEGY: "archive-empty-tenant" };
  expect((await migrate({ ...env, MIGRATION_STRATEGY: "cleanup" })).planDigest).toBe(digest);
  expect((await migrate(cleanup)).planDigest).toBe(digest);
  expect(previous.planDigest).toBe(digest);
  const applied = await migrate({ ...cleanup, MIGRATION_MODE: "apply", EXPECTED_PLAN: digest });
  expect(applied.plan.action).toBe("archive-empty-tenant");
});

test("dry-run, apply without a digest, and repeat apply preserve the live tenant and its key", async () => {
  const { plan } = await migrate(env);
  expect(plan.archive.project).toBe("pr_duplicate");
  expect((await db`SELECT id FROM orgs WHERE NOT deleted`).length).toBe(2);
  await apply();
  expect(await db`SELECT id FROM projects WHERE NOT deleted`).toEqual([{ id: "p1" }]);
  expect(await db`SELECT id FROM projects WHERE deleted`).toEqual([{ id: "p2" }]);
  expect(await db`SELECT id FROM orgs WHERE deleted`).toEqual([{ id: "o2" }]);
  expect(await db`SELECT id FROM user_org_mapping WHERE "deletedAt" IS NOT NULL`).toEqual([{ id: "m2" }]);
  expect(await db`SELECT id FROM user_org_mapping WHERE "deletedAt" IS NULL`).toEqual([{ id: "m1" }]);
  expect(await db`SELECT "hashedKey" FROM project_api_keys`).toEqual([{ hashedKey: hash }]);
  expect(await db`SELECT "projectId" FROM auth_configs`).toEqual([{ projectId: "p1" }]);
  snapshot.organisations.pop();
  expect((await apply()).plan.action).toBe("already-normalized");
});
test("both projects hold data, including data created after dry-run", async () => {
  await addAlternateKey();
  await migrate(env);
  await db`INSERT INTO connected_accounts("projectId") VALUES ('p2')`;
  snapshot.organisations[1].projects[0].decryption_counts.connected_accounts = counts(1);
  await expect(apply()).rejects.toThrow("Multiple projects contain customer data");
  expect((await db`SELECT id FROM projects WHERE NOT deleted`).length).toBe(2);
});
test("dry-run and repeat apply keep a keyed alternate with no auth configs or connected accounts", async () => {
  await addAlternateKey();
  const { plan } = await migrate(env);
  expect(plan).toEqual({
    action: "keep-existing-projects",
    keep: { org: "ok_live", project: "pr_live", keyId: "k1" },
    alternate: { org: "ok_duplicate", project: "pr_duplicate" },
  });
  expect((await apply()).plan).toEqual(plan);
  expect((await apply()).plan).toEqual(plan);
  expect(await db`SELECT id FROM projects WHERE NOT deleted ORDER BY id`).toEqual([{ id: "p1" }, { id: "p2" }]);
  expect(await db`SELECT id FROM orgs WHERE NOT deleted ORDER BY id`).toEqual([{ id: "o1" }, { id: "o2" }]);
  expect(await db`SELECT id FROM user_org_mapping WHERE "deletedAt" IS NULL ORDER BY id`).toEqual([{ id: "m1" }, { id: "m2" }]);
  expect(await db`SELECT id FROM project_api_keys WHERE NOT deleted AND "deletedAt" IS NULL ORDER BY id`).toEqual([{ id: "k1" }, { id: "k2" }]);
  expect(await db`SELECT "projectId" FROM auth_configs`).toEqual([{ projectId: "p1" }]);
  await expect(migrate({ ...env, DEPLOYED_PROJECT_KEY: "fixture-alternate-key" })).rejects.toThrow("Customer data belongs to a different project");
});
test("either project's key passes when both keyed projects have zero customer data", async () => {
  await addAlternateKey();
  await db`DELETE FROM auth_configs`;
  snapshot.organisations[0].projects[0].decryption_counts.auth_configs = counts(0);
  for (const key of [env.DEPLOYED_PROJECT_KEY, "fixture-alternate-key"]) {
    expect((await migrate({ ...env, DEPLOYED_PROJECT_KEY: key })).plan.action).toBe("keep-existing-projects");
  }
});
test("apply follows live key changes while an explicit legacy digest still pins the plan", async () => {
  const archive = await migrate(env);
  await addAlternateKey();
  expect((await apply()).plan.action).toBe("keep-existing-projects");
  await expect(applyWithLegacyDigest(archive.planDigest)).rejects.toThrow("differs from reviewed dry-run");
  const retain = await migrate(env);
  await db`UPDATE project_api_keys SET "deletedAt" = now() WHERE id = 'k2'`;
  snapshot.organisations[1].projects[0].keys.pop();
  await expect(applyWithLegacyDigest(retain.planDigest)).rejects.toThrow("differs from reviewed dry-run");
  expect((await migrate(env)).plan.action).toBe("archive-empty-tenant");
  expect((await db`SELECT id FROM projects WHERE NOT deleted`).length).toBe(2);
  expect((await apply()).plan.action).toBe("archive-empty-tenant");
  expect(await db`SELECT id FROM projects WHERE NOT deleted`).toEqual([{ id: "p1" }]);
});
test("other resources and org credentials block archiving a keyless project", async () => {
  await db`INSERT INTO mcp_servers VALUES ('p2')`;
  await db`INSERT INTO org_api_keys VALUES ('m2')`;
  await expect(migrate(env)).rejects.toThrow("public.mcp_servers, public.org_api_keys");
});
test("missing deployed key, invalid credentials and unknown topology are held for review", async () => {
  await expect(migrate({ ...env, DEPLOYED_PROJECT_KEY: "different" })).rejects.toThrow("Deployed key");
  snapshot.organisations[0].projects[0].decryption_counts.auth_configs = { total: 1, valid: 0, invalid: 1 };
  await expect(migrate(env)).rejects.toThrow("Unverified auth_configs");
  snapshot.organisations[0].projects[0].decryption_counts.auth_configs = counts(1);
  await db`INSERT INTO orgs(id,"nanoId",name) VALUES ('o3','ok_other','unexpected')`;
  snapshot.organisations.push({ org_id: "ok_other", projects: [] });
  await expect(migrate(env)).rejects.toThrow("Unrecognized tenant structure");
});
test("Glean-managed auth can have zero credentials on both projects", async () => {
  await db`DELETE FROM auth_configs`;
  snapshot.organisations[0].projects[0].decryption_counts.auth_configs = counts(0);
  expect((await migrate(env)).plan.keep.project).toBe("pr_live");
});
test("a key hash mismatch between live Apollo and the database blocks approval", async () => {
  snapshot.organisations[0].projects[0].keys[0].key_hash = "different";
  await expect(migrate(env)).rejects.toThrow("Unverified API key");
});

// Apollo generates the project email from its name and a v4 UUID, and selects
// webhook and MCP defaults by the organization's UTC creation date.
const generatedEmail = "admin@glean.com_workspace_first_project-837b2304-f188-4ee4-aefe-826d3c73f8a1@composio.dev";
const bootstrapConfigs = [
  ["2025-02-14 23:59:59", "V2", false],
  ["2025-02-15 00:00:00", "V3", false],
  ["2026-03-04 23:59:59", "V3", false],
  ["2026-03-05 00:00:00", "V3", true],
];
for (const [createdAt, version, requireMcpApiKey] of bootstrapConfigs) {
  test(`accepts Apollo defaults for an organization created at ${createdAt}`, async () => {
    await db`UPDATE orgs SET "createdAt" = ${createdAt}::timestamp WHERE id = 'o2'`;
    await db`UPDATE projects SET email = ${generatedEmail}, "webhookVersion" = ${version},
             config = jsonb_build_object('requireMcpApiKey', ${requireMcpApiKey}::boolean) WHERE id = 'p2'`;
    const { plan } = await migrate(env);
    expect(plan.archive.project).toBe("pr_duplicate");
    await apply();
    expect(await db`SELECT id FROM projects WHERE NOT deleted`).toEqual([{ id: "p1" }]);
  });
}

const changedSettings = [
  ["custom email", "contact@example.invalid", "V3", true],
  ["email generated for a different project", generatedEmail.replace("admin@glean.com", "admin"), "V3", true],
  ["legacy webhook format", generatedEmail, "V1", true],
  ["webhook format inconsistent with current bootstrap", generatedEmail, "V2", true],
  ["nondefault MCP setting", generatedEmail, "V3", false],
];
for (const [label, email, version, requireMcpApiKey] of changedSettings) {
  test(`holds an alternate project with ${label} for review, including during apply`, async () => {
    await migrate(env);
    await db`UPDATE orgs SET "createdAt" = '2026-03-05' WHERE id = 'o2'`;
    await db`UPDATE projects SET email = ${email}, "webhookVersion" = ${version},
             config = jsonb_build_object('requireMcpApiKey', ${requireMcpApiKey}::boolean) WHERE id = 'p2'`;
    await expect(migrate(env)).rejects.toThrow("unexpected settings");
    await expect(apply()).rejects.toThrow("unexpected settings");
    expect(await db`SELECT deleted FROM orgs WHERE id = 'o2'`).toEqual([{ deleted: false }]);
    expect(await db`SELECT deleted FROM projects WHERE id = 'p2'`).toEqual([{ deleted: false }]);
    expect(await db`SELECT "deletedAt" FROM user_org_mapping WHERE id = 'm2'`).toEqual([{ deletedAt: null }]);
  });
}
test("the deployed key on an empty project cannot hide data on the other one", async () => {
  await db`UPDATE auth_configs SET "projectId" = 'p2'`;
  snapshot.organisations[0].projects[0].decryption_counts.auth_configs = counts(0);
  snapshot.organisations[1].projects[0].decryption_counts.auth_configs = counts(1);
  await expect(migrate(env)).rejects.toThrow("Customer data belongs to a different project");
  await expect(apply()).rejects.toThrow("Customer data belongs to a different project");
});
test("a concurrent writer prevents apply until its new data can be validated", async () => {
  await migrate(env);
  await db.begin(async writer => {
    await writer`INSERT INTO mcp_servers VALUES ('p2')`;
    await expect(apply()).rejects.toThrow(/lock timeout/);
  });
  await expect(apply()).rejects.toThrow("public.mcp_servers");
  expect((await db`SELECT id FROM projects WHERE NOT deleted`).length).toBe(2);
}, 10000);
test("invalid legacy approval and late write failures leave all three rows untouched", async () => {
  await expect(applyWithLegacyDigest("0".repeat(64))).rejects.toThrow("differs");
  await db`ALTER TABLE orgs ADD CONSTRAINT injected_failure CHECK (NOT deleted)`;
  try {
    await expect(apply()).rejects.toThrow();
    expect((await db`SELECT id FROM user_org_mapping WHERE "deletedAt" IS NULL`).length).toBe(2);
    expect((await db`SELECT id FROM projects WHERE NOT deleted`).length).toBe(2);
  } finally {
    await db`ALTER TABLE orgs DROP CONSTRAINT injected_failure`;
  }
});

test("single-org selection rejects missing, revoked, ambiguous and unverified keys", async () => {
  await expect(singleOrg({ DEPLOYED_PROJECT_KEY: "" })).rejects.toThrow("Missing DEPLOYED_PROJECT_KEY");
  await expect(singleOrg({ DEPLOYED_PROJECT_KEY: "unknown" })).rejects.toThrow("exactly one active");
  await addAlternateKey();
  expect((await singleOrg({ DEPLOYED_PROJECT_KEY: "fixture-alternate-key" })).plan.keep.org).toBe("ok_duplicate");
  snapshot.organisations[1].projects[0].keys[0].is_hash_valid = false;
  await expect(singleOrg({ DEPLOYED_PROJECT_KEY: "fixture-alternate-key" })).rejects.toThrow("Apollo could not verify");
  await db`UPDATE project_api_keys SET "deletedAt" = now() WHERE id = 'k2'`;
  snapshot.organisations[1].projects[0].keys = [];
  await expect(singleOrg({ DEPLOYED_PROJECT_KEY: "fixture-alternate-key" })).rejects.toThrow("exactly one active");
  await db`UPDATE project_api_keys SET "deletedAt" = NULL, "hashedKey" = ${hash} WHERE id = 'k2'`;
  snapshot.organisations[1].projects[0].keys = [{ ...snapshot.organisations[0].projects[0].keys[0], key_id: "k2" }];
  await expect(singleOrg()).rejects.toThrow("exactly one active");
});

const applyByKey = (overrides = {}) => singleOrg({ MIGRATION_MODE: "apply", ...overrides });

test("existing lookup strategies remain read-only on upgrade, even with apply enabled", async () => {
  await addAlternateKey();
  const before = await physicalInventory();
  for (const strategy of ["find-org-by-key", "single-org-by-api-key"]) {
    const opts = { MIGRATION_STRATEGY: strategy };
    const lookup = await singleOrg(opts);
    expect(lookup.plan).toEqual({
      action: "select-single-org", keep: { org: "ok_live", project: "pr_live", keyId: "k1" },
      otherOrgs: [{ org: "ok_duplicate", projects: [{ project: "pr_duplicate", keyIds: ["k2"] }] }],
    });
    const previousDigest = createHash("sha256")
      .update(JSON.stringify({ version: 1, strategy: "single-org-by-api-key", plan: lookup.plan })).digest("hex");
    expect(lookup.planDigest).toBe(previousDigest);
    await expect(applyByKey(opts)).rejects.toThrow("read-only");
    await expect(applyByKey({ ...opts, MIGRATION_TARGET_ID: "ok_duplicate" })).rejects.toThrow(/target.?id/i);
    expect(await physicalInventory()).toEqual(before);
  }
});

test("the supplied project key alone selects the survivor, including when either organization has data", async () => {
  await addAlternateKey();
  await db`INSERT INTO auth_configs("projectId") VALUES ('p2')`;
  snapshot.organisations[1].projects[0].decryption_counts.auth_configs = counts(1);
  const first = await singleOrg();
  const opts = { DEPLOYED_PROJECT_KEY: "fixture-alternate-key" };
  const second = await singleOrg(opts);
  expect(first.plan.keep).toEqual({ org: "ok_live", project: "pr_live", keyId: "k1" });
  expect(first.plan.organizations.map(o => o.org)).toEqual(["ok_duplicate"]);
  expect(second.plan.keep).toEqual({ org: "ok_duplicate", project: "pr_duplicate", keyId: "k2" });
  expect(second.plan.organizations.map(o => o.org)).toEqual(["ok_live"]);
  expect(first.planDigest).not.toBe(second.planDigest);
  expect((await applyByKey(opts)).plan).toEqual(second.plan);
  expect(await db`SELECT id FROM orgs`).toEqual([{ id: "o2" }]);
  expect(await db`SELECT id FROM projects`).toEqual([{ id: "p2" }]);
  expect(await db`SELECT id FROM project_api_keys`).toEqual([{ id: "k2" }]);
  expect(await db`SELECT "projectId" FROM auth_configs`).toEqual([{ projectId: "p2" }]);
});

test("read-only lookup preserves data in sibling projects of a single active organization", async () => {
  await db`UPDATE projects SET "orgId" = 'o1' WHERE id = 'p2'`;
  await db`UPDATE orgs SET deleted = true WHERE id = 'o2'`;
  await db`UPDATE user_org_mapping SET "deletedAt" = now() WHERE "orgId" = 'o2'`;
  await db`UPDATE auth_configs SET "projectId" = 'p2'`;
  const other = snapshot.organisations.pop().projects[0];
  snapshot.organisations[0].projects.push(other);
  snapshot.organisations[0].projects[0].decryption_counts.auth_configs = counts(0);
  other.decryption_counts.auth_configs = counts(1);
  const legacyLookup = { MIGRATION_STRATEGY: "find-org-by-key" };
  const { plan } = await singleOrg(legacyLookup);
  expect(plan).toEqual({ action: "already-single-org", keep: { org: "ok_live", project: "pr_live", keyId: "k1" } });
  expect((await singleOrg({ ...legacyLookup, MIGRATION_MODE: "apply" })).plan).toEqual(plan);
  expect(await db`SELECT id FROM projects WHERE NOT deleted ORDER BY id`).toEqual([{ id: "p1" }, { id: "p2" }]);
  await db`INSERT INTO connected_accounts("projectId") VALUES ('p1')`;
  snapshot.organisations[0].projects[0].decryption_counts.connected_accounts = counts(1);
  expect((await singleOrg(legacyLookup)).plan.action).toBe("already-single-org");
  expect(await db`SELECT id FROM projects WHERE deleted`).toEqual([]);
});

test("the key protects every sibling project in its organization, including archived projects", async () => {
  await db.unsafe(`
    INSERT INTO projects(id,"nanoId","orgId",deleted) VALUES
      ('sibling','pr_sibling','o1',false),('archived','pr_archived','o1',true);
    INSERT INTO auth_configs(id,"projectId") VALUES ('sibling-config','sibling'),('archived-config','archived');
    INSERT INTO connected_accounts("projectId","authConfigId") VALUES
      ('sibling','sibling-config'),(NULL,'archived-config');
    INSERT INTO project_api_keys(id,"projectId","orgMemberId","hashedKey") VALUES ('sibling-key','sibling','u1','unrelated-hash');
    INSERT INTO org_api_keys("userOrgMappingId") VALUES ('m1');
  `).simple();
  snapshot.organisations[0].projects.push(project("pr_sibling", 1, []));
  const { plan } = await singleOrg();
  expect(plan.projects.map(p => p.project)).toEqual(["pr_duplicate"]);
  expect((await applyByKey()).plan).toEqual(plan);
  expect(await db`SELECT id, deleted FROM projects ORDER BY id`).toEqual([
    { id: "archived", deleted: true }, { id: "p1", deleted: false }, { id: "sibling", deleted: false },
  ]);
  expect(await db`SELECT count(*)::int AS n FROM auth_configs`).toEqual([{ n: 3 }]);
  expect(await db`SELECT count(*)::int AS n FROM connected_accounts`).toEqual([{ n: 2 }]);
  expect(await db`SELECT id FROM project_api_keys ORDER BY id`).toEqual([{ id: "k1" }, { id: "sibling-key" }]);
  expect(await db`SELECT "userOrgMappingId" FROM org_api_keys`).toEqual([{ userOrgMappingId: "m1" }]);
  const after = await physicalInventory();
  expect((await applyByKey()).plan).toEqual({ action: "already-single-org", keep: plan.keep });
  expect(await physicalInventory()).toEqual(after);
});

test("the dry run reports all populated projects and invalid credential counts without deleting anything", async () => {
  await db`INSERT INTO auth_configs("projectId") VALUES ('p2')`;
  await db`INSERT INTO connected_accounts("projectId") VALUES ('p2')`;
  const bad = { total: 1, valid: 0, invalid: 1 };
  snapshot.organisations[1].projects[0].decryption_counts = { auth_configs: bad, connected_accounts: bad };
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    const { mode, plan } = await singleOrg();
    expect(mode).toBe("dry-run");
    expect(plan).toMatchObject({ action: "hard-delete", keep: { project: "pr_live", org: "ok_live" } });
    expect(plan.projects.map(p => p.project)).toEqual(["pr_duplicate"]);
    const output = JSON.stringify([log.mock.calls, plan]);
    for (const sensitive of [env.DEPLOYED_PROJECT_KEY, env.SIGNING_SECRET, env.ADMIN_TOKEN, hash]) {
      expect(output).not.toContain(sensitive);
    }
    const inventory = log.mock.calls.map(([line]) => JSON.parse(line)).find(entry => entry.projects);
    expect(inventory.projects.find(p => p.project === "pr_live")).toMatchObject({ authConfigs: 1, connectedAccounts: 0 });
    expect(inventory.projects.find(p => p.project === "pr_duplicate")).toMatchObject({
      authConfigs: 1, connectedAccounts: 1, invalidAuthConfigs: 1, invalidConnectedAccounts: 1,
    });
    expect(await db`SELECT count(*)::int AS n FROM projects`).toEqual([{ n: 2 }]);
  } finally {
    log.mockRestore();
  }
  expect(await db`SELECT id FROM orgs WHERE deleted`).toEqual([]);
  expect(await db`SELECT id FROM projects WHERE deleted`).toEqual([]);
});

// Read all fixture rows, including archived ones, to detect any write during
// validation or after an apply that must roll back.
async function physicalInventory() {
  const tables = ["orgs", "projects", "users", "user_org_mapping", "project_api_keys",
    "self_hosted.recoverable_project_api_keys", "auth_configs", "connected_accounts", "org_api_keys", "mcp_servers"];
  return Promise.all(tables.map(table => db.unsafe(`SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY to_jsonb(t)::text`)));
}

test("one dry run and apply cover the complete set of other organizations and their projects", async () => {
  await addAlternateKey();
  await db.unsafe(`
    INSERT INTO orgs(id,"nanoId",deleted) VALUES ('o3','ok_other',true),('o4','ok_empty',false);
    INSERT INTO projects(id,"nanoId","orgId",deleted) VALUES ('p3','pr_other','o3',true),('p4','pr_child','o2',false);
    INSERT INTO auth_configs("projectId",id) VALUES ('p2','a2'),('p3','a3');
    INSERT INTO connected_accounts("projectId","authConfigId",deleted) VALUES
      ('p1',NULL,false),('p2','a2',false),(NULL,'a2',NULL),('p3','a3',false),('p4',NULL,false);
    INSERT INTO user_org_mapping(id,"orgId","userId") VALUES ('m3','o2','u1');
    INSERT INTO org_api_keys("userOrgMappingId") VALUES ('m1'),('m2'),('m3');
    INSERT INTO self_hosted.recoverable_project_api_keys(id,"apiKeyId") VALUES ('r1','k1'),('r2','k2');
  `).simple();
  snapshot.organisations[0].projects[0].keys[0].is_encrypted_key_valid = true;
  snapshot.organisations[1].projects[0].keys[0].is_encrypted_key_valid = true;
  snapshot.organisations[1].projects[0].decryption_counts.auth_configs = { total: 1, valid: 0, invalid: 1 };
  const before = await physicalInventory();
  const { mode, plan } = await singleOrg();
  expect(mode).toBe("dry-run");
  expect(await physicalInventory()).toEqual(before);
  expect(plan.keep).toEqual({ org: "ok_live", project: "pr_live", keyId: "k1" });
  expect(plan.organizations).toEqual([
    { org: "ok_duplicate", archived: false }, { org: "ok_empty", archived: false }, { org: "ok_other", archived: true },
  ]);
  expect(plan.projects.map(p => p.project).sort()).toEqual(["pr_child", "pr_duplicate", "pr_other"]);
  expect(plan.projects.find(p => p.project === "pr_duplicate")).toMatchObject({
    authConfigs: 1, connectedAccounts: 2, projectKeyIds: ["k2"], invalidAuthConfigs: 1,
  });
  expect(plan.projects.find(p => p.project === "pr_other")).toMatchObject({
    archived: true, authConfigs: 1, connectedAccounts: 1, invalidAuthConfigs: null,
  });
  expect(plan).toMatchObject({
    action: "hard-delete",
    rowsToDelete: {
      "public.orgs": 3, "public.projects": 3, "public.auth_configs": 2, "public.connected_accounts": 4,
      "public.user_org_mapping": 2, "public.project_api_keys": 1, "public.org_api_keys": 2,
      "self_hosted.recoverable_project_api_keys": 1,
    },
  });
  expect(plan.rowsToDelete["public.users"]).toBeUndefined();
  expect((await applyByKey()).plan).toEqual(plan);
  expect(await db`SELECT id FROM orgs ORDER BY id`).toEqual([{ id: "o1" }]);
  expect(await db`SELECT id FROM projects ORDER BY id`).toEqual([{ id: "p1" }]);
  expect(await db`SELECT "projectId" FROM auth_configs ORDER BY 1`).toEqual([{ projectId: "p1" }]);
  expect(await db`SELECT "projectId" FROM connected_accounts ORDER BY 1`).toEqual([{ projectId: "p1" }]);
  expect(await db`SELECT id FROM project_api_keys`).toEqual([{ id: "k1" }]);
  expect(await db`SELECT id FROM self_hosted.recoverable_project_api_keys`).toEqual([{ id: "r1" }]);
  expect(await db`SELECT id FROM user_org_mapping`).toEqual([{ id: "m1" }]);
  expect(await db`SELECT "userOrgMappingId" FROM org_api_keys`).toEqual([{ userOrgMappingId: "m1" }]);
  expect(await db`SELECT id FROM users ORDER BY id`).toEqual([{ id: "u1" }, { id: "u2" }]);
  const after = await physicalInventory();
  expect((await singleOrg()).plan).toEqual({ action: "already-single-org", keep: plan.keep });
  expect((await applyByKey()).plan).toEqual({ action: "already-single-org", keep: plan.keep });
  expect(await physicalInventory()).toEqual(after);
});

test("one key handles an installation with 47 projects across six organizations", async () => {
  await db.unsafe(`
    INSERT INTO orgs(id,"nanoId") SELECT 'org-' || n, 'ok_extra_' || n FROM generate_series(0,3) n;
    INSERT INTO projects(id,"nanoId","orgId") SELECT 'proj-' || n, 'pr_extra_' || n,
      CASE WHEN n <= 5 THEN 'o1' ELSE 'org-' || (n % 4) END FROM generate_series(1,45) n;
    INSERT INTO auth_configs("projectId") SELECT 'proj-' || n FROM generate_series(1,14) n;
  `).simple();
  const { plan } = await singleOrg();
  expect(plan.organizations).toHaveLength(5);
  expect(plan.projects).toHaveLength(41);
  expect(plan.rowsToDelete["public.auth_configs"]).toBe(9);
  expect(await db`SELECT count(*)::int AS n FROM projects`).toEqual([{ n: 47 }]);
  expect((await applyByKey()).plan).toEqual(plan);
  expect(await db`SELECT "orgId", count(*)::int AS n FROM projects GROUP BY "orgId"`).toEqual([{ orgId: "o1", n: 6 }]);
  expect(await db`SELECT count(*)::int AS n FROM auth_configs`).toEqual([{ n: 6 }]);
  expect((await applyByKey()).plan.action).toBe("already-single-org");
});

test("an already archived organization and its inactive descendants are included in a hard delete", async () => {
  await addAlternateKey();
  await db.unsafe(`
    UPDATE orgs SET deleted = true WHERE id = 'o2';
    UPDATE projects SET deleted = true WHERE id = 'p2';
    INSERT INTO auth_configs(id,"projectId",deleted) VALUES ('archived_config','p2',true);
    INSERT INTO connected_accounts("projectId","authConfigId",deleted) VALUES (NULL,'archived_config',true);
    UPDATE project_api_keys SET deleted = true, "deletedAt" = now() WHERE id = 'k2';
    INSERT INTO self_hosted.recoverable_project_api_keys(id,"apiKeyId") VALUES ('r2','k2');
    UPDATE user_org_mapping SET "deletedAt" = now() WHERE id = 'm2';
    INSERT INTO org_api_keys("userOrgMappingId","deletedAt") VALUES ('m2',now());
  `).simple();
  snapshot.organisations.pop();
  const before = await physicalInventory();
  const { plan } = await singleOrg();
  expect(plan.action).toBe("hard-delete");
  expect(plan.projects).toEqual([expect.objectContaining({
    project: "pr_duplicate", authConfigs: 0, connectedAccounts: 0, projectKeyIds: [],
  })]);
  expect(plan.rowsToDelete).toEqual({
    "public.orgs": 1, "public.projects": 1, "public.auth_configs": 1, "public.connected_accounts": 1,
    "public.user_org_mapping": 1, "public.project_api_keys": 1, "public.org_api_keys": 1,
    "self_hosted.recoverable_project_api_keys": 1,
  });
  expect(await physicalInventory()).toEqual(before);
  expect((await applyByKey()).plan).toEqual(plan);
  expect(await db`SELECT id FROM orgs`).toEqual([{ id: "o1" }]);
  expect(await db`SELECT id FROM projects`).toEqual([{ id: "p1" }]);
  expect(await db`SELECT "projectId" FROM auth_configs`).toEqual([{ projectId: "p1" }]);
  expect(await db`SELECT id FROM connected_accounts`).toEqual([]);
  expect(await db`SELECT id FROM project_api_keys`).toEqual([{ id: "k1" }]);
  expect(await db`SELECT id FROM self_hosted.recoverable_project_api_keys`).toEqual([]);
  expect(await db`SELECT id FROM org_api_keys`).toEqual([]);
  expect(await db`SELECT id FROM user_org_mapping`).toEqual([{ id: "m1" }]);
});

test("a relation between two organizations being removed is deleted within the same plan", async () => {
  await db`INSERT INTO orgs(id,"nanoId") VALUES ('o3','ok_other')`;
  await db`INSERT INTO projects(id,"nanoId","orgId") VALUES ('p3','pr_other','o3')`;
  await db`INSERT INTO auth_configs(id,"projectId") VALUES ('a2','p2')`;
  await db`INSERT INTO connected_accounts("projectId","authConfigId") VALUES ('p3','a2')`;
  const before = await physicalInventory();
  const { plan } = await singleOrg();
  expect(plan.rowsToDelete).toMatchObject({
    "public.orgs": 2, "public.projects": 2, "public.auth_configs": 1, "public.connected_accounts": 1,
  });
  expect(await physicalInventory()).toEqual(before);
  expect((await applyByKey()).plan).toEqual(plan);
  expect(await db`SELECT id FROM projects`).toEqual([{ id: "p1" }]);
  expect(await db`SELECT id FROM connected_accounts`).toEqual([]);
});

test("a cross-project account blocks cascade deletion of its auth config, including on revalidation", async () => {
  await db`INSERT INTO auth_configs(id,"projectId") VALUES ('a2','p2')`;
  expect((await singleOrg()).plan.action).toBe("hard-delete");
  // This FK cascades. A blind DELETE of a2 would remove the protected project's account.
  await db`INSERT INTO connected_accounts("projectId","authConfigId") VALUES ('p1','a2')`;
  const before = await physicalInventory();
  await expect(singleOrg()).rejects.toThrow(/outside|cross.project|another project|scope|ownership/i);
  await expect(applyByKey()).rejects.toThrow(/outside|cross.project|another project|scope|ownership/i);
  expect(await physicalInventory()).toEqual(before);
});

test("tool execution logs use internal project IDs and retain logs from every project in the kept organization", async () => {
  await db`CREATE TABLE self_hosted.tool_execution_logs_self_hosted (
    id text PRIMARY KEY, "projectId" text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    "connectedAccountId" text REFERENCES connected_accounts(id) ON DELETE CASCADE)`;
  try {
    await db.unsafe(`
      CREATE INDEX ON self_hosted.tool_execution_logs_self_hosted ("projectId");
      -- The kept sibling's internal ID is the active target's public ID.
      -- The archived target's internal ID is the key project's public ID.
      INSERT INTO projects(id,"nanoId","orgId",deleted) VALUES
        ('pr_duplicate','p2','o1',true), ('pr_live','pr_archived','o2',true);
      INSERT INTO connected_accounts(id,"projectId") VALUES ('target-account','p2');
      INSERT INTO self_hosted.tool_execution_logs_self_hosted VALUES
        ('keep-key','p1',NULL),('keep-sibling','pr_duplicate','target-account'),
        ('remove-active','p2','target-account'),('remove-archived','pr_live',NULL);
    `).simple();
    const readLogs = () => db`SELECT * FROM self_hosted.tool_execution_logs_self_hosted ORDER BY id`;
    const crossProject = await readLogs();
    // Removing this account would cascade to a log owned by a kept project.
    await expect(singleOrg()).rejects.toThrow(/outside the target in self_hosted\.tool_execution_logs_self_hosted/);
    await expect(applyByKey()).rejects.toThrow(/outside the target in self_hosted\.tool_execution_logs_self_hosted/);
    expect(await readLogs()).toEqual(crossProject);
    await db`UPDATE self_hosted.tool_execution_logs_self_hosted SET "connectedAccountId" = NULL WHERE id = 'keep-sibling'`;
    // Include enough distinct project IDs to exercise batched lookups.
    await db`INSERT INTO projects(id,"nanoId","orgId")
      SELECT 'bulk-' || n,'pr_bulk_' || n,'o2' FROM generate_series(1,129) AS n`;
    await db`INSERT INTO self_hosted.tool_execution_logs_self_hosted(id,"projectId")
      SELECT 'log-' || n,'bulk-' || n FROM generate_series(1,129) AS n`;
    const before = await readLogs();
    const { plan } = await singleOrg();
    expect(plan.rowsToDelete["self_hosted.tool_execution_logs_self_hosted"]).toBe(131);
    expect(await readLogs()).toEqual(before);
    expect((await applyByKey()).plan).toEqual(plan);
    expect(await readLogs()).toEqual(before.filter(log => ["keep-key", "keep-sibling"].includes(log.id)));
  } finally {
    await db`DROP TABLE self_hosted.tool_execution_logs_self_hosted`;
  }
});

test("bulk apply preserves audit history when the migration login has only SELECT on audit_logs", async () => {
  const role = "glean_audit_test_" + randomUUID().replaceAll("-", "");
  const password = randomUUID();
  const url = new URL(testUrl);
  url.username = role;
  url.password = password;
  await db.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
  try {
    await db.unsafe(`
      GRANT USAGE ON SCHEMA public, self_hosted TO ${role};
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public, self_hosted TO ${role};
      CREATE TABLE audit_logs (event text PRIMARY KEY, org_id text, project_id text);
      GRANT SELECT ON audit_logs TO ${role};
      INSERT INTO audit_logs VALUES ('keep','ok_live','pr_live'),('history','ok_duplicate','pr_duplicate');
    `).simple();
    const readHistory = () => db`SELECT * FROM audit_logs ORDER BY event`;
    const before = await readHistory();
    expect(await db`SELECT has_table_privilege(${role}, 'audit_logs', 'SELECT') AS readable,
      has_table_privilege(${role}, 'audit_logs', 'UPDATE,DELETE,TRUNCATE') AS writable`)
      .toEqual([{ readable: true, writable: false }]);
    const { plan } = await singleOrg({ DATABASE_URL: url.href });
    expect(plan.rowsToDelete["public.audit_logs"]).toBeUndefined();
    expect((await applyByKey({ DATABASE_URL: url.href })).plan).toEqual(plan);
    expect(await db`SELECT id FROM orgs`).toEqual([{ id: "o1" }]);
    expect(await db`SELECT id FROM projects`).toEqual([{ id: "p1" }]);
    expect(await readHistory()).toEqual(before);
  } finally {
    await db.unsafe(`DROP TABLE IF EXISTS audit_logs; DROP OWNED BY ${role}; DROP ROLE ${role}`).simple();
  }
});

test("an audit_logs foreign key to a targeted project still blocks cascade deletion", async () => {
  await db`CREATE TABLE audit_logs (event text PRIMARY KEY, project_id text REFERENCES projects("nanoId") ON DELETE CASCADE)`;
  try {
    await db`INSERT INTO audit_logs VALUES ('history','pr_duplicate')`;
    await expect(singleOrg()).rejects.toThrow(/outside the target in public\.audit_logs/);
    await expect(applyByKey()).rejects.toThrow(/outside the target in public\.audit_logs/);
    expect(await db`SELECT event, project_id FROM audit_logs`).toEqual([{ event: "history", project_id: "pr_duplicate" }]);
    expect(await db`SELECT id FROM projects ORDER BY id`).toEqual([{ id: "p1" }, { id: "p2" }]);
  } finally {
    await db`DROP TABLE audit_logs`;
  }
});

test("a descendant FK outside the migration blocks deletion before PostgreSQL can clear it", async () => {
  await addAlternateKey();
  await db`INSERT INTO self_hosted.recoverable_project_api_keys(id,"apiKeyId") VALUES ('r1','k1'),('r2','k2')`;
  await db`CREATE TABLE unexpected_key_notes (id text PRIMARY KEY, "recoverableId" text
           REFERENCES self_hosted.recoverable_project_api_keys(id) ON DELETE SET NULL)`;
  try {
    await db`INSERT INTO unexpected_key_notes VALUES ('other','r1')`;
    expect((await singleOrg()).plan.action).toBe("hard-delete");
    await db.begin(async writer => {
      await writer`INSERT INTO unexpected_key_notes VALUES ('referencing-target','r2')`;
      await expect(applyByKey()).rejects.toThrow(/lock timeout/);
    });
    const before = await physicalInventory();
    await expect(singleOrg()).rejects.toThrow(/unexpected_key_notes/);
    await expect(applyByKey()).rejects.toThrow(/unexpected_key_notes/);
    expect(await physicalInventory()).toEqual(before);
    expect(await db`SELECT "recoverableId" FROM unexpected_key_notes ORDER BY id`).toEqual([
      { recoverableId: "r1" }, { recoverableId: "r2" },
    ]);
  } finally {
    await db`DROP TABLE unexpected_key_notes`;
  }
}, 12000);

for (const [field, projectKey] of [["project_nano_id", "nanoId"], ["project_id", "id"]]) {
  test(`custom toolkit access rules using ${field} are counted and deleted only outside the kept organization`, async () => {
    await db.unsafe(`CREATE TABLE custom_toolkit_access (
      id text PRIMARY KEY, ${field} text NOT NULL REFERENCES projects("${projectKey}") ON DELETE CASCADE,
      toolkit_slug text NOT NULL, acl_config jsonb NOT NULL, UNIQUE(${field}, toolkit_slug))`);
    try {
      await db`INSERT INTO projects(id,"nanoId","orgId",deleted) VALUES
        ('sibling','pr_sibling','o1',true),('archived','pr_archived','o2',true)`;
      await db.unsafe(`INSERT INTO custom_toolkit_access
        SELECT rule.id, p."${projectKey}", rule.toolkit, rule.acl::jsonb FROM (VALUES
          ('keep-key','p1','CUSTOM_SHARED','{"allowed_user_ids":["fixture-user"]}'),
          ('keep-sibling','sibling','CUSTOM_SHARED','{}'),
          ('remove-active','p2','CUSTOM_SHARED','{"allow_all_users":true}'),
          ('remove-archived','archived','CUSTOM_SHARED','{}'),
          ('remove-second','p2','CUSTOM_OTHER','{}')
        ) AS rule(id, project, toolkit, acl) JOIN projects p ON p.id = rule.project`);
      const readRules = () => db`SELECT * FROM custom_toolkit_access ORDER BY id`;
      const before = await readRules();
      const { mode, plan } = await singleOrg();
      expect(mode).toBe("dry-run");
      expect(plan.rowsToDelete["public.custom_toolkit_access"]).toBe(3);
      expect(await readRules()).toEqual(before);
      expect((await applyByKey()).plan).toEqual(plan);
      expect(await readRules()).toEqual(before.filter(rule => ["keep-key", "keep-sibling"].includes(rule.id)));
    } finally {
      await db`DROP TABLE custom_toolkit_access`;
    }
  });
}

test("custom toolkit access with an unexpected project foreign key blocks validation and apply", async () => {
  await db`CREATE TABLE custom_toolkit_access (
    id text PRIMARY KEY, project_nano_id text REFERENCES projects(id) ON DELETE CASCADE)`;
  try {
    await db`INSERT INTO custom_toolkit_access VALUES ('keep','p1'),('target','p2')`;
    const before = await physicalInventory();
    await expect(singleOrg()).rejects.toThrow(/custom_toolkit_access|toolkit access/i);
    await expect(applyByKey()).rejects.toThrow(/custom_toolkit_access|toolkit access/i);
    expect(await db`SELECT id FROM custom_toolkit_access ORDER BY id`).toEqual([{ id: "keep" }, { id: "target" }]);
    expect(await physicalInventory()).toEqual(before);
  } finally {
    await db`DROP TABLE custom_toolkit_access`;
  }
});

test("a user CLI session survives with only its deleted project link cleared", async () => {
  await db`CREATE TABLE cli_sessions (id text PRIMARY KEY, "projectId" text REFERENCES projects ON DELETE SET NULL)`;
  try {
    await db`INSERT INTO cli_sessions VALUES ('retained','p1'),('unlinked','p2')`;
    const { plan } = await singleOrg();
    expect(plan.cliSessionsToUnlink).toBe(1);
    expect(plan.rowsToDelete["public.cli_sessions"]).toBeUndefined();
    expect(await db`SELECT "projectId" FROM cli_sessions WHERE id = 'unlinked'`).toEqual([{ projectId: "p2" }]);
    expect((await applyByKey()).plan).toEqual(plan);
    expect(await db`SELECT id, "projectId" FROM cli_sessions ORDER BY id`).toEqual([
      { id: "retained", projectId: "p1" }, { id: "unlinked", projectId: null },
    ]);
  } finally {
    await db`DROP TABLE cli_sessions`;
  }
});

test("deletion requires active unambiguous key ownership confirmed by Apollo", async () => {
  const opts = { MIGRATION_MODE: "apply" };
  await expect(singleOrg({ ...opts, SIGNING_SECRET: "wrong" })).rejects.toThrow("Signing secret differs");
  await expect(singleOrg({ ...opts, DEPLOYED_PROJECT_KEY: "unknown" })).rejects.toThrow("exactly one active");
  await db`UPDATE project_api_keys SET "deletedAt" = now() WHERE id = 'k1'`;
  await expect(applyByKey()).rejects.toThrow("exactly one active");
  await db`UPDATE project_api_keys SET "deletedAt" = NULL WHERE id = 'k1'`;
  await db`INSERT INTO project_api_keys(id,"projectId","orgMemberId","hashedKey") VALUES ('k2','p2','u2',${hash})`;
  await expect(applyByKey()).rejects.toThrow("exactly one active");
  await db`UPDATE project_api_keys SET deleted = true WHERE id = 'k2'`;
  snapshot.organisations[0].projects[0].keys[0].is_hash_valid = false;
  await expect(applyByKey()).rejects.toThrow("Apollo could not verify");
  await db`UPDATE user_org_mapping SET "deletedAt" = now() WHERE id = 'm1'`;
  await expect(applyByKey()).rejects.toThrow("exactly one active");
  expect(await db`SELECT id FROM orgs ORDER BY id`).toEqual([{ id: "o1" }, { id: "o2" }]);
});

test("a legacy manual target never authorizes a wider bulk apply", async () => {
  for (const options of [
    { MIGRATION_TARGET_ID: "ok_duplicate" }, { MIGRATION_TARGET_ID: "   " }, { MIGRATION_TARGET_ID: "ok_duplicate " },
    { MIGRATION_TARGET_ID: 42 }, { MIGRATION_TARGET_ID: ["ok_duplicate"] },
    { MIGRATION_TARGET_ID: "ok_duplicate", MIGRATION_STRATEGY: "archive-empty-tenant" },
  ]) await expect(singleOrg({ MIGRATION_MODE: "apply", ...options })).rejects.toThrow(/target.?id/i);
  expect(await db`SELECT id FROM projects ORDER BY id`).toEqual([{ id: "p1" }, { id: "p2" }]);
});

test("a stale force setting cannot silently authorize or disable a deletion", async () => {
  for (const value of ["true", "false"]) {
    await expect(applyByKey({ MIGRATION_FORCE: value })).rejects.toThrow(/MIGRATION_FORCE/i);
  }
  expect(await db`SELECT id FROM orgs ORDER BY id`).toEqual([{ id: "o1" }, { id: "o2" }]);
});

test("failure on another organization rolls back every organization and dependent table in the bulk apply", async () => {
  await addAlternateKey();
  await db`INSERT INTO connected_accounts("projectId") VALUES ('p2')`;
  await db`INSERT INTO self_hosted.recoverable_project_api_keys(id,"apiKeyId") VALUES ('r2','k2')`;
  await db`INSERT INTO org_api_keys("userOrgMappingId") VALUES ('m2')`;
  await db`INSERT INTO orgs(id,"nanoId") VALUES ('o3','ok_last')`;
  await db`INSERT INTO projects(id,"nanoId","orgId") VALUES ('p3','pr_last','o3')`;
  await db`INSERT INTO auth_configs("projectId") VALUES ('p3')`;
  const before = await physicalInventory();
  expect((await singleOrg()).plan.rowsToDelete["public.orgs"]).toBe(2);
  await db.unsafe(`
    CREATE FUNCTION injected_failure() RETURNS trigger LANGUAGE plpgsql AS $body$
    BEGIN RAISE EXCEPTION 'fixture rejects org delete'; END; $body$;
    CREATE TRIGGER injected_failure AFTER DELETE ON orgs FOR EACH ROW WHEN (OLD.id = 'o3') EXECUTE FUNCTION injected_failure();
  `).simple();
  try {
    await expect(applyByKey()).rejects.toThrow();
    expect(await physicalInventory()).toEqual(before);
  } finally {
    await db.unsafe(`DROP TRIGGER injected_failure ON orgs; DROP FUNCTION injected_failure()`).simple();
  }
});

test("bulk apply uses the newly verified key owner and rechecks data after dry run", async () => {
  const first = await singleOrg();
  expect(first.plan.projects[0].authConfigs).toBe(0);
  await db`INSERT INTO auth_configs("projectId") VALUES ('p2')`;
  await db`UPDATE project_api_keys SET "projectId" = 'p2', "orgMemberId" = 'u2' WHERE id = 'k1'`;
  const before = await physicalInventory();
  await expect(applyByKey()).rejects.toThrow("Apollo could not verify");
  snapshot.organisations[1].projects[0].keys = snapshot.organisations[0].projects[0].keys.splice(0);
  await expect(applyByKey({ EXPECTED_PLAN: first.planDigest })).rejects.toThrow("differs from reviewed dry-run");
  expect(await physicalInventory()).toEqual(before);
  const { plan } = await applyByKey();
  expect(plan.keep).toEqual({ org: "ok_duplicate", project: "pr_duplicate", keyId: "k1" });
  expect(await db`SELECT id FROM orgs`).toEqual([{ id: "o2" }]);
  expect(await db`SELECT id FROM projects`).toEqual([{ id: "p2" }]);
  expect(await db`SELECT "projectId" FROM auth_configs`).toEqual([{ projectId: "p2" }]);
});
