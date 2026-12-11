// Runs in the Glean Apollo image. Keep diagnostics and all secret material in memory.
import { createHash, createHmac } from "node:crypto";
import { SQL } from "bun";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const legacyProject = "admin_workspace_first_project";
const identifyProject = "admin@glean.com_workspace_first_project";
const generatedEmailSuffix = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}@composio\.dev$/;

function hasBootstrapSettings(project, org) {
  if (!project.default_settings) return false;
  if (project.email !== null) {
    const prefix = project.name + "-";
    if (!project.email.startsWith(prefix) || !generatedEmailSuffix.test(project.email.slice(prefix.length))) return false;
  }
  const config = project.config;
  if (!config || typeof config !== "object" || Array.isArray(config)) return false;
  const defaults = {
    is2FAEnabled: true,
    maskSecretKeysInConnectedAccounts: true,
    logVisibilitySetting: "show_all",
    isComposioLinkEnabledForManagedAuth: false,
    tempSignedUrlFileExpiryInSeconds: 3600,
    requireMcpApiKey: org.default_mcp_key,
  };
  if (!Object.entries(config).every(([key, value]) => Object.hasOwn(defaults, key) && value === defaults[key])) return false;
  // Older bootstraps used the database's V2 default and omitted the MCP setting.
  return project.webhook_version === org.default_webhook_version ||
    (project.webhook_version === "V2" && !Object.hasOwn(config, "requireMcpApiKey"));
}

function check(condition, message) {
  if (!condition) throw new ValidationError(message);
}
class ValidationError extends Error {}

async function diagnostics(env) {
  const response = await fetch(new URL("/api/v3/self_hosted/tenancy", env.APOLLO_URL), {
    headers: { "x-composio-admin-token": env.ADMIN_TOKEN },
    redirect: "error",
    signal: AbortSignal.timeout(60000),
  });
  check(response.ok, `Apollo tenancy diagnostics returned HTTP ${response.status}`);
  const data = await response.json();
  check(!data.next_cursor && Array.isArray(data.structure?.organisations),
    "Expected the full Glean tenancy diagnostics response");
  return data.structure;
}

// Inspect incoming foreign keys, including MCP, triggers and org-member resources.
// Use database-quoted identifiers and join on the actual referenced columns (some
// tables use nano IDs or composite keys). Unknown relationships with rows block apply.
async function incomingReferences(tx) {
  return tx`
    SELECT true AS fk, parent.relname AS parent, child.relname AS child, ns.nspname AS schema,
           format('%I.%I', ns.nspname, child.relname) AS relation,
           string_agg(format('c.%I = p.%I', ca.attname, pa.attname),
                      ' AND ' ORDER BY k.i) AS predicate
    FROM pg_constraint f
    JOIN pg_class parent ON parent.oid = f.confrelid
    JOIN pg_class child ON child.oid = f.conrelid
    JOIN pg_namespace ns ON ns.oid = child.relnamespace
    CROSS JOIN LATERAL generate_subscripts(f.conkey, 1) k(i)
    JOIN pg_attribute ca ON ca.attrelid = f.conrelid AND ca.attnum = f.conkey[k.i]
    JOIN pg_attribute pa ON pa.attrelid = f.confrelid AND pa.attnum = f.confkey[k.i]
    WHERE f.contype = 'f' AND f.confrelid IN
      ('public.orgs'::regclass, 'public.projects'::regclass, 'public.user_org_mapping'::regclass)
    GROUP BY f.oid, parent.relname, child.relname, ns.nspname
    UNION ALL
    -- These Glean schema columns carry tenant IDs without foreign keys. Some
    -- only exist in later image tags. Both UUIDs and public IDs occur in logs.
    SELECT false, col.parent, col.child, 'public', format('public.%I', col.child),
           format('c.%I IN (p.id, p."nanoId")', col.att)
    FROM (VALUES ('projects','auth_configs','clientId'), ('projects','trigger_event_logs','projectId'),
                 ('projects','default_auth_configs','clientId'), ('projects','tool_execution_files','projectId'),
                 ('projects','webhook_endpoints','clientId'), ('projects','audit_logs','project_id'),
                 ('orgs','audit_logs','org_id'), ('orgs','ba_session','selected_org_id')) col(parent,child,att)
    JOIN pg_attribute attr ON attr.attrelid = to_regclass(format('public.%I', col.child))
                          AND attr.attname = col.att AND NOT attr.attisdropped
    ORDER BY relation, parent, predicate`;
}

async function occupiedReferences(tx, refs, ids) {
  const blockers = [];
  for (const ref of refs) {
    // These relationships are inspected explicitly in validate(). A revoked key
    // may remain in the database for audit without authorizing a request.
    if (ref.schema === "public" && ref.parent === "orgs" &&
        ["projects", "user_org_mapping"].includes(ref.child)) continue;
    const keyFilter = ref.relation === "public.project_api_keys" && ref.parent === "projects"
      ? ' AND c."deletedAt" IS NULL' : "";
    const [row] = await tx.unsafe(`
      SELECT EXISTS (SELECT 1 FROM ${ref.relation} c JOIN public.${ref.parent} p
        ON ${ref.predicate} WHERE p.id = $1 ${keyFilter}) AS occupied`, [ids[ref.parent]]);
    if (row.occupied) blockers.push(ref.relation);
  }
  return [...new Set(blockers)];
}

function validateInventory(snapshot, deployedHash, orgs, projects, keys) {
  check(orgs.length === snapshot.organisations.length, "Apollo and PostgreSQL organization inventories differ");
  for (const org of orgs) {
    const liveOrg = snapshot.organisations.find(o => o.org_id === org.nano);
    const children = projects.filter(p => p.org === org.id);
    check(liveOrg?.projects?.length === children.length, "Apollo and PostgreSQL project inventories differ");
    for (const p of children) {
      const api = liveOrg.projects.find(item => item.project_id === p.nano);
      for (const [field, count] of [["auth_configs", p.configs], ["connected_accounts", p.accounts]]) {
        const stats = api?.decryption_counts?.[field];
        check(stats?.total === count && stats.valid === count && stats.invalid === 0,
          `Unverified ${field} in project ${p.nano}`);
      }
      const projectKeys = keys.filter(k => k.project === p.id);
      check(api?.keys?.length === projectKeys.length, "Apollo and PostgreSQL key inventories differ");
      for (const key of projectKeys) {
        const record = api.keys.find(k => k.key_id === key.id);
        check(record?.is_hash_valid === true && key.has_hash && (!key.deployed || record.key_hash === deployedHash) &&
          typeof record.is_encrypted_key_valid === "boolean" &&
          record.is_encrypted_key_valid === key.recoverable, `Unverified API key ${key.id}`);
      }
    }
  }
  check(projects.every(p => orgs.some(o => o.id === p.org)), "Active project in an archived organization");
  check(projects.filter(p => p.configs || p.accounts).length <= 1,
    "Multiple projects contain customer data; manual review required");
}

async function validate(tx, snapshot, deployedHash, refs, findOrgByKey, targetId) {
  const orgs = await tx`
    SELECT o.id, o."nanoId" AS nano, o.name, o.plan,
           -- Match the org creation cutoffs in Glean Apollo's getOrgBasedDefaults.
           CASE WHEN o."createdAt" >= TIMESTAMP '2025-02-15' THEN 'V3' ELSE 'V2' END AS default_webhook_version,
           o."createdAt" >= TIMESTAMP '2026-03-05' AS default_mcp_key,
           EXISTS (SELECT 1 FROM public.user_org_mapping m JOIN public.users u ON u.id = m."userId"
                   WHERE m."orgId" = o.id AND m.role = 'ADMIN'
                     AND m."deletedAt" IS NULL AND u."deletedAt" IS NULL) AS has_admin
    FROM public.orgs o WHERE NOT o.deleted ORDER BY o."nanoId"`;
  // Count legacy accounts via their auth config for both discovery and targeted deletion.
  // Preserve the original archive strategy’s counting and validation rules.
  const accountFilter = findOrgByKey ? accountsForProject(tx, tx`p.id`) : tx`a."projectId" = p.id AND NOT a.deleted`;
  const projects = await tx`
    SELECT p.id, p."nanoId" AS nano, p."orgId" AS org, p.name, p.email, p.config, p."webhookVersion" AS webhook_version,
           p."webhookURL" IS NULL AND p."eventWebhookURL" IS NULL AND p."triggersEnabled"
             AND p.type = 'DEVELOPER' AS default_settings,
           (SELECT count(*)::int FROM public.auth_configs a
              WHERE a."projectId" = p.id AND NOT a.deleted) AS configs,
           (SELECT count(*)::int FROM public.connected_accounts a
              WHERE ${accountFilter}) AS accounts
    FROM public.projects p WHERE NOT p.deleted ORDER BY p."nanoId"`;
  const keys = await tx`
    SELECT k.id, k."projectId" AS project, k."hashedKey" = ${deployedHash} AS deployed,
           k."hashedKey" <> '' AS has_hash, r.id IS NOT NULL AS recoverable,
           EXISTS (SELECT 1 FROM public.user_org_mapping m JOIN public.users u ON u.id = m."userId"
                   WHERE m."userId" = k."orgMemberId" AND m."orgId" = p."orgId"
                     AND m."deletedAt" IS NULL AND u."deletedAt" IS NULL) AS member_valid
    FROM public.project_api_keys k JOIN public.projects p ON p.id = k."projectId"
    LEFT JOIN self_hosted.recoverable_project_api_keys r ON r."apiKeyId" = k.id
    WHERE NOT p.deleted AND NOT k.deleted AND k."deletedAt" IS NULL ORDER BY k.id`;

  const apiProjects = new Map(snapshot.organisations.map(o => [
    o.org_id, new Map(o.projects?.map(p => [p.project_id, p])),
  ]));
  const summary = projects.map(p => {
    const org = orgs.find(o => o.id === p.org)?.nano;
    const stats = apiProjects.get(org)?.get(p.nano)?.decryption_counts;
    return {
      project: p.nano, org,
      authConfigs: p.configs,
      connectedAccounts: p.accounts,
      ...(findOrgByKey && {
        invalidAuthConfigs: stats?.auth_configs?.invalid ?? null,
        invalidConnectedAccounts: stats?.connected_accounts?.invalid ?? null,
      }),
      keys: keys.filter(k => k.project === p.id).map(k => ({
        id: k.id, matchesDeployedKey: k.deployed, hasRecoverableCiphertext: k.recoverable,
      })),
    };
  });
  console.log(JSON.stringify({ projects: summary }));
  if (!findOrgByKey) validateInventory(snapshot, deployedHash, orgs, projects, keys);
  const deployed = keys.filter(k => k.deployed);
  check(deployed.length === 1 && deployed[0].member_valid, "Deployed key must resolve to exactly one active project and member");
  const survivor = projects.find(p => p.id === deployed[0].project);
  const keepOrg = orgs.find(o => o.id === survivor.org);
  check(keepOrg?.has_admin, "Organization behind the deployed key has no active administrator");
  const keep = { org: keepOrg.nano, project: survivor.nano, keyId: deployed[0].id };
  if (findOrgByKey) {
    const apiKey = apiProjects.get(keep.org)?.get(keep.project)?.keys?.find(k => k.key_id === keep.keyId);
    check(apiKey?.is_hash_valid === true && apiKey.key_hash === deployedHash,
      "Apollo could not verify the project and organization behind the supplied key");
    if (targetId) {
      check(targetId !== keep.org && targetId !== keep.project,
        "Cannot delete the project or organization behind the supplied key");
      return planTargetDeletion(tx, targetId, keep, projects, summary);
    }
    if (orgs.length === 1) return { action: "already-single-org", keep };
    return {
      action: "select-single-org", keep,
      otherOrgs: orgs.filter(o => o.id !== keepOrg.id).map(o => ({
        org: o.nano,
        projects: summary.filter(p => p.org === o.nano).map(p => ({ project: p.project, keyIds: p.keys.map(k => k.id) })),
      })),
    };
  }
  if (orgs.length === 1 && projects.length === 1) return { action: "already-normalized", keep };
  check(orgs.length === 2 && projects.length === 2 && projects[0].org !== projects[1].org &&
    projects.some(p => p.name === legacyProject) && projects.some(p => p.name === identifyProject),
    "Unrecognized tenant structure; manual review required");

  const source = projects.find(p => p.id !== survivor.id);
  const org = orgs.find(o => o.id === source.org);
  check(source.configs === 0 && source.accounts === 0, "Customer data belongs to a different project from the deployed key");
  if (keys.some(k => k.project === source.id)) {
    return { action: "keep-existing-projects", keep, alternate: { org: org.nano, project: source.nano } };
  }
  check(hasBootstrapSettings(source, org) && org.plan === "HOBBY" && source.name === org.name + "_first_project",
    "Alternate tenant has unexpected settings or identity");
  const expectedAdmin = source.name === legacyProject ? "admin@localhost" : "admin@glean.com@test-composio.dev";
  const members = await tx`
    SELECT m.id, m.role, m."deletedAt", u.email = ${expectedAdmin} AS bootstrap_admin
    FROM public.user_org_mapping m JOIN public.users u ON u.id = m."userId" WHERE m."orgId" = ${org.id}`;
  check(members.length === 1 && members[0].bootstrap_admin && members[0].role === "ADMIN" && !members[0].deletedAt,
    "Alternate organization has unexpected memberships");
  const blockers = await occupiedReferences(tx, refs, {
    orgs: org.id, projects: source.id, user_org_mapping: members[0].id,
  });
  check(blockers.length === 0, `Alternate tenant has dependent rows in ${blockers.join(", ")}`);
  return { action: "archive-empty-tenant", keep, archive: {
    org: org.nano, project: source.nano, membership: members[0].id,
  } };
}

function accountsForProject(tx, projectId) {
  return tx`a.deleted IS NOT TRUE AND (a."projectId" = ${projectId} OR
    (a."projectId" IS NULL AND EXISTS (SELECT 1 FROM public.auth_configs c
      WHERE c.id = a."authConfigId" AND c."projectId" = ${projectId})))`;
}

// Resolve public IDs by exact equality. A project target never expands to its parent.
async function planTargetDeletion(tx, targetId, keep, projects, summary) {
  const targets = await tx`
    SELECT 'organization' AS kind, id, deleted FROM public.orgs WHERE "nanoId" = ${targetId}
    UNION ALL
    SELECT 'project', id, deleted FROM public.projects WHERE "nanoId" = ${targetId}`;
  check(targets.length === 1, "targetId must match exactly one existing project or organization");
  const [{ kind, id, deleted }] = targets;
  const target = { type: kind, id: targetId };
  if (deleted) return { action: "already-deleted", keep, target };

  const isOrg = kind === "organization";
  const children = projects.filter(p => isOrg ? p.org === id : p.id === id);
  if (!isOrg) {
    check(projects.some(p => p.org === children[0].org && p.id !== id),
      "This is the last active project in its organization. To delete both, target the organization explicitly");
  }
  const childIds = new Set(children.map(p => p.nano));
  // Keep the serialized field order for callers that pin the optional plan digest.
  const affected = summary.filter(p => childIds.has(p.project)).map(p => ({
    org: p.org, project: p.project, authConfigs: p.authConfigs, connectedAccounts: p.connectedAccounts,
    projectKeyIds: p.keys.map(k => k.id),
    invalidAuthConfigs: p.invalidAuthConfigs, invalidConnectedAccounts: p.invalidConnectedAccounts,
  }));
  const [orgImpact] = isOrg ? await tx`
    SELECT (SELECT count(*)::int FROM public.user_org_mapping WHERE "orgId" = ${id} AND "deletedAt" IS NULL) AS memberships,
           (SELECT count(*)::int FROM public.org_api_keys k JOIN public.user_org_mapping m ON m.id = k."userOrgMappingId"
            WHERE m."orgId" = ${id} AND k."deletedAt" IS NULL) AS "orgKeys"` : [];
  return { action: "force-delete", keep, target, projects: affected, ...orgImpact };
}

async function applyTargetDeletion(tx, plan) {
  for (const project of plan.projects) {
    const [{ id }] = await tx`SELECT id FROM public.projects WHERE "nanoId" = ${project.project} AND NOT deleted`;
    await tx`UPDATE public.connected_accounts a SET deleted = true, enabled = false, "updatedAt" = now()
             WHERE ${accountsForProject(tx, tx`${id}::text`)}`;
    await tx`UPDATE public.auth_configs SET deleted = true, enabled = false, "updatedAt" = now()
             WHERE "projectId" = ${id} AND NOT deleted`;
    await tx`UPDATE public.project_api_keys SET deleted = true, "deletedAt" = now(), "updatedAt" = now()
             WHERE "projectId" = ${id} AND NOT deleted AND "deletedAt" IS NULL`;
    const rows = await tx`UPDATE public.projects SET deleted = true, "updatedAt" = now()
                          WHERE id = ${id} AND NOT deleted RETURNING id`;
    check(rows.length === 1, "Project deletion did not match the plan");
  }
  if (plan.target.type === "organization") {
    const [{ id }] = await tx`SELECT id FROM public.orgs WHERE "nanoId" = ${plan.target.id} AND NOT deleted`;
    await tx`UPDATE public.org_api_keys k SET "deletedAt" = now(), "updatedAt" = now()
             FROM public.user_org_mapping m WHERE m.id = k."userOrgMappingId"
               AND m."orgId" = ${id} AND k."deletedAt" IS NULL`;
    await tx`UPDATE public.user_org_mapping SET "deletedAt" = now(), "updatedAt" = now()
             WHERE "orgId" = ${id} AND "deletedAt" IS NULL`;
    const rows = await tx`UPDATE public.orgs SET deleted = true, "updatedAt" = now()
                          WHERE id = ${id} AND NOT deleted RETURNING id`;
    check(rows.length === 1, "Organization deletion did not match the plan");
  }
}

export async function migrate(env) {
  const strategy = env.MIGRATION_STRATEGY ?? "archive-empty-tenant";
  const findOrgByKey = ["find-org-by-key", "single-org-by-api-key"].includes(strategy);
  check(findOrgByKey || ["archive-empty-tenant", "historical-pair", "cleanup"].includes(strategy), "Invalid migration strategy");
  check(env.MIGRATION_FORCE === undefined, "Remove MIGRATION_FORCE. Use MIGRATION_TARGET_ID to name a deletion target");
  const { MIGRATION_TARGET_ID: targetId = "" } = env;
  check(typeof targetId === "string" && (!targetId || (strategy === "find-org-by-key" && !/\s/.test(targetId))),
    "Targeted deletion requires strategy=find-org-by-key and one exact targetId without whitespace");
  const apply = env.MIGRATION_MODE === "apply";
  check(apply || env.MIGRATION_MODE === "dry-run", "Invalid migration mode");
  for (const key of ["APOLLO_URL", "DATABASE_URL", "ADMIN_TOKEN", "SIGNING_SECRET", "DEPLOYED_PROJECT_KEY"]) {
    check(env[key], `Missing ${key}`);
  }
  const expectedPlan = env.EXPECTED_PLAN;
  check(!apply || !expectedPlan || /^[a-f0-9]{64}$/.test(expectedPlan), "Invalid dry-run plan digest");
  const snapshot = await diagnostics(env);
  check(snapshot.keys?.org_api_key_encryption_key_fingerprint === sha256(env.SIGNING_SECRET),
    "Signing secret differs from the one used by Apollo");
  // Match Apollo's projectAPIKeySecurityProvider.sign without sending the deployed key to PostgreSQL.
  const signingKey = createHash("sha256").update(env.SIGNING_SECRET).digest();
  const deployedHash = createHmac("sha256", signingKey).update(env.DEPLOYED_PROJECT_KEY).digest("hex");
  const sql = new SQL(env.DATABASE_URL, { max: 1 });
  try {
    return await sql.begin(apply ? "READ WRITE" : "ISOLATION LEVEL REPEATABLE READ READ ONLY", async tx => {
      // An RLS-filtered inventory could make a populated tenant look empty.
      await tx`SET LOCAL row_security = off`;
      await tx`SET LOCAL lock_timeout = '3s'`;
      await tx`SET LOCAL statement_timeout = '30s'`;
      if (apply) {
        await tx`LOCK TABLE public.orgs, public.projects, public.user_org_mapping IN SHARE ROW EXCLUSIVE MODE`;
      }
      const refs = await incomingReferences(tx);
      for (const table of ["auth_configs", "connected_accounts", "project_api_keys"]) {
        check(refs.some(r => r.fk && r.parent === "projects" && r.schema === "public" && r.child === table),
          `Missing project foreign key on ${table}`);
      }
      if (apply) {
        // Freeze dependent writes while checking emptiness and archiving the parent rows.
        const relations = new Set(refs.map(r => r.relation));
        relations.add("public.users");
        relations.add("self_hosted.recoverable_project_api_keys");
        await tx.unsafe(`LOCK TABLE ${[...relations].sort().join(", ")} IN SHARE MODE`);
      }
      const plan = await validate(tx, snapshot, deployedHash, refs, findOrgByKey, targetId);
      check(!apply || plan.action !== "select-single-org", "The selected organization plan is read-only");
      // Keep the .47 digest format so the same plan retains its reviewed digest across upgrades.
      const digestInput = findOrgByKey ? { version: 1, strategy: "single-org-by-api-key", plan } : { version: 1, plan };
      const digest = sha256(JSON.stringify(digestInput));
      if (apply && expectedPlan && plan.action !== "already-deleted" && plan.action !== "already-normalized" && plan.action !== "already-single-org") {
        check(digest === expectedPlan, "Live plan differs from reviewed dry-run");
      }
      if (apply && plan.action === "force-delete") await applyTargetDeletion(tx, plan);
      if (apply && plan.action === "archive-empty-tenant") {
        const { org, project, membership } = plan.archive;
        const updates = [
          await tx`UPDATE public.user_org_mapping SET "deletedAt" = now(), "updatedAt" = now()
                   WHERE id = ${membership} AND "deletedAt" IS NULL RETURNING id`,
          await tx`UPDATE public.projects SET deleted = true, "updatedAt" = now()
                   WHERE "nanoId" = ${project} AND NOT deleted RETURNING id`,
          await tx`UPDATE public.orgs SET deleted = true, "updatedAt" = now()
                   WHERE "nanoId" = ${org} AND NOT deleted RETURNING id`,
        ];
        check(updates.every(rows => rows.length === 1), "Archive did not match the expected rows");
      }
      return { mode: env.MIGRATION_MODE, plan, planDigest: digest };
    });
  } finally {
    await sql.close();
  }
}

export async function main() {
  try {
    console.log(JSON.stringify(await migrate(process.env)));
  } catch (error) {
    // Driver and HTTP errors can include credentials or payloads. Only emit our own messages.
    const keyLookup = ["find-org-by-key", "single-org-by-api-key"].includes(process.env.MIGRATION_STRATEGY);
    console.error(JSON.stringify({
      status: (keyLookup || process.env.MIGRATION_TARGET_ID) ? "blocked" : "manual-review",
      reason: error instanceof ValidationError ? error.message : "Failed to read diagnostics or complete database transaction",
      code: error.code,
    }));
    process.exitCode = 1;
  }
}
