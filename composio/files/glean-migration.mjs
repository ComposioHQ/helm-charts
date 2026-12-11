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

async function validate(tx, snapshot, deployedHash, refs, findOrgByKey, bulkDelete) {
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
    if (bulkDelete) return planBulkDeletion(tx, keepOrg, keep, summary);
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

// Resolve all targets together, including archived records that diagnostics omit.
// The execution step consumes these exact IDs, including organizations with no projects.
async function planBulkDeletion(tx, owner, keep, summary) {
  const organizations = await tx`SELECT "nanoId" AS org, deleted AS archived FROM public.orgs
    WHERE id <> ${owner.id} ORDER BY "nanoId"`;
  const children = await tx`SELECT p."nanoId" AS project, o."nanoId" AS org, p.deleted,
      (SELECT count(*)::int FROM public.auth_configs a WHERE a."projectId" = p.id AND NOT a.deleted) AS configs,
      (SELECT count(*)::int FROM public.connected_accounts a WHERE ${accountsForProject(tx, tx`p.id`)}) AS accounts,
      ARRAY(SELECT k.id FROM public.project_api_keys k WHERE k."projectId" = p.id AND NOT k.deleted
            AND k."deletedAt" IS NULL ORDER BY k.id) AS key_ids
    FROM public.projects p JOIN public.orgs o ON o.id = p."orgId"
    WHERE o.id <> ${owner.id} ORDER BY o."nanoId", p."nanoId"`;
  if (!organizations.length && !children.length) return { action: "already-single-org", keep };
  const affected = children.map(child => {
    const p = summary.find(item => item.project === child.project);
    return {
      org: child.org, project: child.project, archived: child.deleted,
      authConfigs: child.configs, connectedAccounts: child.accounts, projectKeyIds: child.key_ids,
      invalidAuthConfigs: p?.invalidAuthConfigs ?? null, invalidConnectedAccounts: p?.invalidConnectedAccounts ?? null,
    };
  });
  return { action: "hard-delete", keep, organizations: Array.from(organizations), projects: affected };
}

// The table first referenced the internal project id, then moved to the public nanoId.
// Match the declared project FK so an access rule is scoped by its owning project.
function toolkitAccessOwnership(edges) {
  const refs = edges.filter(e => e.child === "public.custom_toolkit_access" && e.parent === "public.projects");
  if (refs.length === 1) {
    if (refs[0].predicate === 'c.project_nano_id = p."nanoId"') return 'project_nano_id IN (SELECT "nanoId" FROM target_projects)';
    if (refs[0].predicate === "c.project_id = p.id") return "project_id IN (SELECT id FROM target_projects)";
  }
  throw new ValidationError("Unrecognized project foreign key on public.custom_toolkit_access");
}

// Each predicate declares ownership, independently of ON DELETE CASCADE. A row
// outside these sets must never be deleted. The one permitted SET NULL is counted below.
function deletionScopes() {
  const project = '"projectId" IN (SELECT id FROM target_projects)';
  const org = '"orgId" IN (SELECT id FROM target_orgs)';
  const projectId = '"projectId" IN (SELECT id FROM target_projects UNION ALL SELECT "nanoId" FROM target_projects)';
  const clientId = '"clientId" IN (SELECT id FROM target_projects)';
  return [
    ["public.orgs", "target_orgs", '"nanoId" IN (SELECT jsonb_array_elements_text($1::text::jsonb))'],
    ["public.projects", "target_projects", '"nanoId" IN (SELECT jsonb_array_elements_text($2::text::jsonb)) AND "orgId" IN (SELECT id FROM target_orgs)'],
    ["public.auth_configs", "target_configs", project],
    ["public.connected_accounts", "target_accounts", `(${project} OR ("projectId" IS NULL AND "authConfigId" IN (SELECT id FROM target_configs)))`],
    ["public.project_api_keys", "target_keys", project],
    ["public.custom_toolkit_access", "target_toolkit_access", toolkitAccessOwnership],
    ["public.user_org_mapping", "target_members", org],
    ["public.org_api_keys", "target_org_keys", '"userOrgMappingId" IN (SELECT id FROM target_members)'],
    ["public.invite_codes", "target_invites", '"inviterUserOrgMappingId" IN (SELECT id FROM target_members)'],
    ["self_hosted.recoverable_project_api_keys", "target_ciphertexts", '"apiKeyId" IN (SELECT id FROM target_keys)'],
    ["public.project_api_key_allowed_ips", "target_ips", 'api_key_id IN (SELECT id FROM target_keys)'],
    ["consumer.consumer_api_keys", "target_consumer_keys", '"apiKeyId" IN (SELECT id FROM target_keys)'],
    ["consumer.connected_account_tool_permissions", "target_permissions", '"connectedAccountId" IN (SELECT id FROM target_accounts)'],
    ["self_hosted.tool_execution_logs_self_hosted", "target_tool_logs", project],
    ["public.trigger_instance", "target_triggers", `(${project} OR ("projectId" IS NULL AND "connectedAccountId" IN (SELECT id FROM target_accounts)))`],
    ["public.trigger_event_logs", "target_trigger_logs", `((${projectId} OR ${clientId})
      AND ("projectId" IS NULL OR ${projectId}) AND ("clientId" IS NULL OR ${clientId}))`],
    ["public.tool_execution_files", "target_tool_files", `(${projectId} AND "clientId" IN (SELECT "autoId" FROM target_projects))`],
    ["public.org_stripe_mapping", "target_stripe_mapping", org],
    ["public.stripe_projects_account_links", "target_stripe_links", '"composioOrgId" IN (SELECT id FROM target_orgs)'],
    ["public.stripe_projects_resources", "target_stripe_resources", `EXISTS (
      SELECT 1 FROM target_projects p JOIN public.stripe_projects_account_links l ON l."composioOrgId" = p."orgId"
      WHERE p.id = t."composioProjectId" AND l.id = t."accountLinkId")`],
    ["public.kms_keys", "target_kms_keys", 'org_id IN (SELECT id FROM target_orgs)'],
    ["public.deks", "target_deks", 'org_id IN (SELECT id FROM target_orgs)'],
    ["public.org_metering_limits", "target_limits", 'org_id IN (SELECT id FROM target_orgs)'],
    ["public.jobs", "target_jobs", `((project_id IS NULL AND org_id IN (SELECT "nanoId" FROM target_orgs)) OR EXISTS (
      SELECT 1 FROM target_projects p JOIN public.orgs o ON o.id = p."orgId"
      WHERE p."nanoId" = t.project_id AND o."nanoId" = t.org_id))`],
    ["mcp.mcp_servers", "target_mcp_servers", clientId],
    ["mcp.mcp_server_instances", "target_instances", '"mcpServerId" IN (SELECT id FROM target_mcp_servers)'],
    ["public.tool_router_sessions", "target_router_sessions", project],
    ["public.tool_router_session_config_history", "target_router_history", '"sessionId" IN (SELECT id FROM target_router_sessions)'],
    ...["project_files", "webhook_endpoints", "webhook_subscription_configs", "openrouter_api_keys",
      "malleable_api_code", "user_chat_sessions", "chat_session_configs", "chat_session_toolkit_configs"]
      .map(name => ["public." + name, "target_" + name, project]),
  ];
}

async function prepareHardDelete(tx, plan, apply) {
  const orgIds = plan.organizations.map(o => o.org);
  const projectIds = plan.projects.map(p => p.project);
  const otherOrgs = new Set(orgIds);
  check(!otherOrgs.has(plan.keep.org) && !projectIds.includes(plan.keep.project) &&
    plan.projects.every(p => otherOrgs.has(p.org)), "The deletion plan extends outside the other organizations");
  const params = [JSON.stringify(orgIds), JSON.stringify(projectIds)];
  const specs = deletionScopes();
  const available = await tx`SELECT n.nspname || '.' || c.relname AS relation
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r','p') AND n.nspname IN ('public','self_hosted','mcp','consumer')`;
  const present = new Set(available.map(r => r.relation));
  const scopes = specs.filter(([rel]) => present.has(rel));
  const names = new Map(scopes.map(([rel, name]) => [rel, name]));
  // Freeze the ownership tables before reading FK metadata. Their locks also
  // prevent new referencing constraints from appearing after this check.
  if (apply) await tx.unsafe(`LOCK TABLE ${[...names.keys()].sort().join(", ")} IN SHARE ROW EXCLUSIVE MODE`);
  const edges = await tx`SELECT format('%I.%I', pn.nspname, p.relname) AS parent,
      format('%I.%I', cn.nspname, c.relname) AS child,
      string_agg(format('c.%I = p.%I', ca.attname, pa.attname), ' AND ' ORDER BY k.i) AS predicate, f.confdeltype AS on_delete
    FROM pg_constraint f
    JOIN pg_class p ON p.oid = f.confrelid JOIN pg_namespace pn ON pn.oid = p.relnamespace
    JOIN pg_class c ON c.oid = f.conrelid JOIN pg_namespace cn ON cn.oid = c.relnamespace
    CROSS JOIN LATERAL generate_subscripts(f.conkey, 1) k(i)
    JOIN pg_attribute ca ON ca.attrelid = f.conrelid AND ca.attnum = f.conkey[k.i]
    JOIN pg_attribute pa ON pa.attrelid = f.confrelid AND pa.attnum = f.confkey[k.i]
    WHERE f.contype = 'f' AND pn.nspname IN ('public','self_hosted','mcp','consumer')
    GROUP BY f.oid, f.confdeltype, pn.nspname, p.relname, cn.nspname, c.relname
    ORDER BY parent, child, predicate`;
  const inbound = edges.filter(e => names.has(e.parent));
  const outside = [...new Set(inbound.map(e => e.child).filter(c => !names.has(c)))].sort();
  if (apply && outside.length) await tx.unsafe(`LOCK TABLE ${outside.join(", ")} IN SHARE MODE`);

  // Every CTE uses the same transaction snapshot. Physical tuple identifiers
  // are used only within a single statement, including the table OID for partitions.
  const ctes = 'WITH ' + scopes.map(([rel, name, where]) =>
    `${name} AS NOT MATERIALIZED (SELECT t.*, t.tableoid AS _gln_table, t.ctid AS _gln_row FROM ${rel} t WHERE ${typeof where === "function" ? where(edges) : where})`
  ).join(', ');
  const run = sql => tx.unsafe(ctes + ' ' + sql, params);
  const counts = await run(scopes.map(([rel, name]) =>
    `SELECT '${rel}' AS relation, count(*)::int AS n FROM ${name}`).join(' UNION ALL '));
  const rowsToDelete = Object.fromEntries(counts.filter(r => r.n > 0).map(r => [r.relation, r.n]).sort(([a], [b]) => a.localeCompare(b)));
  check((rowsToDelete["public.orgs"] ?? 0) === orgIds.length &&
    (rowsToDelete["public.projects"] ?? 0) === projectIds.length, "Hard deletion must match the full list of targets");

  // Check even SET NULL and unknown child tables. PostgreSQL may otherwise
  // modify data belonging to a different project as a side effect of DELETE.
  let cliSessionsToUnlink = 0;
  for (const e of inbound.filter(e => rowsToDelete[e.parent])) {
    // These sessions belong to users. The released schema clears only their
    // optional project link. Preview that SET NULL separately from deleted rows.
    if (e.parent === "public.projects" && e.child === "public.cli_sessions" &&
        e.predicate === 'c."projectId" = p.id' && e.on_delete === "n") {
      const [row] = await run('SELECT count(*)::int AS n FROM public.cli_sessions c JOIN target_projects p ON c."projectId" = p.id');
      cliSessionsToUnlink = row.n;
      continue;
    }
    const child = names.get(e.child);
    const unrelated = child ? `AND NOT EXISTS (SELECT 1 FROM ${child} owned
      WHERE (owned._gln_table, owned._gln_row) = (c.tableoid, c.ctid))` : '';
    const [result] = await run(`SELECT EXISTS (SELECT 1 FROM ${e.child} c JOIN ${names.get(e.parent)} p
      ON ${e.predicate} WHERE TRUE ${unrelated}) AS blocked`);
    check(!result.blocked, `Hard deletion would affect rows outside the target in ${e.child} referencing ${e.parent}`);
  }

  // Delete children first, including RESTRICT relationships. An unexpected
  // cycle is never delegated to a cascade. Every DELETE verifies its row count.
  const pending = new Set(scopes.map(([t]) => t).reverse().filter(t => rowsToDelete[t]));
  const order = [];
  while (pending.size) {
    const leaves = [...pending].filter(t => !inbound.some(e => e.parent === t && pending.has(e.child)));
    check(leaves.length, "Cannot hard-delete a cycle of related tables");
    for (const t of leaves) { order.push(t); pending.delete(t); }
  }
  const logTable = "self_hosted.tool_execution_logs_self_hosted";
  const logBatches = [];
  if (rowsToDelete[logTable]) {
    // Bind the same internal project IDs as target_tool_logs so PostgreSQL can use
    // its projectId index. Validate the indexed predicate in the dry run and under lock.
    const projects = await run("SELECT id FROM target_projects ORDER BY id");
    check(projects.length === projectIds.length, "Target projects changed before log deletion");
    let total = 0;
    for (let i = 0; i < projects.length; i += 100) {
      const ids = projects.slice(i, i + 100).map(p => p.id);
      // Adjacent dollar signs in container args are collapsed by Kubernetes.
      const placeholders = ids.map((_, index) => "$" + (index + 1)).join(", ");
      const predicate = `"projectId" IN (${placeholders})`;
      const [row] = await tx.unsafe(`SELECT count(*)::int AS n FROM ${logTable} WHERE ${predicate}`, ids);
      logBatches.push({ ids, predicate, count: row.n });
      total += row.n;
    }
    check(total === rowsToDelete[logTable], "Indexed log count differs from the plan");
  }
  return { rowsToDelete, cliSessionsToUnlink, async execute() {
    for (const t of order) {
      if (t === logTable) {
        for (const { ids, predicate, count } of logBatches) {
          const [row] = await tx.unsafe(`WITH removed AS (
            DELETE FROM ${logTable} WHERE ${predicate} RETURNING 1
          ) SELECT count(*)::int AS n FROM removed`, ids);
          check(row.n === count, `Hard deletion in ${t} differed from the plan`);
        }
        continue;
      }
      const [row] = await run(`, removed AS (DELETE FROM ${t} t USING ${names.get(t)} owned
        WHERE (t.tableoid, t.ctid) = (owned._gln_table, owned._gln_row) RETURNING 1)
        SELECT count(*)::int AS n FROM removed`);
      check(row.n === rowsToDelete[t], `Hard deletion in ${t} differed from the plan`);
    }
  } };
}

export async function migrate(env) {
  const strategy = env.MIGRATION_STRATEGY ?? "archive-empty-tenant";
  const bulkDelete = strategy === "keep-org-by-key";
  const findOrgByKey = bulkDelete || ["find-org-by-key", "single-org-by-api-key"].includes(strategy);
  check(findOrgByKey || ["archive-empty-tenant", "historical-pair", "cleanup"].includes(strategy), "Invalid migration strategy");
  check(env.MIGRATION_FORCE === undefined, "Remove MIGRATION_FORCE and run a fresh dry run");
  check(env.MIGRATION_TARGET_ID === undefined || env.MIGRATION_TARGET_ID === "",
    "Remove the obsolete targetId (MIGRATION_TARGET_ID) and run a fresh dry run before using key-only deletion");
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
      await tx`SET LOCAL statement_timeout = '3min'`;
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
        // Audit history is retained. Its plain-text org/project IDs are used for
        // the legacy archive checks, but bulk deletion never reads or writes them.
        // Retain every actual FK in the locking and cross-project checks.
        const relations = new Set(refs
          .filter(r => !bulkDelete || r.fk || r.relation !== "public.audit_logs")
          .map(r => r.relation));
        relations.add("public.users");
        relations.add("self_hosted.recoverable_project_api_keys");
        await tx.unsafe(`LOCK TABLE ${[...relations].sort().join(", ")} IN SHARE MODE`);
      }
      const plan = await validate(tx, snapshot, deployedHash, refs, findOrgByKey, bulkDelete);
      const hardDelete = plan.action === "hard-delete" ? await prepareHardDelete(tx, plan, apply) : undefined;
      if (hardDelete) {
        plan.rowsToDelete = hardDelete.rowsToDelete;
        plan.cliSessionsToUnlink = hardDelete.cliSessionsToUnlink;
      }
      check(!apply || plan.action !== "select-single-org", "The selected organization plan is read-only");
      // Keep the .47 digest format so the same plan retains its reviewed digest across upgrades.
      const digestInput = bulkDelete ? { version: 1, strategy, plan } : findOrgByKey ? { version: 1, strategy: "single-org-by-api-key", plan } : { version: 1, plan };
      const digest = sha256(JSON.stringify(digestInput));
      if (apply && expectedPlan && plan.action !== "already-normalized" && plan.action !== "already-single-org") {
        check(digest === expectedPlan, "Live plan differs from reviewed dry-run");
      }
      if (apply && hardDelete) await hardDelete.execute();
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
    const keyLookup = ["keep-org-by-key", "find-org-by-key", "single-org-by-api-key"].includes(process.env.MIGRATION_STRATEGY);
    console.error(JSON.stringify({
      status: (keyLookup || process.env.MIGRATION_TARGET_ID) ? "blocked" : "manual-review",
      reason: error instanceof ValidationError ? error.message : "Failed to read diagnostics or complete database transaction",
      code: error.code,
    }));
    process.exitCode = 1;
  }
}
