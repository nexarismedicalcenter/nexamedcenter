import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, beforeEach, test } from "node:test";

const projectId = "demo-nexaris";
const firestoreHost = process.env.FIRESTORE_EMULATOR_HOST || "";
const localHost = (value) => value && ["127.0.0.1", "localhost", "[::1]", "::1"].includes(new URL(`http://${value.replace(/^https?:\/\//, "")}`).hostname);
if (!localHost(firestoreHost)) throw new Error("Refusing doctor pricing tests without the local Firestore Emulator.");

class ApiError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

const functionsRequire = createRequire(new URL("../functions/index.js", import.meta.url));
const { deleteApp, initializeApp } = functionsRequire("firebase-admin/app");
const { FieldValue, getFirestore } = functionsRequire("firebase-admin/firestore");
const createNexaAdminFunctions = functionsRequire("./nexa-admin.js");
const app = initializeApp({ projectId }, "nexa-admin-doctor-pricing-tests");
const db = getFirestore(app);
const adminUid = "nexa-doctor-pricing-admin";
const notifications = [];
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
  createNexaNotification: async (...args) => { notifications.push(args); },
  appointmentPaymentMatches: () => false,
  getTransactionFeePolicy: async () => null,
});

async function clearFirestoreEmulator() {
  const response = await fetch(`http://${firestoreHost}/emulator/v1/projects/${projectId}/databases/(default)/documents`, { method: "DELETE" });
  assert.equal(response.ok, true, "Firestore Emulator must be available and clearable.");
}

function makeRequest({ uid = adminUid, method = "GET", query = {}, body = {} } = {}) {
  const rawBody = Buffer.from(JSON.stringify(body));
  return {
    method,
    authUid: uid,
    query,
    body,
    rawBody,
    get(name) { return name.toLowerCase() === "content-length" ? String(rawBody.length) : undefined; },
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
  notifications.length = 0;
  await clearFirestoreEmulator();
});

after(async () => { await deleteApp(app); });

test("doctor pricing requires an allowlisted admin", async () => {
  assert.equal((await call(endpoints.nexaAdminDoctorPricing, { uid: "" })).statusCode, 401);
  assert.equal((await call(endpoints.nexaAdminDoctorPricing, { uid: "regular-user" })).statusCode, 403);
  process.env.NEXA_ADMIN_UIDS = "";
  assert.equal((await call(endpoints.nexaAdminDoctorPricing)).statusCode, 503);
  assert.equal((await db.collection("adminAuditLogs").get()).size, 0);
});

test("doctor pricing pages expose only verified physician fee fields", async () => {
  const batch = db.batch();
  for (let index = 0; index < 52; index += 1) {
    const uid = `doctor-price-${String(index).padStart(3, "0")}`;
    batch.set(db.collection("providerProfiles").doc(uid), {
      type: "doctor",
      status: index === 3 ? "pending" : "verified",
      clinicalCredentialsVerified: index !== 4,
      publiclyListed: index % 2 === 0,
      profile: { name: `Médecin synthétique ${index}`, specialty: "Médecine générale", indicativeFee: 1_500 + index, publicPhone: "PRIVATE_PHONE", publicBio: "PRIVATE_BIO" },
      email: "PRIVATE_EMAIL",
    });
  }
  batch.set(db.collection("providerProfiles").doc("pharmacy-price-001"), { type: "pharmacy", status: "verified" });
  await batch.commit();

  const first = await call(endpoints.nexaAdminDoctorPricing);
  assert.equal(first.statusCode, 200, JSON.stringify(first.body));
  assert.equal(first.body.doctors.length, 48);
  assert.equal(first.body.hasMore, true);
  assert.equal(typeof first.body.nextCursor, "string");
  assert.equal(first.body.doctors[0].uid, "doctor-price-000");
  assert.equal(first.body.doctors.some((doctor) => doctor.uid === "doctor-price-003" || doctor.uid === "doctor-price-004"), false);
  assert.deepEqual(Object.keys(first.body.doctors[0]).sort(), ["indicativeFee", "name", "publiclyListed", "specialty", "uid"]);

  const second = await call(endpoints.nexaAdminDoctorPricing, { query: { cursor: first.body.nextCursor } });
  assert.equal(second.statusCode, 200, JSON.stringify(second.body));
  assert.equal(second.body.doctors.length, 2);
  assert.equal(second.body.hasMore, false);
});

test("a confirmed fee update is audited, notifies the doctor, and keeps existing records intact", async () => {
  const uid = "doctor-price-edit-001";
  await db.collection("providerProfiles").doc(uid).set({
    type: "doctor",
    status: "verified",
    clinicalCredentialsVerified: true,
    profile: { name: "Médecin synthétique", specialty: "Pédiatrie", indicativeFee: 1_500 },
  });
  await db.collection("appointments").doc("appointment-unchanged-001").set({ providerUid: uid, amount: 1_500 });

  const response = await call(endpoints.nexaAdminDoctorPricing, {
    method: "POST",
    body: { uid, expectedIndicativeFee: 1_500, indicativeFee: 1_800, confirmed: true },
  });
  assert.equal(response.statusCode, 200, JSON.stringify(response.body));
  assert.deepEqual(response.body, { ok: true, uid, previousFee: 1_500, indicativeFee: 1_800, changed: true });
  assert.equal((await db.collection("providerProfiles").doc(uid).get()).get("profile.indicativeFee"), 1_800);
  assert.equal((await db.collection("appointments").doc("appointment-unchanged-001").get()).get("amount"), 1_500);
  const audit = (await db.collection("adminAuditLogs").where("action", "==", "doctor_indicative_fee_updated").get()).docs[0].data();
  assert.equal(audit.actorUid, adminUid);
  assert.equal(audit.previousFee, 1_500);
  assert.equal(audit.indicativeFee, 1_800);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0][0], uid);
});

test("doctor pricing rejects unconfirmed, stale, and unverified updates", async () => {
  const uid = "doctor-price-stale-001";
  await db.collection("providerProfiles").doc(uid).set({
    type: "doctor",
    status: "verified",
    clinicalCredentialsVerified: true,
    profile: { indicativeFee: 1_500 },
  });

  const unconfirmed = await call(endpoints.nexaAdminDoctorPricing, {
    method: "POST", body: { uid, expectedIndicativeFee: 1_500, indicativeFee: 1_800 },
  });
  assert.equal(unconfirmed.statusCode, 400);

  const stale = await call(endpoints.nexaAdminDoctorPricing, {
    method: "POST", body: { uid, expectedIndicativeFee: 1_200, indicativeFee: 1_800, confirmed: true },
  });
  assert.equal(stale.statusCode, 409);
  assert.equal((await db.collection("providerProfiles").doc(uid).get()).get("profile.indicativeFee"), 1_500);

  const unverified = await call(endpoints.nexaAdminDoctorPricing, {
    method: "POST", body: { uid: "doctor-price-pending-001", expectedIndicativeFee: null, indicativeFee: 1_800, confirmed: true },
  });
  assert.equal(unverified.statusCode, 404);
  assert.equal((await db.collection("adminAuditLogs").where("action", "==", "doctor_indicative_fee_updated").get()).size, 0);
  assert.equal(notifications.length, 0);
});
