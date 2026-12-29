import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, beforeEach, test } from "node:test";

const projectId = "demo-nexaris";
const firestoreHost = process.env.FIRESTORE_EMULATOR_HOST || "";
const localHost = (value) => value && ["127.0.0.1", "localhost", "[::1]", "::1"].includes(new URL(`http://${value.replace(/^https?:\/\//, "")}`).hostname);
if (!localHost(firestoreHost)) throw new Error("Refusing diagnostic finance tests without the local Firestore Emulator.");

class ApiError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

const functionsRequire = createRequire(new URL("../functions/index.js", import.meta.url));
const { deleteApp, initializeApp } = functionsRequire("firebase-admin/app");
const { FieldValue, getFirestore } = functionsRequire("firebase-admin/firestore");
const { parseNexaLocalDateRange } = functionsRequire("./nexa-admin-date.js");
const createNexaAdminDiagnosticOrderFunctions = functionsRequire("./nexa-admin-diagnostic-orders.js");
const app = initializeApp({ projectId }, "nexa-admin-diagnostic-finance-tests");
const db = getFirestore(app);
const adminUid = "nexa-diagnostic-finance-admin";
const endpoints = createNexaAdminDiagnosticOrderFunctions({
  db,
  FieldValue,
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
});

async function clearFirestoreEmulator() {
  const response = await fetch(`http://${firestoreHost}/emulator/v1/projects/${projectId}/databases/(default)/documents`, { method: "DELETE" });
  assert.equal(response.ok, true, "Firestore Emulator must be available and clearable.");
}

function makeRequest({ uid = adminUid, from = "2026-01-01", to = "2026-01-03" } = {}) {
  return { method: "GET", authUid: uid, query: { from, to }, get() { return undefined; } };
}

function makeResponse() {
  return {
    headers: {}, statusCode: 200, body: null,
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

test("diagnostic finance reports require an allowlisted administrator", async () => {
  const anonymous = await call(endpoints.nexaAdminDiagnosticFinanceReport, { uid: "" });
  assert.equal(anonymous.statusCode, 401);
  const denied = await call(endpoints.nexaAdminDiagnosticFinanceReport, { uid: "regular-user" });
  assert.equal(denied.statusCode, 403);
  process.env.NEXA_ADMIN_UIDS = "";
  const unconfigured = await call(endpoints.nexaAdminDiagnosticFinanceReport);
  assert.equal(unconfigured.statusCode, 503);
  assert.equal((await db.collection("adminAuditLogs").get()).size, 0);
});

test("diagnostic finance aggregates the selected days without patient or exam data", async () => {
  const period = parseNexaLocalDateRange("2026-01-01", "2026-01-03");
  assert.ok(period);
  await Promise.all([
    db.collection("nexaOrders").doc("finance_lab_paid_001").set({
      kind: "laboratory", status: "PAID", paymentStatus: "PAID", paymentMethod: "MONCASH",
      amount: 1_000, transactionFee: 50, totalAmount: 1_050, refundStatus: "COMPLETED",
      refundMethod: "CASH_MANUAL", refundedAmount: 1_000, patientUid: "PRIVATE_PATIENT_UID",
      patientNumber: "PRIVATE_NMC", items: [{ name: "PRIVATE_EXAM_NAME" }], createdAt: new Date("2026-01-01T13:00:00.000Z"),
    }),
    db.collection("nexaOrders").doc("finance_lab_pending_002").set({
      kind: "laboratory", status: "PENDING_PAYMENT", paymentStatus: "PENDING", paymentMethod: "MONCASH",
      amount: 300, transactionFee: 15, totalAmount: 315, patientUid: "PRIVATE_PATIENT_UID_2",
      createdAt: new Date("2026-01-02T13:00:00.000Z"),
    }),
    db.collection("nexaOrders").doc("finance_imaging_paid_003").set({
      kind: "imaging", status: "PAID", paymentStatus: "PAID", paymentMethod: "SMART_WALLET",
      amount: 2_000, transactionFee: 100, totalAmount: 2_100, patientUid: "PRIVATE_PATIENT_UID_3",
      createdAt: new Date("2026-01-03T23:59:00.000Z"),
    }),
    db.collection("nexaOrders").doc("finance_imaging_outside_004").set({
      kind: "imaging", status: "PAID", paymentStatus: "PAID", amount: 90_000,
      createdAt: period.toExclusiveDate,
    }),
    db.collection("nexaOrders").doc("finance_pharmacy_outside_005").set({
      kind: "pharmacy", status: "PAID", paymentStatus: "PAID", amount: 50_000,
      createdAt: new Date("2026-01-02T14:00:00.000Z"),
    }),
  ]);

  const response = await call(endpoints.nexaAdminDiagnosticFinanceReport);

  assert.equal(response.statusCode, 200, JSON.stringify(response.body));
  const report = response.body.report;
  assert.deepEqual(report.period, { from: "2026-01-01", to: "2026-01-03", timeZone: "America/Port-au-Prince" });
  assert.equal(report.orderCount, 3);
  assert.equal(report.confirmedPaymentCount, 2);
  assert.equal(report.grossServiceAmount, 3_000);
  assert.equal(report.transactionFeesForNexaris, 150);
  assert.equal(report.grossTotalCharged, 3_150);
  assert.equal(report.refundedServiceAmount, 1_000);
  assert.equal(report.byService.laboratory.orderCount, 2);
  assert.equal(report.byService.laboratory.confirmedPaymentCount, 1);
  assert.equal(report.byService.imaging.orderCount, 1);
  const serialized = JSON.stringify(report);
  for (const privateValue of ["PRIVATE_PATIENT_UID", "PRIVATE_NMC", "PRIVATE_EXAM_NAME", "90_000", "50_000"]) {
    assert.equal(serialized.includes(privateValue), false, `Report must omit ${privateValue}.`);
  }
  const audit = await db.collection("adminAuditLogs").where("action", "==", "diagnostic_finance_report_viewed").get();
  assert.equal(audit.size, 1);
  assert.equal(audit.docs[0].get("actorUid"), adminUid);
  assert.equal(audit.docs[0].get("orderCount"), 3);
});

test("diagnostic finance rejects malformed or overlong report periods", async () => {
  const malformed = await call(endpoints.nexaAdminDiagnosticFinanceReport, { from: "2026-02-30", to: "2026-03-01" });
  const tooLong = await call(endpoints.nexaAdminDiagnosticFinanceReport, { from: "2026-01-01", to: "2026-02-01" });
  assert.equal(malformed.statusCode, 400);
  assert.equal(tooLong.statusCode, 400);
  assert.equal((await db.collection("adminAuditLogs").get()).size, 0);
});
