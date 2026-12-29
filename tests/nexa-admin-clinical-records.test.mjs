import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { Timestamp } from "firebase-admin/firestore";
import createNexaAdminFunctions from "../functions/nexa-admin.js";

process.env.NODE_ENV = "test";

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const records = new Map();
const patientProfiles = new Map();
const auditEntries = [];
const rootUid = "nexa-root-user";

function makeSnapshot(id, data) {
  return {
    id,
    exists: Boolean(data),
    data: () => data,
    get: (field) => data?.[field],
  };
}

function makeQuery() {
  const state = { patientUid: "", cursorId: "", maxResults: 0 };
  const query = {
    where(field, operator, value) {
      assert.equal(field, "patientUid");
      assert.equal(operator, "==");
      state.patientUid = value;
      return query;
    },
    orderBy() { return query; },
    select() { return query; },
    startAfter(snapshot) { state.cursorId = snapshot.id; return query; },
    limit(value) { state.maxResults = value; return query; },
    async get() {
      let documents = [...records.entries()]
        .filter(([, data]) => !state.patientUid || data.patientUid === state.patientUid)
        .map(([id, data]) => makeSnapshot(id, data))
        .sort((left, right) => right.get("createdAt").toMillis() - left.get("createdAt").toMillis() || right.id.localeCompare(left.id));
      if (state.cursorId) {
        const cursorIndex = documents.findIndex((document) => document.id === state.cursorId);
        documents = cursorIndex < 0 ? [] : documents.slice(cursorIndex + 1);
      }
      documents = documents.slice(0, state.maxResults);
      return { docs: documents, size: documents.length };
    },
  };
  return query;
}

const db = {
  collection(name) {
    if (name === "adminAuditLogs") {
      return { doc: () => ({ create: async (entry) => auditEntries.push(entry) }) };
    }
    if (name === "patientProfiles") {
      return {
        where(_field, operator, uids) {
          assert.equal(operator, "in");
          return {
            select() { return this; },
            async get() {
              const docs = uids.filter((uid) => patientProfiles.has(uid)).map((uid) => makeSnapshot(uid, patientProfiles.get(uid)));
              return { docs, size: docs.length };
            },
          };
        },
      };
    }
    assert.equal(name, "electronicPatientRecords");
    return {
      doc(id) { return { get: async () => makeSnapshot(id, records.get(id)) }; },
      where: (...args) => makeQuery().where(...args),
      orderBy: (...args) => makeQuery().orderBy(...args),
    };
  },
};

const functions = createNexaAdminFunctions({
  db,
  storage: { bucket: () => ({ file: () => ({}) }) },
  FieldValue: { serverTimestamp: () => Timestamp.fromDate(new Date("2026-12-29T12:00:00.000Z")) },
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

function makeRequest(user, query = {}) {
  return { user, method: "GET", query, get: () => "0", rawBody: undefined };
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
  records.clear();
  patientProfiles.clear();
  auditEntries.length = 0;
  process.env.NEXA_ADMIN_UIDS = rootUid;
});

test("clinical record list requires an allowlisted administrator", async () => {
  const anonymous = await call(functions.nexaAdminClinicalRecords, makeRequest(null));
  const denied = await call(functions.nexaAdminClinicalRecords, makeRequest({ uid: "regular-user" }));

  assert.equal(anonymous.statusCode, 401);
  assert.equal(anonymous.body.code, "authentication-required");
  assert.equal(denied.statusCode, 403);
  assert.equal(denied.body.code, "administrator-required");
  assert.equal(auditEntries.length, 0);
});

test("clinical record list pages audited metadata without returning clinical content", async () => {
  for (let index = 0; index < 35; index += 1) {
    const id = `record_${String(index).padStart(2, "0")}`;
    records.set(id, {
      recordNumber: `NEXA-2026-${String(index).padStart(7, "0")}`,
      patientNumber: "NMC-0000001",
      patientUid: "patient-uid-1",
      patientName: "Patient Synthétique",
      providerUid: "doctor-uid-1",
      providerName: "Médecin NEXA",
      specialtyName: "Médecine générale",
      recordType: "STANDALONE",
      status: "FINALIZED",
      createdAt: Timestamp.fromDate(new Date(Date.UTC(2026, 0, 1 + index))),
      clinicalContent: "SYNTHETIC_PRIVATE_CLINICAL_CONTENT",
      attachments: [{ storagePath: "SYNTHETIC_PRIVATE_STORAGE_PATH" }],
      signature: { name: "SYNTHETIC_PRIVATE_SIGNATURE" },
    });
  }
  records.set("record_other_patient", {
    patientUid: "patient-uid-2",
    createdAt: Timestamp.fromDate(new Date("2026-03-01T00:00:00.000Z")),
    status: "DRAFT",
  });
  patientProfiles.set("patient-uid-2", { displayName: "Autre patient", patientNumber: "NMC-0000002", clinicalNotes: "SYNTHETIC_PROFILE_SECRET" });

  const firstPage = await call(functions.nexaAdminClinicalRecords, makeRequest({ uid: rootUid }, { patientUid: "patient-uid-1" }));
  assert.equal(firstPage.statusCode, 200, JSON.stringify(firstPage.body));
  assert.equal(firstPage.body.records.length, 30);
  assert.equal(firstPage.body.records[0].id, "record_34");
  assert.equal(firstPage.body.records[0].patientName, "Patient Synthétique");
  assert.equal(firstPage.body.records[0].patientUid, "patient-uid-1");
  assert.equal(firstPage.body.records[0].type, "STANDALONE");
  assert.equal(Boolean(firstPage.body.nextCursor), true, JSON.stringify(firstPage.body.records.at(-1)));
  assert.equal(JSON.stringify(firstPage.body).includes("SYNTHETIC_PRIVATE_CLINICAL_CONTENT"), false);
  assert.equal(JSON.stringify(firstPage.body).includes("SYNTHETIC_PRIVATE_STORAGE_PATH"), false);
  assert.equal(JSON.stringify(firstPage.body).includes("SYNTHETIC_PRIVATE_SIGNATURE"), false);

  const secondPage = await call(functions.nexaAdminClinicalRecords, makeRequest({ uid: rootUid }, {
    patientUid: "patient-uid-1",
    cursor: firstPage.body.nextCursor,
  }));
  assert.equal(secondPage.statusCode, 200, JSON.stringify(secondPage.body));
  assert.equal(secondPage.body.records.length, 5);
  assert.equal(secondPage.body.records[0].id, "record_04");
  assert.equal(secondPage.body.nextCursor, null);

  const filteredPage = await call(functions.nexaAdminClinicalRecords, makeRequest({ uid: rootUid }, { patientUid: "patient-uid-2" }));
  assert.equal(filteredPage.statusCode, 200);
  assert.deepEqual(filteredPage.body.records.map((record) => record.id), ["record_other_patient"]);
  assert.equal(filteredPage.body.records[0].patientName, "Autre patient");
  assert.equal(filteredPage.body.records[0].patientNumber, "NMC-0000002");
  assert.equal(JSON.stringify(filteredPage.body).includes("SYNTHETIC_PROFILE_SECRET"), false);
  assert.equal(auditEntries.length, 3);
  assert.equal(auditEntries[0].action, "admin_clinical_records_listed");
  assert.equal(auditEntries[0].hasPatientFilter, true);
  assert.equal(Object.hasOwn(auditEntries[0], "patientUid"), false);
});

test("clinical record list rejects malformed filters and cursors", async () => {
  const invalidFilter = await call(functions.nexaAdminClinicalRecords, makeRequest({ uid: rootUid }, { patientUid: "patient/private" }));
  const invalidCursor = await call(functions.nexaAdminClinicalRecords, makeRequest({ uid: rootUid }, { cursor: "not-a-cursor" }));
  assert.equal(invalidFilter.statusCode, 400);
  assert.equal(invalidCursor.statusCode, 400);
  assert.equal(auditEntries.length, 0);
});
