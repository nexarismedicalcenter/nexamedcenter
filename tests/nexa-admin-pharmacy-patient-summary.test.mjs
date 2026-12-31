import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import createNexaAdminPharmacyFunctions from "../functions/nexa-admin-pharmacy.js";

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const rootUid = "nexa-root-summary-user";
const patientUid = "nexa-patient-summary-user";
const profiles = new Map();
const orders = [];
const auditEntries = [];
let orderQueryCount = 0;
let selectedOrderFields = [];

function makeDocument(id, data) {
  return {
    id,
    exists: Boolean(data),
    data: () => data ? structuredClone(data) : undefined,
  };
}

function makeDatabase() {
  return {
    collection(name) {
      if (name === "patientProfiles") {
        return {
          doc(id) {
            return { id, get: async () => makeDocument(id, profiles.get(id)) };
          },
        };
      }
      if (name === "nexaOrders") {
        const query = { filters: [], requestedLimit: 0 };
        query.where = (field, operator, value) => {
          query.filters.push({ field, operator, value });
          return query;
        };
        query.limit = (value) => {
          query.requestedLimit = value;
          return query;
        };
        query.select = (...fields) => {
          selectedOrderFields = fields;
          return query;
        };
        query.get = async () => {
          orderQueryCount += 1;
          const matches = orders.filter((order) => query.filters.every(({ field, operator, value }) => {
            assert.equal(operator, "==");
            return order[field] === value;
          }));
          const docs = matches.slice(0, query.requestedLimit).map((order, index) => makeDocument(`order-${index}`, order));
          return { docs, size: docs.length };
        };
        return query;
      }
      if (name === "adminAuditLogs") {
        return {
          doc() {
            return { create: async (entry) => { auditEntries.push(structuredClone(entry)); } };
          },
        };
      }
      throw new Error(`Unexpected collection: ${name}`);
    },
  };
}

const functions = createNexaAdminPharmacyFunctions({
  db: makeDatabase(),
  auth: {},
  FieldValue: { serverTimestamp: () => new Date("2026-12-31T12:00:00.000Z") },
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

function makeRequest({ uid = rootUid, method = "GET", query = {} } = {}) {
  return { user: { uid }, method, query, body: undefined, rawBody: undefined, get: () => "0" };
}

function makeResponse() {
  return {
    statusCode: 200,
    headers: {},
    set(name, value) { this.headers[name] = value; return this; },
    status(value) { this.statusCode = value; return this; },
    json(value) { this.body = value; return this; },
    end() { return this; },
  };
}

async function call(handler, request) {
  const response = makeResponse();
  await handler(request, response);
  return response;
}

beforeEach(() => {
  profiles.clear();
  orders.length = 0;
  auditEntries.length = 0;
  orderQueryCount = 0;
  selectedOrderFields = [];
  process.env.NEXA_ADMIN_UIDS = rootUid;
});

test("returns only order, service, refund and last-order totals for one patient's NEXA pharmacy orders", async () => {
  profiles.set(patientUid, { role: "patient", displayName: "Patient synthétique" });
  orders.push(
    { patientUid, kind: "pharmacy", paymentStatus: "PAID", amount: 1_500, transactionFee: 53, totalAmount: 1_553, createdAt: new Date("2026-12-20T10:00:00.000Z") },
    { patientUid, kind: "pharmacy", paymentStatus: "REFUNDED", status: "REFUNDED", amount: 500, transactionFee: 18, refundedAmount: 500, createdAt: new Date("2026-12-22T10:00:00.000Z") },
    { patientUid, kind: "pharmacy", paymentStatus: "PENDING", amount: 300, createdAt: new Date("2026-12-23T10:00:00.000Z") },
    { patientUid: "another-nexa-patient", kind: "pharmacy", paymentStatus: "PAID", amount: 9_999, createdAt: new Date("2026-12-24T10:00:00.000Z") },
    { patientUid, kind: "laboratory", paymentStatus: "PAID", amount: 3_500, createdAt: new Date("2026-12-25T10:00:00.000Z") },
  );

  const response = await call(functions.nexaAdminPharmacyPatientSummary, makeRequest({ query: { patientUid } }));
  assert.equal(response.statusCode, 200, JSON.stringify(response.body));
  assert.deepEqual(response.body.summary, {
    orderCount: 3,
    totalSpent: 2_000,
    refundedAmount: 500,
    lastOrderAt: "2026-12-23T10:00:00.000Z",
    currency: "HTG",
  });
  assert.deepEqual(Object.keys(response.body).sort(), ["ok", "summary"]);
  assert.equal(orderQueryCount, 1);
  assert.deepEqual(selectedOrderFields, ["paymentStatus", "amount", "refundedAmount", "createdAt"]);
  assert.equal(auditEntries.length, 1);
  assert.equal(auditEntries[0].action, "pharmacy_patient_summary_viewed");
  assert.equal(auditEntries[0].patientUidHash.length, 24);
  assert.equal(JSON.stringify(auditEntries[0]).includes(patientUid), false);
});

test("only a root admin can read the patient pharmacy summary", async () => {
  profiles.set(patientUid, { role: "patient" });
  const response = await call(functions.nexaAdminPharmacyPatientSummary, makeRequest({ uid: "nexa-pharmacy-staff", query: { patientUid } }));
  assert.equal(response.statusCode, 403);
  assert.equal(response.body.code, "administrator-required");
  assert.equal(orderQueryCount, 0);
  assert.equal(auditEntries.length, 0);
});

test("rejects invalid or unknown patient references without querying orders", async () => {
  const invalid = await call(functions.nexaAdminPharmacyPatientSummary, makeRequest({ query: { patientUid: "bad" } }));
  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.body.code, "invalid-pharmacy-patient");

  const missing = await call(functions.nexaAdminPharmacyPatientSummary, makeRequest({ query: { patientUid } }));
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.body.code, "pharmacy-patient-not-found");
  assert.equal(orderQueryCount, 0);
  assert.equal(auditEntries.length, 0);
});

test("refuses an incomplete summary when the patient's order history exceeds the safe read limit", async () => {
  profiles.set(patientUid, { role: "patient" });
  for (let index = 0; index < 2_001; index += 1) {
    orders.push({ patientUid, kind: "pharmacy", paymentStatus: "PAID", amount: 10, createdAt: new Date(1_700_000_000_000 + index) });
  }
  const response = await call(functions.nexaAdminPharmacyPatientSummary, makeRequest({ query: { patientUid } }));
  assert.equal(response.statusCode, 400);
  assert.equal(response.body.code, "pharmacy-patient-summary-too-large");
  assert.equal(auditEntries.length, 0);
});
