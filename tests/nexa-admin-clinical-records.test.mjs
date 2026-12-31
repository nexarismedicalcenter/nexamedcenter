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
const clinicalAuditEntries = [];
const addendaByRecord = new Map();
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
    if (name === "clinicalAuditLogs") {
      return { doc: () => ({ create: async (entry) => clinicalAuditEntries.push(entry) }) };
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
      doc(id) {
        return {
          get: async () => makeSnapshot(id, records.get(id)),
          collection(subcollection) {
            assert.equal(subcollection, "addenda");
            const query = {
              orderBy() { return query; },
              limit() { return query; },
              async get() {
                const documents = addendaByRecord.get(id) || [];
                return { docs: documents.map((document) => makeSnapshot(document.id, document.data)), size: documents.length };
              },
            };
            return query;
          },
        };
      },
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
  clinicalAuditEntries.length = 0;
  addendaByRecord.clear();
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

test("clinical record details require an allowlisted administrator and valid record ID", async () => {
  const anonymous = await call(functions.nexaAdminClinicalRecordDetails, makeRequest(null, { recordId: "record_detail_001" }));
  const denied = await call(functions.nexaAdminClinicalRecordDetails, makeRequest({ uid: "regular-user" }, { recordId: "record_detail_001" }));
  const invalid = await call(functions.nexaAdminClinicalRecordDetails, makeRequest({ uid: rootUid }, { recordId: "bad/id" }));
  const missing = await call(functions.nexaAdminClinicalRecordDetails, makeRequest({ uid: rootUid }, { recordId: "record_missing_001" }));

  assert.equal(anonymous.statusCode, 401);
  assert.equal(denied.statusCode, 403);
  assert.equal(invalid.statusCode, 400);
  assert.equal(missing.statusCode, 404);
  assert.equal(auditEntries.length, 0);
  assert.equal(clinicalAuditEntries.length, 0);
});

test("clinical record details return an audited read-only projection without attachments or unknown fields", async () => {
  const recordId = "record_detail_0001";
  const createdAt = Timestamp.fromDate(new Date("2026-12-01T10:00:00.000Z"));
  records.set(recordId, {
    recordNumber: "NEXA-2026-0000001",
    patientNumber: "NMC-0000001",
    patientUid: "synthetic-patient-uid",
    patientName: "Patient Synthétique",
    providerUid: "synthetic-doctor-uid",
    providerName: "Dr Médecin NEXA",
    specialtyName: "Médecine générale",
    appointmentId: "appointment_detail_0001",
    status: "FINALIZED",
    version: 2,
    createdAt,
    updatedAt: createdAt,
    finalizedAt: createdAt,
    clinicalContent: {
      consultationReason: "Douleur abdominale synthétique",
      diagnoses: "Diagnostic synthétique",
      patientVitals: { temperature: 37.2, weight: 70, weightUnit: "kg", privateField: "SHOULD_NOT_RETURN" },
      medications: [{ name: "Médicament synthétique", dosage: "1 comprimé", quantity: 10, internalNote: "SHOULD_NOT_RETURN" }],
      laboratoryTests: ["Examen synthétique"],
      unexpectedField: "SHOULD_NOT_RETURN",
    },
    attachments: [{ storagePath: "SYNTHETIC_PRIVATE_STORAGE_PATH" }],
    patientEmail: "private@example.test",
    signature: { name: "Dr Médecin NEXA", specialty: "Médecine générale", signedAt: "2026-12-01T10:00:00.000Z", uid: "SHOULD_NOT_RETURN" },
  });
  addendaByRecord.set(recordId, [
    { id: "addendum_valid_001", data: { recordId, appointmentId: "appointment_detail_0001", patientUid: "synthetic-patient-uid", providerUid: "synthetic-doctor-uid", reason: "Correction synthétique", content: "Texte de correction synthétique", signatureName: "Dr Médecin NEXA", createdAt } },
    { id: "addendum_other_001", data: { recordId, appointmentId: "appointment_detail_0001", patientUid: "other-patient", providerUid: "synthetic-doctor-uid", reason: "Ne doit pas apparaître", content: "PRIVATE_OTHER_RECORD", createdAt } },
  ]);

  const response = await call(functions.nexaAdminClinicalRecordDetails, makeRequest({ uid: rootUid }, { recordId }));
  assert.equal(response.statusCode, 200, JSON.stringify(response.body));
  assert.equal(response.body.record.recordNumber, "NEXA-2026-0000001");
  assert.equal(response.body.record.clinicalContent.consultationReason, "Douleur abdominale synthétique");
  assert.equal(response.body.record.clinicalContent.patientVitals.temperature, 37.2);
  assert.deepEqual(response.body.record.clinicalContent.medications, [{
    name: "Médicament synthétique", dosage: "1 comprimé", form: "", route: "", instructions: "", duration: "", quantity: 10,
  }]);
  assert.equal(response.body.record.addenda.length, 1);
  assert.equal(response.body.record.addenda[0].id, "addendum_valid_001");
  const serialized = JSON.stringify(response.body);
  for (const privateValue of ["SYNTHETIC_PRIVATE_STORAGE_PATH", "SHOULD_NOT_RETURN", "PRIVATE_OTHER_RECORD", "private@example.test"]) {
    assert.equal(serialized.includes(privateValue), false, `Detail response must omit ${privateValue}.`);
  }
  assert.equal(clinicalAuditEntries.length, 1);
  assert.equal(clinicalAuditEntries[0].action, "admin_clinical_record_accessed");
  assert.equal(clinicalAuditEntries[0].recordId, recordId);
  assert.equal(auditEntries.length, 1);
  assert.equal(auditEntries[0].resource, `electronicPatientRecords/${recordId}`);
});
