import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import createNexaAdminPharmacyFunctions from "../functions/nexa-admin-pharmacy.js";

process.env.NODE_ENV = "test";

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const roles = new Map();
const auditEntries = [];
const knownUsers = new Map();

function makeDocument(id, data) {
  return {
    id,
    path: `nexaAdminStaffRoles/${id}`,
    exists: Boolean(data),
    data: () => data ? structuredClone(data) : undefined,
  };
}

function makeDatabase() {
  const db = {
    collection(name) {
      if (name === "adminAuditLogs") {
        return {
          doc() {
            return { create: async (entry) => { auditEntries.push(structuredClone(entry)); } };
          },
        };
      }
      const collection = {
        doc(id) {
          return {
            id,
            path: `${name}/${id}`,
            get: async () => makeDocument(id, roles.get(id)),
          };
        },
        where(field, operator, value) {
          assert.equal(field, "role");
          assert.equal(operator, "==");
          const query = { after: "", limitValue: 0, role: value };
          query.orderBy = () => query;
          query.startAfter = (cursor) => { query.after = cursor; return query; };
          query.limit = (limit) => { query.limitValue = limit; return query; };
          query.get = async () => {
            const docs = [...roles.entries()]
              .filter(([, data]) => data.role === query.role)
              .sort(([left], [right]) => left.localeCompare(right))
              .filter(([uid]) => !query.after || uid > query.after)
              .slice(0, query.limitValue)
              .map(([uid, data]) => makeDocument(uid, data));
            return { docs, size: docs.length };
          };
          return query;
        },
      };
      return collection;
    },
    runTransaction: async (operation) => operation({
      get: async (reference) => makeDocument(reference.id, roles.get(reference.id)),
      set: (reference, data) => roles.set(reference.id, structuredClone(data)),
    }),
  };
  return db;
}

const rootUid = "nexa-root-user";
const functions = createNexaAdminPharmacyFunctions({
  db: makeDatabase(),
  auth: {
    getUser: async (uid) => {
      if (uid.includes("@")) throw Object.assign(new Error("Invalid UID"), { code: "auth/invalid-uid" });
      const user = knownUsers.get(uid);
      if (!user) throw Object.assign(new Error("User not found"), { code: "auth/user-not-found" });
      return user;
    },
  },
  FieldValue: { serverTimestamp: () => new Date("2026-12-29T12:00:00.000Z") },
  ApiError,
  requireUser: async (request) => {
    if (!request.user) throw new ApiError(401, "authentication-required", "Connexion requise.");
    return request.user;
  },
  requireAppCheckToken: async () => {},
  enforceUserRateLimit: async () => {},
  setCors: () => true,
  fail: (response, status, code, message) => response.status(status).json({ ok: false, code, message }),
  logger: { error() {} },
  createNexaNotification: async () => {},
});

function makeRequest(user, method = "GET", body, query = {}) {
  return {
    user,
    method,
    query,
    body,
    rawBody: undefined,
    get: () => "0",
  };
}

function makeResponse() {
  return {
    statusCode: 200,
    headers: {},
    set(key, value) { this.headers[key] = value; return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    end() { return this; },
  };
}

async function call(handler, request) {
  const response = makeResponse();
  await handler(request, response);
  return response;
}

beforeEach(() => {
  roles.clear();
  auditEntries.length = 0;
  knownUsers.clear();
  process.env.NEXA_ADMIN_UIDS = rootUid;
  knownUsers.set("pharmacy-staff-user", { uid: "pharmacy-staff-user", disabled: false, email: "not-returned@example.test" });
  knownUsers.set("disabled-staff-user", { uid: "disabled-staff-user", disabled: true });
});

test("dashboard access stays root-only until a NEXA pharmacy role is explicitly assigned", async () => {
  const rootResponse = await call(functions.nexaAdminDashboardAccess, makeRequest({ uid: rootUid }));
  assert.equal(rootResponse.statusCode, 200);
  assert.equal(rootResponse.body.scope, "ROOT");

  const deniedResponse = await call(functions.nexaAdminDashboardAccess, makeRequest({ uid: "pharmacy-staff-user" }));
  assert.equal(deniedResponse.statusCode, 403);
  assert.equal(deniedResponse.body.code, "administrator-required");

  roles.set("pharmacy-staff-user", { uid: "pharmacy-staff-user", role: "pharmacy_admin", status: "ACTIVE" });
  const pharmacyResponse = await call(functions.nexaAdminDashboardAccess, makeRequest({ uid: "pharmacy-staff-user" }));
  assert.equal(pharmacyResponse.statusCode, 200);
  assert.equal(pharmacyResponse.body.scope, "PHARMACY");
  const pharmacySettings = await call(functions.nexaAdminPharmacySettings, makeRequest({ uid: "pharmacy-staff-user" }));
  assert.equal(pharmacySettings.statusCode, 200, JSON.stringify(pharmacySettings.body));
  assert.equal(pharmacySettings.body.settings.lowStockDefault, 5);
  const pharmacyFinancialReport = await call(functions.nexaAdminPharmacyReport, makeRequest({ uid: "pharmacy-staff-user" }, "GET", undefined, { from: "2026-12-01", to: "2026-12-29" }));
  assert.equal(pharmacyFinancialReport.statusCode, 403);
  assert.equal(pharmacyFinancialReport.body.code, "administrator-required");
  const pharmacyIncidents = await call(functions.nexaAdminPharmacyIncidents, makeRequest({ uid: "pharmacy-staff-user" }));
  assert.equal(pharmacyIncidents.statusCode, 403);
  assert.equal(pharmacyIncidents.body.code, "administrator-required");

  roles.set("pharmacy-staff-user", { uid: "pharmacy-staff-user", role: "pharmacy_admin", status: "SUSPENDED" });
  const suspendedResponse = await call(functions.nexaAdminDashboardAccess, makeRequest({ uid: "pharmacy-staff-user" }));
  assert.equal(suspendedResponse.statusCode, 403);
  const suspendedPharmacyResponse = await call(functions.nexaAdminPharmacySettings, makeRequest({ uid: "pharmacy-staff-user" }));
  assert.equal(suspendedPharmacyResponse.statusCode, 403);
});

test("only a root admin can grant a pharmacy role to an existing active Auth user", async () => {
  const denied = await call(functions.nexaAdminPharmacyStaffRoles, makeRequest({ uid: "pharmacy-staff-user" }, "POST", {
    action: "GRANT", uid: "pharmacy-staff-user", role: "pharmacy_admin",
  }));
  assert.equal(denied.statusCode, 403);
  const deniedListing = await call(functions.nexaAdminPharmacyStaffRoles, makeRequest({ uid: "pharmacy-staff-user" }));
  assert.equal(deniedListing.statusCode, 403);

  const granted = await call(functions.nexaAdminPharmacyStaffRoles, makeRequest({ uid: rootUid }, "POST", {
    action: "GRANT", uid: "pharmacy-staff-user", role: "pharmacy_admin",
  }));
  assert.equal(granted.statusCode, 200, JSON.stringify(granted.body));
  assert.equal(granted.body.status, "ACTIVE");
  assert.equal(roles.get("pharmacy-staff-user").role, "pharmacy_admin");
  const updateAuditCount = auditEntries.filter((entry) => entry.action === "pharmacy_staff_role_updated").length;
  const repeatedGrant = await call(functions.nexaAdminPharmacyStaffRoles, makeRequest({ uid: rootUid }, "POST", {
    action: "GRANT", uid: "pharmacy-staff-user", role: "pharmacy_admin",
  }));
  assert.equal(repeatedGrant.body.alreadyApplied, true);
  assert.equal(auditEntries.filter((entry) => entry.action === "pharmacy_staff_role_updated").length, updateAuditCount);

  const access = await call(functions.nexaAdminDashboardAccess, makeRequest({ uid: "pharmacy-staff-user" }));
  assert.equal(access.body.scope, "PHARMACY");

  const listing = await call(functions.nexaAdminPharmacyStaffRoles, makeRequest({ uid: rootUid }));
  assert.equal(listing.statusCode, 200);
  assert.deepEqual(listing.body.staff.map(({ uid, role, status }) => ({ uid, role, status })), [
    { uid: "pharmacy-staff-user", role: "pharmacy_admin", status: "ACTIVE" },
  ]);
  assert.equal(JSON.stringify(listing.body).includes("not-returned@example.test"), false);
  assert.equal(auditEntries.some((entry) => entry.action === "pharmacy_staff_role_updated" && entry.targetUid === "pharmacy-staff-user"), true);
});

test("staff roles reject missing, disabled, malformed and root-target accounts", async () => {
  const grant = (uid, role = "pharmacy_admin") => call(functions.nexaAdminPharmacyStaffRoles, makeRequest({ uid: rootUid }, "POST", {
    action: "GRANT", uid, role,
  }));

  assert.equal((await grant("missing-auth-user")).statusCode, 404);
  assert.equal((await grant("disabled-staff-user")).statusCode, 409);
  assert.equal((await grant("pharmacy@example.test")).statusCode, 400);
  assert.equal((await grant("not-a-valid/uid")).statusCode, 400);
  assert.equal((await grant("pharmacy-staff-user", "platform_admin")).statusCode, 400);
  assert.equal((await grant(rootUid)).statusCode, 409);
  assert.equal(roles.size, 0);
});

test("suspension and revocation immediately remove pharmacy dashboard access", async () => {
  roles.set("pharmacy-staff-user", { uid: "pharmacy-staff-user", role: "pharmacy_admin", status: "ACTIVE" });
  const suspended = await call(functions.nexaAdminPharmacyStaffRoles, makeRequest({ uid: rootUid }, "POST", {
    action: "SUSPEND", uid: "pharmacy-staff-user",
  }));
  assert.equal(suspended.statusCode, 200);
  assert.equal((await call(functions.nexaAdminDashboardAccess, makeRequest({ uid: "pharmacy-staff-user" }))).statusCode, 403);

  const reactivated = await call(functions.nexaAdminPharmacyStaffRoles, makeRequest({ uid: rootUid }, "POST", {
    action: "GRANT", uid: "pharmacy-staff-user", role: "pharmacy_admin",
  }));
  assert.equal(reactivated.statusCode, 200);
  assert.equal((await call(functions.nexaAdminDashboardAccess, makeRequest({ uid: "pharmacy-staff-user" }))).body.scope, "PHARMACY");

  const revoked = await call(functions.nexaAdminPharmacyStaffRoles, makeRequest({ uid: rootUid }, "POST", {
    action: "REVOKE", uid: "pharmacy-staff-user",
  }));
  assert.equal(revoked.statusCode, 200);
  assert.equal((await call(functions.nexaAdminDashboardAccess, makeRequest({ uid: "pharmacy-staff-user" }))).statusCode, 403);
});
