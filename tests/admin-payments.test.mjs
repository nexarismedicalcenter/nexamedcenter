import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, beforeEach, test } from "node:test";

const projectId = "demo-nexaris";
const firestoreHost = process.env.FIRESTORE_EMULATOR_HOST || "";
const localHost = (value) => value && ["127.0.0.1", "localhost", "[::1]", "::1"].includes(new URL(`http://${value.replace(/^https?:\/\//, "")}`).hostname);
if (!localHost(firestoreHost)) throw new Error("Refusing admin payment tests without the local Firestore Emulator.");

class ApiError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

const functionsRequire = createRequire(new URL("../functions/index.js", import.meta.url));
const { deleteApp, initializeApp } = functionsRequire("firebase-admin/app");
const { FieldValue, Timestamp, getFirestore } = functionsRequire("firebase-admin/firestore");
const createNexaAdminFunctions = functionsRequire("./nexa-admin.js");
const app = initializeApp({ projectId }, "nexa-admin-payments-tests");
const db = getFirestore(app);
const adminUid = "nexa-payments-admin";
const endpoints = createNexaAdminFunctions({
  db,
  FieldValue,
  storage: { bucket: () => ({}) },
  ApiError,
  requireUser: async (req) => {
    if (!req.authUid) throw new ApiError(401, "authentication-required", "Connexion requise.");
    return { uid: req.authUid };
  },
  requireAppCheckToken: async () => {},
  enforceUserRateLimit: async () => {},
  setCors: (_req, res) => { res.set("Access-Control-Allow-Origin", "https://nexarismedicalcenter.github.io"); return true; },
  fail: (res, status, code, message) => res.status(status).json({ ok: false, code, error: message }),
  logger: { error() {}, warn() {} },
  createNexaNotification: async () => {},
  appointmentPaymentMatches: () => false,
  getTransactionFeePolicy: async () => null,
});

async function clearFirestoreEmulator() {
  const response = await fetch(`http://${firestoreHost}/emulator/v1/projects/${projectId}/databases/(default)/documents`, { method: "DELETE" });
  assert.equal(response.ok, true, "Firestore Emulator must be available and clearable.");
}

function makeRequest({ uid = adminUid, cursor = "", from = "", to = "", exportMode = false } = {}) {
  const query = {};
  if (cursor) query.cursor = cursor;
  if (from) query.from = from;
  if (to) query.to = to;
  if (exportMode) query.export = "1";
  return {
    method: "GET",
    authUid: uid,
    query,
    rawBody: Buffer.from("{}"),
    get(name) { return name.toLowerCase() === "content-length" ? "2" : undefined; },
  };
}

function makeResponse() {
  return {
    headers: {},
    statusCode: 200,
    body: null,
    set(name, value) { this.headers[name] = value; return this; },
    status(value) { this.statusCode = value; return this; },
    json(value) { this.body = value; return this; },
    end() { return this; },
  };
}

async function call(endpoint, options) {
  const response = makeResponse();
  await endpoint(makeRequest(options), response);
  return response;
}

beforeEach(async () => {
  process.env.NEXA_ADMIN_UIDS = adminUid;
  await clearFirestoreEmulator();
});

after(async () => { await deleteApp(app); });

test("payment listing requires the configured NEXA admin", async () => {
  const anonymous = await call(endpoints.nexaAdminPayments, { uid: "" });
  assert.equal(anonymous.statusCode, 401);

  const denied = await call(endpoints.nexaAdminPayments, { uid: "regular-user" });
  assert.equal(denied.statusCode, 403);

  process.env.NEXA_ADMIN_UIDS = "";
  const unconfigured = await call(endpoints.nexaAdminPayments);
  assert.equal(unconfigured.statusCode, 503);
  assert.equal((await db.collection("adminAuditLogs").get()).size, 0);
});

test("payment pages expose financial status but no patient identity or private details", async () => {
  const createdAtBase = Date.UTC(2026, 0, 1);
  for (let index = 0; index < 35; index += 1) {
    const resourceType = index % 2 === 0 ? "appointment" : "laboratory-order";
    const resourcePath = resourceType === "appointment"
      ? `appointments/appointment-${index}`
      : `nexaOrders/order-${index}`;
    await db.collection("paymentIntents").doc(`payment-${String(index).padStart(3, "0")}`).set({
      uid: `private-user-${index}`,
      paymentMethod: "MONCASH",
      resourceType,
      resourcePath,
      amount: 1_500 + index,
      serviceAmount: 1_350 + index,
      transactionFee: 150,
      currency: "HTG",
      status: index % 3 === 0 ? "paid" : "created",
      createdAt: Timestamp.fromMillis(createdAtBase + index * 1_000),
      updatedAt: Timestamp.fromMillis(createdAtBase + index * 1_000),
      patientEmail: `private-${index}@example.test`,
      clinicalDetails: "SYNTHETIC_PRIVATE_CLINICAL_DETAIL",
    });
  }

  const firstPage = await call(endpoints.nexaAdminPayments);
  assert.equal(firstPage.statusCode, 200, JSON.stringify(firstPage.body));
  assert.equal(firstPage.body.payments.length, 30);
  assert.equal(typeof firstPage.body.nextCursor, "string");
  assert.equal(firstPage.body.payments[0].paymentRef, "payment-034");
  assert.equal(firstPage.body.payments[0].resourceType, "appointment");
  assert.equal(firstPage.body.payments[0].resourceId, "appointment-34");
  assert.equal(firstPage.body.payments[0].amount, 1_534);
  assert.equal(firstPage.body.payments[0].serviceAmount, 1_384);
  assert.equal(firstPage.body.payments[0].transactionFee, 150);
  assert.equal(Object.hasOwn(firstPage.body.payments[0], "uid"), false);
  assert.equal(Object.hasOwn(firstPage.body.payments[0], "patientEmail"), false);
  const serialized = JSON.stringify(firstPage.body);
  assert.equal(serialized.includes("private-user-"), false);
  assert.equal(serialized.includes("private-0@example.test"), false);
  assert.equal(serialized.includes("SYNTHETIC_PRIVATE_CLINICAL_DETAIL"), false);

  const secondPage = await call(endpoints.nexaAdminPayments, { cursor: firstPage.body.nextCursor });
  assert.equal(secondPage.statusCode, 200, JSON.stringify(secondPage.body));
  assert.equal(secondPage.body.payments.length, 5);
  assert.equal(secondPage.body.nextCursor, null);
  const audits = await db.collection("adminAuditLogs").where("action", "==", "admin_payments_listed").get();
  assert.equal(audits.size, 2);
  assert.ok(audits.docs.every((document) => document.get("actorUid") === adminUid));
});

test("invalid payment cursors fail without returning payment data", async () => {
  const response = await call(endpoints.nexaAdminPayments, { cursor: "payment/private" });
  assert.equal(response.statusCode, 400);
  assert.equal(response.body.code, "invalid-payment-cursor");
  assert.equal((await db.collection("adminAuditLogs").get()).size, 0);
});

test("payment period filters use inclusive Haiti calendar days and keep pagination scoped", async () => {
  const values = [
    ["payment-before", Date.parse("2026-01-01T04:59:59.999Z")],
    ["payment-start", Date.parse("2026-01-01T05:00:00.000Z")],
    ["payment-end", Date.parse("2026-01-02T04:59:59.999Z")],
    ["payment-after", Date.parse("2026-01-02T05:00:00.000Z")],
  ];
  for (const [paymentRef, createdAt] of values) {
    await db.collection("paymentIntents").doc(paymentRef).set({
      uid: `private-${paymentRef}`,
      resourceType: "appointment",
      resourcePath: `appointments/${paymentRef}`,
      amount: 1_000,
      serviceAmount: 900,
      transactionFee: 100,
      currency: "HTG",
      status: "paid",
      paymentMethod: "MONCASH",
      createdAt: Timestamp.fromMillis(createdAt),
      updatedAt: Timestamp.fromMillis(createdAt),
    });
  }

  const response = await call(endpoints.nexaAdminPayments, { from: "2026-01-01", to: "2026-01-01" });
  assert.equal(response.statusCode, 200, JSON.stringify(response.body));
  assert.deepEqual(response.body.payments.map((payment) => payment.paymentRef).sort(), ["payment-end", "payment-start"]);
  assert.equal(response.body.period.from, "2026-01-01");
  assert.equal(response.body.period.to, "2026-01-01");
  assert.equal(response.body.period.timeZone, "America/Port-au-Prince");

  const audit = await db.collection("adminAuditLogs").where("action", "==", "admin_payments_listed").get();
  assert.equal(audit.size, 1);
  assert.equal(audit.docs[0].get("timeZone"), "America/Port-au-Prince");
});

test("payment CSV export requires a bounded period and pages 500 records without private fields", async () => {
  const unbounded = await call(endpoints.nexaAdminPayments, { exportMode: true });
  assert.equal(unbounded.statusCode, 400);
  assert.equal(unbounded.body.code, "invalid-payment-period");
  assert.equal((await db.collection("adminAuditLogs").get()).size, 0);

  const createdAt = Timestamp.fromMillis(Date.parse("2026-01-01T15:00:00.000Z"));
  for (let index = 0; index < 501; index += 1) {
    await db.collection("paymentIntents").doc(`export-payment-${String(index).padStart(3, "0")}`).set({
      uid: `private-export-user-${index}`,
      paymentMethod: "MONCASH",
      resourceType: "appointment",
      resourcePath: `appointments/export-appointment-${index}`,
      amount: 1_000,
      serviceAmount: 900,
      transactionFee: 100,
      currency: "HTG",
      status: "paid",
      createdAt,
      patientEmail: `private-export-${index}@example.test`,
    });
  }

  const firstPage = await call(endpoints.nexaAdminPayments, {
    from: "2026-01-01", to: "2026-01-01", exportMode: true,
  });
  assert.equal(firstPage.statusCode, 200, JSON.stringify(firstPage.body));
  assert.equal(firstPage.body.payments.length, 500);
  assert.equal(typeof firstPage.body.nextCursor, "string");
  assert.equal(Object.hasOwn(firstPage.body.payments[0], "uid"), false);
  assert.equal(JSON.stringify(firstPage.body).includes("private-export-"), false);

  const secondPage = await call(endpoints.nexaAdminPayments, {
    from: "2026-01-01", to: "2026-01-01", cursor: firstPage.body.nextCursor, exportMode: true,
  });
  assert.equal(secondPage.statusCode, 200, JSON.stringify(secondPage.body));
  assert.equal(secondPage.body.payments.length, 1);
  assert.equal(secondPage.body.nextCursor, null);
  const audits = await db.collection("adminAuditLogs").where("action", "==", "admin_payments_exported").get();
  assert.equal(audits.size, 2);
  assert.deepEqual(audits.docs.map((document) => document.get("resultCount")).sort((left, right) => left - right), [1, 500]);
  assert.ok(audits.docs.every((document) => document.get("actorUid") === adminUid));
});

test("invalid or overlong payment periods fail before reading payments", async () => {
  const missingEnd = await call(endpoints.nexaAdminPayments, { from: "2026-01-01" });
  assert.equal(missingEnd.statusCode, 400);
  assert.equal(missingEnd.body.code, "invalid-payment-period");

  const tooLong = await call(endpoints.nexaAdminPayments, { from: "2026-01-01", to: "2026-02-01" });
  assert.equal(tooLong.statusCode, 400);
  assert.equal(tooLong.body.code, "invalid-payment-period");
  assert.equal((await db.collection("adminAuditLogs").get()).size, 0);
});
