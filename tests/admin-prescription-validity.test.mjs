import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, beforeEach, test } from "node:test";
import { deleteApp, initializeApp } from "firebase-admin/app";
import { FieldValue, getFirestore } from "firebase-admin/firestore";

const projectId = "demo-nexaris";
const firestoreHost = process.env.FIRESTORE_EMULATOR_HOST || "";
const localHost = (value) => value && ["127.0.0.1", "localhost", "[::1]", "::1"].includes(new URL(`http://${value.replace(/^https?:\/\//, "")}`).hostname);
if (!localHost(firestoreHost)) throw new Error("Refusing prescription validity tests without the local Firestore Emulator.");

class ApiError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

const require = createRequire(import.meta.url);
const createNexaAdminFunctions = require("../functions/nexa-admin.js");
const app = initializeApp({ projectId }, "nexa-admin-prescription-validity-tests");
const db = getFirestore(app);
const adminUid = "nexa-prescription-validity-admin";
const endpoints = createNexaAdminFunctions({
  db,
  FieldValue,
  storage: { bucket: () => ({}) },
  ApiError,
  requireUser: async (req) => ({ uid: req.authUid }),
  requireAppCheckToken: async () => {},
  enforceUserRateLimit: async () => {},
  setCors: (_req, res) => { res.set("Access-Control-Allow-Origin", "https://nexarishaiti.com"); return true; },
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

function makeRequest({ method = "GET", uid = adminUid, body } = {}) {
  const rawBody = body === undefined ? Buffer.from("{}") : Buffer.from(JSON.stringify(body));
  return {
    method,
    authUid: uid,
    rawBody,
    get(name) { return name.toLowerCase() === "content-length" ? String(rawBody.length) : undefined; },
  };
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

async function call(options) {
  const response = makeResponse();
  await endpoints.nexaAdminPrescriptionValidity(makeRequest(options), response);
  return response;
}

beforeEach(async () => {
  process.env.NEXA_ADMIN_UIDS = adminUid;
  await clearFirestoreEmulator();
});

after(async () => { await deleteApp(app); });

test("validity starts unset and only an allowlisted admin may read or configure it", async () => {
  const initial = await call();
  assert.equal(initial.statusCode, 200);
  assert.deepEqual({ configured: initial.body.configured, days: initial.body.days }, { configured: false, days: null });

  const deniedRead = await call({ uid: "not-an-admin" });
  assert.equal(deniedRead.statusCode, 403);
  assert.equal(deniedRead.body.code, "administrator-required");
  const deniedWrite = await call({ method: "POST", uid: "not-an-admin", body: { days: 30 } });
  assert.equal(deniedWrite.statusCode, 403);
  assert.equal((await db.doc("nexaClinicalSettings/prescriptionValidity").get()).exists, false);

  process.env.NEXA_ADMIN_UIDS = "";
  const unconfiguredAccess = await call();
  assert.equal(unconfiguredAccess.statusCode, 503);
  assert.equal(unconfiguredAccess.body.code, "admin-access-not-configured");
});

test("admin saves supported integer durations and each change is audited", async () => {
  const saved = await call({ method: "POST", body: { days: 30 } });
  assert.equal(saved.statusCode, 200, JSON.stringify(saved.body));
  assert.deepEqual({ configured: saved.body.configured, days: saved.body.days }, { configured: true, days: 30 });
  const read = await call();
  assert.deepEqual({ configured: read.body.configured, days: read.body.days }, { configured: true, days: 30 });

  const updated = await call({ method: "POST", body: { days: 3650 } });
  assert.equal(updated.statusCode, 200, JSON.stringify(updated.body));
  assert.equal(updated.body.days, 3650);
  const setting = await db.doc("nexaClinicalSettings/prescriptionValidity").get();
  assert.equal(setting.get("days"), 3650);
  assert.equal(setting.get("updatedBy"), adminUid);

  const audit = await db.collection("adminAuditLogs").where("action", "==", "prescription_validity_configured").get();
  assert.equal(audit.size, 2);
  assert.deepEqual(audit.docs.map((doc) => doc.get("days")).sort((left, right) => left - right), [30, 3650]);
  assert.equal(audit.docs.every((doc) => doc.get("actorUid") === adminUid), true);
});

test("invalid durations and unexpected fields are rejected without writing", async () => {
  for (const body of [{ days: 0 }, { days: 3651 }, { days: 1.5 }, { days: "30" }, { days: 30, active: true }]) {
    const response = await call({ method: "POST", body });
    assert.equal(response.statusCode, 400, JSON.stringify({ body, response: response.body }));
    assert.equal(response.body.code, "invalid-prescription-validity");
  }
  assert.equal((await db.doc("nexaClinicalSettings/prescriptionValidity").get()).exists, false);
  assert.equal((await db.collection("adminAuditLogs").get()).size, 0);
});
