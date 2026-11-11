// All identifiers/fragments below are constants, never operator input. Keep in
// lockstep with the pinned remediation SQL; equivalence is tested on PostgreSQL.
/** @param {string} name */
const table = name => `public."${name}"`;
/** @param {string} a */
const tenantExists = a => `EXISTS (SELECT 1 FROM ${table("Tenant")} t WHERE t.id=${a}."tenantId")`;
/** @param {string} set @param {string} id */
const has = (set, id) => `EXISTS (SELECT 1 FROM ${set} b WHERE b.id=${id})`;
/** @param {string} name @param {string} id */
const parentExists = (name, id) => `EXISTS (SELECT 1 FROM ${table(name)} p WHERE p.id=${id})`;
/** @param {string} name @param {string} id @param {string} tenant */
const matches = (name, id, tenant) => `EXISTS (SELECT 1 FROM ${table(name)} p WHERE p.id=${id} AND p."tenantId"=${tenant})`;
/** @param {string} name @param {string} id @param {string} tenant */
const crosses = (name, id, tenant) => `EXISTS (SELECT 1 FROM ${table(name)} p WHERE p.id=${id} AND p."tenantId" IS DISTINCT FROM ${tenant})`;
/** @param {string} a @returns {[string, string][]} */
const own = a => [
  [`${a}."tenantId" IS NULL`, "NULL_TENANT"],
  [`${a}."tenantId" IS NOT NULL AND NOT ${tenantExists(a)}`, "MISSING_TENANT"],
];
/** @param {string} entity @param {string} a @param {[string,string][]} checks @param {Record<string,string>} refs @param {string} [operation] @param {string} [from] */
function rows(entity, a, checks, refs, operation = "DELETE", from = `${table(entity)} ${a}`) {
  const reasons = checks.map(([condition, reason]) => `CASE WHEN (${condition}) THEN '${reason}' END`).join(",");
  const references = Object.entries(refs).flatMap(([key, value]) => [`'${key}'`, value]).join(",");
  return `SELECT '${entity}'::text AS entity, ${a}.id, '${operation}'::text AS operation,
    array_remove(ARRAY[${reasons}]::text[],NULL) AS reasons,
    jsonb_build_object(${references}) AS refs
    FROM ${from} WHERE ${checks.map(([condition]) => `(${condition})`).join(" OR ")}`;
}
/** @type {string[]} */
const ctes = [];
/** @param {string} name @param {Parameters<typeof rows>} args */
function define(name, ...args) { ctes.push(`${name} AS (${rows(...args)})`); }
define("bad_user", "User", "u", own("u"), { tenantId: 'u."tenantId"' });
define("bad_customer", "Customer", "c", own("c"), { tenantId: 'c."tenantId"' });
define("bad_pending", "PendingCustomerRegistration", "p", own("p"), { tenantId: 'p."tenantId"' });
define("bad_account", "CustomerAccount", "a", [
  ...own("a"),
  [`NOT ${matches("Customer", 'a."customerId"', 'a."tenantId"')}`, "INVALID_PARENT_REFERENCE"],
  [crosses("Customer", 'a."customerId"', 'a."tenantId"'), "CROSS_TENANT_REFERENCE"],
  [has("bad_customer", 'a."customerId"'), "DEPENDENCY_INVALID"],
], { tenantId: 'a."tenantId"', customerId: 'a."customerId"' });
define("bad_order", "ServiceOrder", "o", [
  ...own("o"),
  [`NOT ${matches("Customer", 'o."customerId"', 'o."tenantId"')}`, "INVALID_CUSTOMER_REFERENCE"],
  [`NOT ${matches("User", 'o."createdById"', 'o."tenantId"')}`, "INVALID_CREATOR_REFERENCE"],
  [`${crosses("Customer", 'o."customerId"', 'o."tenantId"')} OR ${crosses("User", 'o."createdById"', 'o."tenantId"')}`, "CROSS_TENANT_REFERENCE"],
  [`${has("bad_customer", 'o."customerId"')} OR ${has("bad_user", 'o."createdById"')}`, "DEPENDENCY_INVALID"],
], { tenantId: 'o."tenantId"', customerId: 'o."customerId"', createdById: 'o."createdById"' });
for (const [name, set, alias, author] of [
  ["ServiceOrderNote", "bad_note", "n", "authorId"],
  ["ServiceOrderEvent", "bad_event", "e", "actorId"],
]) {
  const authorId = `${alias}."${author}"`;
  /** @type {[string,string][]} */
  const snapshotChecks = name === "ServiceOrderEvent" ? [[`EXISTS (SELECT 1 FROM ${table("User")} u
      WHERE u.id IN (e."previousTechnicianId",e."newTechnicianId")
      AND u."tenantId" IS DISTINCT FROM o."tenantId")`, "INVALID_TECHNICIAN_SNAPSHOT"]] : [];
  define(set, name, alias, [
    ["o.id IS NULL", "MISSING_PARENT"],
    [has("bad_order", "o.id"), "DEPENDENCY_INVALID"],
    [`${authorId} IS NOT NULL AND NOT ${matches("User", authorId, 'o."tenantId"')}`, "INVALID_AUTHOR_REFERENCE"],
    [crosses("User", authorId, 'o."tenantId"'), "CROSS_TENANT_REFERENCE"],
    ...snapshotChecks,
  ], { serviceOrderId: `${alias}."serviceOrderId"`, [author]: authorId,
    ...(name === "ServiceOrderEvent" ? { previousTechnicianId: 'e."previousTechnicianId"', newTechnicianId: 'e."newTechnicianId"' } : {}) }, "DELETE",
  `${table(name)} ${alias} LEFT JOIN ${table("ServiceOrder")} o ON o.id=${alias}."serviceOrderId"`);
}
export const OUTBOX_CHAINS = [
  ["INTERNAL_PASSWORD_RESET", "PasswordResetToken", "User", "userId", "bad_user"],
  ["CUSTOMER_PASSWORD_RESET", "CustomerAccountPasswordResetToken", "CustomerAccount", "customerAccountId", "bad_account"],
  ["CUSTOMER_REGISTRATION_VERIFICATION", "PendingCustomerRegistrationToken", "PendingCustomerRegistration", "pendingRegistrationId", "bad_pending"],
];
const outboxChecks = own("e");
for (const [type, token, parent, field, bad] of OUTBOX_CHAINS) {
  const chain = `e.type::text='${type}' AND EXISTS (SELECT 1 FROM ${table(token)} r
    JOIN ${table(parent)} p ON p.id=r."${field}" WHERE r.id=e."relatedEntityId" AND `;
  outboxChecks.push([`${chain}(p."tenantId" IS DISTINCT FROM e."tenantId" OR ${has(bad, "p.id")}))`, "DEPENDENCY_INVALID"]);
  outboxChecks.push([`${chain}p."tenantId" IS DISTINCT FROM e."tenantId")`, "CROSS_TENANT_REFERENCE"]);
}
define("bad_outbox", "EmailOutbox", "e", outboxChecks, { tenantId: 'e."tenantId"', relatedEntityId: 'e."relatedEntityId"' });
const children = [
  ["CustomerSession", "bad_session", "CustomerAccount", "customerAccountId", "bad_account"],
  ["CustomerSessionRefreshToken", "bad_session_refresh", "CustomerSession", "customerSessionId", "bad_session"],
  ["CustomerAccountPasswordResetToken", "bad_account_reset", "CustomerAccount", "customerAccountId", "bad_account"],
  ["PendingCustomerRegistrationToken", "bad_pending_token", "PendingCustomerRegistration", "pendingRegistrationId", "bad_pending"],
  ["RefreshToken", "bad_user_refresh", "User", "userId", "bad_user"],
  ["PasswordResetToken", "bad_user_reset", "User", "userId", "bad_user"],
];
for (const [name, set, parent, field, bad] of children) {
  define(set, name, "r", [
    [has(bad, `r."${field}"`), "DEPENDENCY_INVALID"],
    [`NOT ${parentExists(parent, `r."${field}"`)}`, "MISSING_PARENT"],
  ], { [field]: `r."${field}"` });
}
const deletedSets = ctes.map(cte => cte.slice(0, cte.indexOf(" AS")));
define("clear_technician", "ServiceOrder", "o", [[`NOT ${has("bad_order", "o.id")}
  AND o."technicianId" IS NOT NULL AND NOT ${matches("User", 'o."technicianId"', 'o."tenantId"')}`, "INVALID_OPTIONAL_ASSIGNMENT"]],
{ tenantId: 'o."tenantId"', technicianId: 'o."technicianId"' }, "CLEAR_TECHNICIAN");
const extraSets = ["clear_technician"];
for (const [index, [type, token, parent, field]] of OUTBOX_CHAINS.entries()) {
  const selected = `NOT ${has("bad_outbox", "e.id")} AND e.type::text='${type}' AND `;
  const set = `outbox_diagnostic_${index}`;
  define(set, "EmailOutbox", "e", [
    [`${selected}NOT ${parentExists(token, 'e."relatedEntityId"')}`, "MISSING_TOKEN_RETAINED"],
    [`${selected}EXISTS (SELECT 1 FROM ${table(token)} r WHERE r.id=e."relatedEntityId"
      AND NOT ${parentExists(parent, `r."${field}"`)})`, "MISSING_TOKEN_PARENT_RETAINED"],
  ], { tenantId: 'e."tenantId"', relatedEntityId: 'e."relatedEntityId"' }, "DIAGNOSTIC");
  extraSets.push(set);
}
define("unknown_outbox", "EmailOutbox", "e", [[`e.type::text NOT IN (${OUTBOX_CHAINS.map(([type]) => `'${type}'`).join(",")})`, "UNKNOWN_OUTBOX_TYPE"]], {}, "ABORT");
const identityJoin = `${table("CustomerAccount")} a JOIN ${table("User")} u
  ON a."tenantId"=u."tenantId" AND lower(a.email)=lower(u.email)
  JOIN ${table("Tenant")} t ON t.id=u."tenantId"
  JOIN ${table("Customer")} c ON c.id=a."customerId" AND c."tenantId"=a."tenantId"`;
define("ambiguous_user", "User", "u", [["true", "AMBIGUOUS_IDENTITY"]], { tenantId: 'u."tenantId"', customerAccountId: "a.id" }, "ABORT", identityJoin);
define("ambiguous_account", "CustomerAccount", "a", [["true", "AMBIGUOUS_IDENTITY"]], { tenantId: 'a."tenantId"', userId: "u.id" }, "ABORT", identityJoin);
export const PREFLIGHT_SQL = `WITH ${ctes.join(",\n")}
  ${[...deletedSets, ...extraSets, "unknown_outbox", "ambiguous_user", "ambiguous_account"]
    .map(name => `SELECT * FROM ${name}`).join("\nUNION ALL\n")}
  ORDER BY entity,id,operation`;
