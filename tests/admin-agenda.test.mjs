import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, beforeEach, test } from "node:test";

const projectId = "demo-nexaris";
const firestoreHost = process.env.FIRESTORE_EMULATOR_HOST || "";
const localHost = (value) => value && ["127.0.0.1", "localhost", "[::1]", "::1"].includes(new URL(`http://${value.replace(/^https?:\/\//, "")}`).hostname);
if (!localHost(firestoreHost)) throw new Error("Refusing admin agenda tests without the local Firestore Emulator.");

class ApiError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

const functionsRequire = createRequire(new URL("../functions/index.js", import.meta.url));
const { deleteApp, initializeApp } = functionsRequire("firebase-admin/app");
const { FieldValue, Timestamp, getFirestore } = functionsRequire("firebase-admin/firestore");
const { parseNexaLocalDateRange } = functionsRequire("./nexa-admin-date.js");
const createNexaAdminFunctions = functionsRequire("./nexa-admin.js");
const app = initializeApp({ projectId }, "nexa-admin-agenda-tests");
const db = getFirestore(app);
const adminUid = "nexa-agenda-admin";
const endpoints = createNexaAdminFunctions({
  db,
  FieldValue,
  Timestamp,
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

function makeRequest({ uid = adminUid, from = "2026-01-01", to = "2026-01-03", cursor = "" } = {}) {
  return { method: "GET", authUid: uid, query: { from, to, ...(cursor ? { cursor } : {}) }, get() { return undefined; } };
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

test("admin agenda requires the NEXA allowlist and a valid date range", async () => {
  const anonymous = await call(endpoints.nexaAdminAgenda, { uid: "" });
  assert.equal(anonymous.statusCode, 401);
  const denied = await call(endpoints.nexaAdminAgenda, { uid: "regular-user" });
  assert.equal(denied.statusCode, 403);
  const malformed = await call(endpoints.nexaAdminAgenda, { from: "2026-02-30", to: "2026-03-01" });
  assert.equal(malformed.statusCode, 400);
  assert.equal(malformed.body.code, "invalid-agenda-period");
  assert.equal((await db.collection("adminAuditLogs").get()).size, 0);
});

test("agenda pages appointments by scheduled time and omit patient and clinical data", async () => {
  const period = parseNexaLocalDateRange("2026-01-01", "2026-01-03");
  assert.ok(period);
  const appointments = Array.from({ length: 31 }, (_, index) => {
    const minute = String(index).padStart(2, "0");
    return db.collection("appointments").doc(`agenda_test_${String(index).padStart(12, "0")}`).set({
      startsAt: `2026-01-02T10:${minute}:00.000Z`,
      endsAt: `2026-01-02T11:${minute}:00.000Z`,
      providerName: `Professionnel NEXA ${index}`,
      bookingType: index % 2 ? "teleconsultation" : "home_visit",
      status: "PAID", paymentStatus: "PAID", paymentMethod: "MONCASH",
      amount: 1_000 + index, transactionFee: 50, totalAmount: 1_050 + index, currency: "HTG",
      homeVisitServiceId: "vital_signs", homeVisitMissionStatus: "CONFIRMED",
      patientUid: `PRIVATE_PATIENT_${index}`, patientNumber: `PRIVATE_NMC_${index}`,
      clinicalContent: "PRIVATE_CLINICAL_NOTE",
    });
  });
  appointments.push(db.collection("appointments").doc("agenda_outside_period_001").set({ startsAt: period.toExclusiveDate.toISOString(), status: "PAID" }));
  await Promise.all(appointments);

  const firstPage = await call(endpoints.nexaAdminAgenda);
  assert.equal(firstPage.statusCode, 200, JSON.stringify(firstPage.body));
  assert.equal(firstPage.body.appointments.length, 30);
  assert.equal(typeof firstPage.body.nextCursor, "string");
  assert.equal(firstPage.body.appointments[0].startsAt, "2026-01-02T10:00:00.000Z");
  assert.equal(Object.hasOwn(firstPage.body.appointments[0], "patientUid"), false);
  const serialized = JSON.stringify(firstPage.body);
  assert.equal(serialized.includes("PRIVATE_PATIENT_"), false);
  assert.equal(serialized.includes("PRIVATE_NMC_"), false);
  assert.equal(serialized.includes("PRIVATE_CLINICAL_NOTE"), false);

  const secondPage = await call(endpoints.nexaAdminAgenda, { cursor: firstPage.body.nextCursor });
  assert.equal(secondPage.statusCode, 200, JSON.stringify(secondPage.body));
  assert.equal(secondPage.body.appointments.length, 1);
  assert.equal(secondPage.body.nextCursor, null);
  const audits = await db.collection("adminAuditLogs").where("action", "==", "admin_agenda_listed").get();
  assert.equal(audits.size, 2);
});

test("agenda rejects a cursor outside the selected period", async () => {
  await db.collection("appointments").doc("agenda_cursor_outside_001").set({ startsAt: "2026-01-04T10:00:00.000Z" });
  const response = await call(endpoints.nexaAdminAgenda, { cursor: "agenda_cursor_outside_001" });
  assert.equal(response.statusCode, 400);
  assert.equal(response.body.code, "invalid-agenda-cursor");
  assert.equal((await db.collection("adminAuditLogs").get()).size, 0);
});
