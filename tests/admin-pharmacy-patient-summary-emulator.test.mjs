import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, beforeEach, test } from "node:test";

process.env.NODE_ENV = "test";
process.env.FIREBASE_PROJECT_ID = "demo-nexaris";
process.env.FIRESTORE_EMULATOR_HOST ||= "127.0.0.1:8080";

const projectId = "demo-nexaris";
const firestoreHost = process.env.FIRESTORE_EMULATOR_HOST;
const isLocal = (value) => value && ["127.0.0.1", "localhost", "[::1]", "::1"].includes(new URL(`http://${value.replace(/^https?:\/\//, "")}`).hostname);
if (!isLocal(firestoreHost)) throw new Error("Refusing pharmacy patient summary tests without the local Firestore Emulator.");

const functionsRequire = createRequire(new URL("../functions/index.js", import.meta.url));
const { deleteApp, initializeApp } = functionsRequire("firebase-admin/app");
const { FieldValue, getFirestore } = functionsRequire("firebase-admin/firestore");
const createNexaAdminPharmacyFunctions = functionsRequire("./nexa-admin-pharmacy.js");
const app = initializeApp({ projectId }, "nexa-admin-pharmacy-patient-summary-tests");
const db = getFirestore(app);
const adminUid = "nexa-pharmacy-summary-admin";
const patientUid = "nexa-pharmacy-summary-patient";

const endpoints = createNexaAdminPharmacyFunctions({
  db,
  auth: {},
  FieldValue,
  ApiError: class ApiError extends Error {
    constructor(status, code, message) { super(message); this.status = status; this.code = code; }
  },
  requireUser: async (req) => {
    if (!req.authUid) throw new Error("Missing test admin UID.");
    return { uid: req.authUid };
  },
  requireAppCheckToken: async () => {},
  enforceUserRateLimit: async () => {},
  setCors: () => true,
  fail: (res, status, code, message) => res.status(status).json({ ok: false, code, message }),
  logger: { error() {} },
  createNexaNotification: async () => {},
});

function makeRequest({ uid = adminUid, method = "GET", query = {} } = {}) {
  const rawBody = Buffer.from("{}");
  return { authUid: uid, method, query, body: {}, rawBody, get: () => String(rawBody.length) };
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

async function clearFirestoreEmulator() {
  const response = await fetch(`http://${firestoreHost}/emulator/v1/projects/${projectId}/databases/(default)/documents`, { method: "DELETE" });
  assert.equal(response.ok, true, "Firestore Emulator must be available and clearable.");
}

beforeEach(async () => {
  process.env.NEXA_ADMIN_UIDS = adminUid;
  await clearFirestoreEmulator();
});

after(async () => {
  await deleteApp(app);
});

test("queries only this patient's NEXA pharmacy orders and writes an anonymized access audit", async () => {
  await db.collection("patientProfiles").doc(patientUid).set({ role: "patient", displayName: "Patient synthétique" });
  await db.collection("nexaOrders").doc("summary-pharmacy-paid-001").set({
    patientUid, kind: "pharmacy", paymentStatus: "PAID", amount: 1_500, transactionFee: 53,
    createdAt: new Date("2026-12-20T10:00:00.000Z"),
    items: [{ name: "Médicament confidentiel" }],
  });
  await db.collection("nexaOrders").doc("summary-pharmacy-refunded-001").set({
    patientUid, kind: "pharmacy", paymentStatus: "REFUNDED", status: "REFUNDED", amount: 500,
    refundedAmount: 500, createdAt: new Date("2026-12-22T10:00:00.000Z"),
  });
  await db.collection("nexaOrders").doc("summary-other-patient-001").set({
    patientUid: "another-nexa-patient", kind: "pharmacy", paymentStatus: "PAID", amount: 9_999,
    createdAt: new Date("2026-12-24T10:00:00.000Z"),
  });
  await db.collection("nexaOrders").doc("summary-laboratory-order-001").set({
    patientUid, kind: "laboratory", paymentStatus: "PAID", amount: 3_500,
    createdAt: new Date("2026-12-25T10:00:00.000Z"),
  });

  const response = await call(endpoints.nexaAdminPharmacyPatientSummary, makeRequest({ query: { patientUid } }));
  assert.equal(response.statusCode, 200, JSON.stringify(response.body));
  assert.deepEqual(response.body.summary, {
    orderCount: 2,
    totalSpent: 2_000,
    refundedAmount: 500,
    lastOrderAt: "2026-12-22T10:00:00.000Z",
    currency: "HTG",
  });
  assert.equal(JSON.stringify(response.body).includes("Médicament confidentiel"), false);
  assert.equal(JSON.stringify(response.body).includes(patientUid), false);
  const audit = await db.collection("adminAuditLogs").get();
  assert.equal(audit.size, 1);
  assert.equal(audit.docs[0].get("action"), "pharmacy_patient_summary_viewed");
  assert.equal(audit.docs[0].get("patientUidHash").length, 24);
  assert.equal(JSON.stringify(audit.docs[0].data()).includes(patientUid), false);
});
