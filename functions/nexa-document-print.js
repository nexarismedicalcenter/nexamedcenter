"use strict";

const { createHash, randomBytes } = require("node:crypto");
const { onRequest } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");

const REGION = "us-east4";
const MAX_FILE_BYTES = 15 * 1024 * 1024;
const FILE_TYPES = new Set(["application/pdf", "image/jpeg", "image/png"]);
const DEFAULT_DOCUMENT_TYPES = [
  { id: "patient-record", label: "Dossier du patient", active: false, price: null, requiresDateRange: true },
  { id: "medical-certificate", label: "Certificat médical", active: false, price: null, requiresDateRange: false },
  { id: "health-certificate", label: "Certificat de santé", active: false, price: null, requiresDateRange: false },
  { id: "other-document", label: "Autre document", active: false, price: null, requiresDateRange: false },
];
const SETTINGS_PATH = "nexaDocumentPrintSettings/general";
const REQUESTS = "nexaDocumentPrintRequests";

function clean(value, maximum) {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, maximum) : "";
}

function bodyOf(req) {
  if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body) && !Array.isArray(req.body)) return req.body;
  if (!Buffer.isBuffer(req.rawBody)) return null;
  try {
    const value = JSON.parse(req.rawBody.toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

function validId(value, min = 10, max = 128) {
  return typeof value === "string" && value.length >= min && value.length <= max && /^[A-Za-z0-9_-]+$/.test(value);
}

function requestIdValid(value) {
  return typeof value === "string" && value.length >= 20 && value.length <= 64 && /^[A-Za-z0-9-]+$/.test(value);
}

function safeFileName(value) {
  const name = clean(value, 160).replace(/[\\/"\r\n]/g, "_").replace(/[^A-Za-z0-9._-]/g, "_");
  return name || "document.pdf";
}

function fileSignatureMatches(buffer, contentType) {
  if (!Buffer.isBuffer(buffer)) return false;
  if (contentType === "application/pdf") return buffer.subarray(0, 5).toString("ascii") === "%PDF-";
  if (contentType === "image/jpeg") return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if (contentType === "image/png") return buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  return false;
}

async function scannerIdentityToken(audience, localScanner, ApiError) {
  if (localScanner) return "";
  const identityUrl = new URL("http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity");
  identityUrl.searchParams.set("audience", audience);
  identityUrl.searchParams.set("format", "full");
  let response;
  try {
    response = await fetch(identityUrl, { headers: { "Metadata-Flavor": "Google" }, cache: "no-store", signal: AbortSignal.timeout(5_000) });
  } catch { throw new ApiError(503, "scanner-identity-unavailable", "L’identité de l’analyse de sécurité n’est pas disponible."); }
  if (!response.ok) throw new ApiError(503, "scanner-identity-unavailable", "L’identité de l’analyse de sécurité n’est pas disponible.");
  const token = (await response.text()).trim();
  if (!token || token.length > 20_000) throw new ApiError(503, "scanner-identity-unavailable", "L’identité de l’analyse de sécurité n’est pas disponible.");
  return token;
}

async function scanFile(buffer, contentType, ApiError) {
  const scannerUrl = process.env.NEXA_MALWARE_SCANNER_URL || "";
  const scannerAudience = process.env.NEXA_MALWARE_SCANNER_AUDIENCE || "";
  let target;
  try { target = new URL(scannerUrl); } catch {
    throw new ApiError(503, "malware-scanner-unavailable", "L’analyse de sécurité n’est pas configurée. Le justificatif n’a pas été transmis.");
  }
  const localScanner = process.env.NODE_ENV !== "production" && target.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(target.hostname);
  if ((target.protocol !== "https:" && !localScanner) || target.username || target.password || target.search || target.hash || !["", "/"].includes(target.pathname)) {
    throw new ApiError(503, "malware-scanner-unavailable", "L’analyse de sécurité n’est pas configurée. Le justificatif n’a pas été transmis.");
  }
  if (!Buffer.isBuffer(buffer) || buffer.length < 1 || buffer.length > MAX_FILE_BYTES || !FILE_TYPES.has(contentType) || !fileSignatureMatches(buffer, contentType)) {
    throw new ApiError(400, "invalid-document-file", "Le fichier ne respecte pas les limites ou le type attendu.");
  }
  let audience = "";
  if (!localScanner) {
    let parsedAudience;
    try { parsedAudience = new URL(scannerAudience); } catch { /* fail closed */ }
    if (!parsedAudience || parsedAudience.origin !== target.origin || !["", "/"].includes(parsedAudience.pathname) ||
      parsedAudience.search || parsedAudience.hash || parsedAudience.username || parsedAudience.password) {
      throw new ApiError(503, "scanner-audience-not-configured", "L’identité de l’analyse de sécurité n’est pas configurée.");
    }
    audience = scannerAudience;
  }
  const token = await scannerIdentityToken(audience, localScanner, ApiError);
  let response;
  try {
    response = await fetch(new URL("/scan", target.origin), {
      method: "POST", headers: { "Content-Type": contentType, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: new Blob([new Uint8Array(buffer)], { type: contentType }), cache: "no-store", signal: AbortSignal.timeout(40_000),
    });
  } catch { throw new ApiError(503, "malware-scanner-unavailable", "L’analyse de sécurité est temporairement indisponible."); }
  const verdict = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(503, "malware-scanner-unavailable", "L’analyse de sécurité est temporairement indisponible.");
  if (verdict.status === "INFECTED") throw new ApiError(422, "malware-detected", "Le fichier a été bloqué par l’analyse antivirus.");
  if (verdict.status !== "CLEAN") throw new ApiError(503, "malware-scanner-invalid-response", "L’analyse n’a pas confirmé que le fichier est propre.");
  return clean(verdict.scannerVersion, 80) || "unknown";
}

module.exports = function createNexaDocumentPrintFunctions(dependencies) {
  const { db, FieldValue, storage, ApiError, requireUser, requireAppCheckToken, enforceUserRateLimit, setCors, fail, logger,
    getTransactionFeePolicy, calculateTransactionAmounts, createNexaNotification } = dependencies;
  const bucket = storage.bucket(process.env.NEXA_STORAGE_BUCKET || "nexaris-1339d.firebasestorage.app");

  function prepare(req, res, methods, maximumBytes = 8_192) {
    res.set("Cache-Control", "no-store, max-age=0");
    if (!setCors(req, res)) { fail(res, 403, "origin-not-allowed", "Origine non autorisée."); return false; }
    if (req.method === "OPTIONS") { res.status(204).end(); return false; }
    if (!methods.includes(req.method)) { res.set("Allow", methods.join(", ") + ", OPTIONS"); fail(res, 405, "method-not-allowed", "Méthode non autorisée."); return false; }
    if ((Number(req.get("Content-Length")) || 0) > maximumBytes || (Buffer.isBuffer(req.rawBody) && req.rawBody.length > maximumBytes)) {
      fail(res, 413, "request-too-large", "La demande dépasse la taille autorisée."); return false;
    }
    return true;
  }

  async function authenticate(req, action, limit, adminOnly = false) {
    const user = await requireUser(req);
    await requireAppCheckToken(req);
    if (adminOnly) {
      const allowlist = new Set(String(process.env.NEXA_ADMIN_UIDS || "").split(",").map((item) => item.trim()).filter(Boolean));
      if (!allowlist.size) throw new ApiError(503, "admin-access-not-configured", "L’accès administrateur NEXA n’est pas configuré.");
      if (!allowlist.has(user.uid)) throw new ApiError(403, "administrator-required", "Accès administrateur requis.");
    }
    await enforceUserRateLimit(user.uid, action, limit, 60_000);
    return user;
  }

  async function audit(actorUid, action, resource, details = {}) {
    await db.collection("nexaDocumentPrintAuditLogs").doc().create({
      actorUid, action, resource, ...details, createdAt: FieldValue.serverTimestamp(),
    });
  }

  function configuredTypes(value) {
    const source = Array.isArray(value) ? value : DEFAULT_DOCUMENT_TYPES;
    return source.slice(0, 30).flatMap((item) => {
      if (!item || typeof item !== "object" || !/^[a-z0-9][a-z0-9-]{1,48}$/.test(String(item.id || ""))) return [];
      const label = clean(item.label, 120);
      const active = item.active === true;
      const price = item.price === null || item.price === "" || item.price === undefined ? null : Number(item.price);
      if (!label || (active && (!Number.isSafeInteger(price) || price < 1 || price > 10_000_000)) ||
        (!active && price !== null && (!Number.isSafeInteger(price) || price < 0 || price > 10_000_000))) return [];
      return [{ id: String(item.id), label, active, price, requiresDateRange: item.requiresDateRange === true }];
    });
  }

  function publicRequest(data, id, includePayment = true) {
    const result = {
      requestId: id,
      documentTypeId: clean(data.documentTypeId, 60),
      documentTypeLabel: clean(data.documentTypeLabel, 120),
      requesterRole: clean(data.requesterRole, 40),
      status: clean(data.status, 40),
      deliveryPreference: clean(data.deliveryPreference, 20),
      startDate: clean(data.startDate, 10),
      endDate: clean(data.endDate, 10),
      requestedAt: data.createdAt && typeof data.createdAt.toDate === "function" ? data.createdAt.toDate().toISOString() : null,
      approvedAt: data.approvedAt && typeof data.approvedAt.toDate === "function" ? data.approvedAt.toDate().toISOString() : null,
      paidAt: data.paidAt && typeof data.paidAt.toDate === "function" ? data.paidAt.toDate().toISOString() : null,
      readyBy: data.readyBy && typeof data.readyBy.toDate === "function" ? data.readyBy.toDate().toISOString() : null,
      amount: Number.isSafeInteger(data.amount) ? data.amount : null,
      transactionFee: Number.isSafeInteger(data.transactionFee) ? data.transactionFee : null,
      totalAmount: Number.isSafeInteger(data.totalAmount) ? data.totalAmount : null,
      rejectionReason: clean(data.rejectionReason, 500),
      deliveryMethod: clean(data.deliveryMethod, 20),
      deliveryInstructions: clean(data.deliveryInstructions, 1000),
      deliveredAt: data.deliveredAt && typeof data.deliveredAt.toDate === "function" ? data.deliveredAt.toDate().toISOString() : null,
      securePdfAvailable: data.deliveryMethod === "SECURE_PDF" && data.status === "DELIVERED",
    };
    if (includePayment && data.status === "AWAITING_PAYMENT") {
      result.orderId = clean(data.orderId, 200);
      result.paymentRef = clean(data.paymentRef, 64);
    }
    return result;
  }

  async function createSignedUpload(req, res, user) {
    const input = bodyOf(req);
    const requestId = clean(input?.requestId, 64);
    const fileKind = clean(input?.fileKind, 30).toUpperCase();
    const contentType = clean(input?.contentType, 80).toLowerCase();
    const fileName = safeFileName(input?.fileName);
    const expectedSize = Number(input?.size);
    const adminOnly = ["SECURE_PDF", "DELIVERY_PROOF"].includes(fileKind);
    if (!requestIdValid(requestId) || !FILE_TYPES.has(contentType) || !Number.isSafeInteger(expectedSize) || expectedSize < 1 || expectedSize > MAX_FILE_BYTES ||
      (fileKind === "SECURE_PDF" && contentType !== "application/pdf") ||
      (adminOnly && !["SECURE_PDF", "DELIVERY_PROOF"].includes(fileKind)) || (!adminOnly && !["IDENTITY", "AUTHORIZATION"].includes(fileKind))) {
      throw new ApiError(400, "invalid-document-upload", "Vérifiez le type, le nom et la taille du fichier.");
    }
    if (adminOnly) {
      const requestSnapshot = await db.collection(REQUESTS).doc(requestId).get();
      if (!requestSnapshot.exists || !["IN_PRODUCTION", "READY"].includes(requestSnapshot.get("status"))) {
        throw new ApiError(409, "document-request-not-ready", "Cette demande n’est pas prête pour le dépôt de son document de livraison.");
      }
    }
    const sessionRef = db.collection("nexaDocumentPrintUploadSessions").doc(randomBytes(18).toString("base64url"));
    const quarantinePath = `nexa-document-print-quarantine/${requestId}/${user.uid}/${sessionRef.id}`;
    const expiresAt = Date.now() + 10 * 60_000;
    await sessionRef.create({ requestId, ownerUid: user.uid, fileKind, fileName, contentType, expectedSize, quarantinePath,
      status: "OPEN", expiresAt, createdAt: FieldValue.serverTimestamp() });
    const [policy] = await bucket.file(quarantinePath).generateSignedPostPolicyV4({
      expires: new Date(expiresAt), fields: { "Content-Type": contentType },
      conditions: [["content-length-range", 1, MAX_FILE_BYTES], ["eq", "$key", quarantinePath], ["eq", "$Content-Type", contentType]],
    });
    await audit(user.uid, adminOnly ? "delivery_upload_session_created" : "evidence_upload_session_created", `${REQUESTS}/${requestId}`, { fileKind });
    return res.status(200).json({ ok: true, uploadId: sessionRef.id, uploadUrl: policy.url, fields: policy.fields, expiresAt });
  }

  async function archiveUpload(uploadId, requestId, expectedKind, ownerUid) {
    if (!validId(uploadId, 20, 64)) throw new ApiError(400, "invalid-document-upload-id", "Le dépôt de fichier n’est pas valide.");
    const sessionRef = db.collection("nexaDocumentPrintUploadSessions").doc(uploadId);
    const sessionSnapshot = await sessionRef.get();
    if (!sessionSnapshot.exists || sessionSnapshot.get("requestId") !== requestId || sessionSnapshot.get("ownerUid") !== ownerUid || sessionSnapshot.get("fileKind") !== expectedKind) {
      throw new ApiError(409, "document-upload-session-invalid", "Le justificatif ne correspond pas à cette demande.");
    }
    const session = sessionSnapshot.data() || {};
    if (session.status === "ARCHIVED" && session.storagePath) return {
      id: uploadId, fileKind: expectedKind, name: clean(session.fileName, 160), contentType: session.contentType,
      size: session.expectedSize, storagePath: session.storagePath, antivirusStatus: "CLEAN",
    };
    if (session.status !== "OPEN" || Number(session.expiresAt) <= Date.now()) throw new ApiError(409, "document-upload-expired", "Le lien de dépôt a expiré; recommencez le téléversement.");
    const object = bucket.file(session.quarantinePath);
    const [metadata] = await object.getMetadata().catch(() => [null]);
    if (!metadata || Number(metadata.size) !== Number(session.expectedSize) || String(metadata.contentType || "").toLowerCase() !== session.contentType) {
      throw new ApiError(400, "document-upload-invalid", "Le fichier reçu ne correspond pas aux informations annoncées.");
    }
    const [contents] = await object.download();
    const scannerVersion = await scanFile(contents, session.contentType, ApiError);
    const storagePath = `nexa-document-print-archive/${requestId}/${expectedKind.toLowerCase()}/${uploadId}`;
    await object.move(storagePath);
    await bucket.file(storagePath).setMetadata({ metadata: { antivirusStatus: "CLEAN", scannerVersion, archivedByUid: ownerUid } });
    await sessionRef.set({ status: "ARCHIVED", storagePath, scannerVersion, archivedAt: FieldValue.serverTimestamp() }, { merge: true });
    return { id: uploadId, fileKind: expectedKind, name: clean(session.fileName, 160), contentType: session.contentType,
      size: Number(session.expectedSize), storagePath, antivirusStatus: "CLEAN", scannerVersion };
  }

  const nexaDocumentPrintCreateUpload = onRequest({ region: REGION, maxInstances: 10 }, async (req, res) => {
    if (!prepare(req, res, ["POST"], 4_096)) return;
    try {
      const input = bodyOf(req);
      const fileKind = clean(input?.fileKind, 30).toUpperCase();
      const adminOnly = ["SECURE_PDF", "DELIVERY_PROOF"].includes(fileKind);
      const user = await authenticate(req, "document-print-upload", 8, adminOnly);
      return await createSignedUpload(req, res, user);
    } catch (error) {
      if (error instanceof ApiError) return fail(res, error.status, error.code, error.message);
      logger.error("NEXA document print upload setup failed", { errorName: error instanceof Error ? error.name : "unknown-error" });
      return fail(res, 503, "document-upload-unavailable", "Le dépôt sécurisé de document n’est pas disponible.");
    }
  });

  const nexaPatientDocumentPrintSubmit = onRequest({ region: REGION, maxInstances: 10 }, async (req, res) => {
    if (!prepare(req, res, ["POST"], 8_192)) return;
    try {
      const user = await authenticate(req, "document-print-submit", 5);
      const input = bodyOf(req);
      const requestId = clean(input?.requestId, 64);
      const requesterRole = clean(input?.requesterRole, 40).toUpperCase();
      const requiresAuthority = ["LEGAL_REPRESENTATIVE", "AUTHORIZED_PERSON"].includes(requesterRole);
      const documentTypeId = clean(input?.documentTypeId, 60);
      const patientNumber = clean(input?.patientNumber, 16).toUpperCase();
      const deliveryPreference = clean(input?.deliveryPreference, 20).toUpperCase();
      const startDate = clean(input?.startDate, 10);
      const endDate = clean(input?.endDate, 10);
      const identityUploadId = clean(input?.identityUploadId, 64);
      const authorityUploadId = clean(input?.authorityUploadId, 64);
      if (!requestIdValid(requestId) || !["PATIENT", "LEGAL_REPRESENTATIVE", "AUTHORIZED_PERSON", "DOCTOR"].includes(requesterRole) ||
        !/^NMC-\d{7}$/.test(patientNumber) || !["PHYSICAL", "SECURE_PDF"].includes(deliveryPreference) || !validId(identityUploadId, 20, 64) ||
        (requiresAuthority && !validId(authorityUploadId, 20, 64))) {
        throw new ApiError(400, "invalid-document-print-request", "Vérifiez le demandeur, le patient, le mode de remise et les justificatifs.");
      }
      const patientProfileRef = db.collection("patientProfiles").doc(user.uid);
      const requesterProfile = await patientProfileRef.get();
      const doctorProfile = await db.collection("providerProfiles").doc(user.uid).get();
      const isVerifiedDoctor = doctorProfile.exists && doctorProfile.get("type") === "doctor" && doctorProfile.get("status") === "verified" && doctorProfile.get("clinicalCredentialsVerified") === true;
      const isPatient = requesterProfile.exists && requesterProfile.get("role") === "patient" && requesterProfile.get("profileComplete") === true;
      if (requesterRole === "DOCTOR" && !isVerifiedDoctor) throw new ApiError(403, "verified-doctor-required", "Seul un médecin NEXA vérifié peut déposer une demande comme médecin.");
      if (requesterRole === "PATIENT" && (!isPatient || requesterProfile.get("patientNumber") !== patientNumber)) throw new ApiError(403, "patient-self-request-required", "Une demande personnelle doit utiliser votre propre numéro NMC.");

      const priorRef = db.collection(REQUESTS).doc(requestId);
      const prior = await priorRef.get();
      if (prior.exists) {
        if (prior.get("requesterUid") !== user.uid) throw new ApiError(409, "document-request-id-conflict", "Cette référence de demande a déjà été utilisée.");
        return res.status(200).json({ ok: true, request: publicRequest(prior.data() || {}, requestId) });
      }
      const patients = await db.collection("patientProfiles").where("patientNumber", "==", patientNumber).limit(2).get();
      if (patients.size !== 1 || patients.docs[0].get("role") !== "patient") throw new ApiError(404, "patient-not-found", "Le numéro NMC du patient ne correspond à aucun dossier accessible.");
      const targetPatientUid = patients.docs[0].id;
      const settingsSnapshot = await db.doc(SETTINGS_PATH).get();
      const types = configuredTypes(settingsSnapshot.get("documentTypes"));
      const documentType = types.find((item) => item.id === documentTypeId && item.active && Number.isSafeInteger(item.price));
      if (!documentType) throw new ApiError(409, "document-type-unavailable", "Ce type de document n’est pas disponible à la demande pour le moment.");
      const validDate = (value) => {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
        const parsed = Date.parse(`${value}T00:00:00Z`);
        return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
      };
      if (documentType.requiresDateRange && (!validDate(startDate) || !validDate(endDate) || startDate > endDate)) {
        throw new ApiError(400, "document-date-range-required", "Indiquez une période de dates valide pour le dossier demandé.");
      }
      if (!documentType.requiresDateRange && (startDate || endDate)) throw new ApiError(400, "unexpected-document-date-range", "Une période n’est pas nécessaire pour ce type de document.");

      const identityFile = await archiveUpload(identityUploadId, requestId, "IDENTITY", user.uid);
      const authorityFile = requiresAuthority ? await archiveUpload(authorityUploadId, requestId, "AUTHORIZATION", user.uid) : null;
      const requesterName = clean(user.displayName || requesterProfile.get("displayName") || "", 160);
      const now = FieldValue.serverTimestamp();
      await db.runTransaction(async (transaction) => {
        const fresh = await transaction.get(priorRef);
        if (fresh.exists) {
          if (fresh.get("requesterUid") !== user.uid) throw new ApiError(409, "document-request-id-conflict", "Cette référence de demande a déjà été utilisée.");
          return;
        }
        transaction.create(priorRef, {
          requestId, patientUid: targetPatientUid, patientNumber, requesterUid: user.uid, requesterName,
          requesterRole, documentTypeId, documentTypeLabel: documentType.label,
          ...(documentType.requiresDateRange ? { startDate, endDate } : {}),
          deliveryPreference, status: "PENDING_ADMIN_REVIEW", evidenceFiles: [identityFile, ...(authorityFile ? [authorityFile] : [])],
          createdAt: now, updatedAt: now,
        });
        transaction.create(db.collection("adminAuditLogs").doc(), { actorUid: user.uid, action: "document_print_request_submitted", resource: `${REQUESTS}/${requestId}`, createdAt: now });
      });
      await audit(user.uid, "request_submitted", `${REQUESTS}/${requestId}`, { requesterRole, documentTypeId });
      return res.status(200).json({ ok: true, request: { requestId, documentTypeId, documentTypeLabel: documentType.label, status: "PENDING_ADMIN_REVIEW", deliveryPreference } });
    } catch (error) {
      if (error instanceof ApiError) return fail(res, error.status, error.code, error.message);
      logger.error("NEXA document print request failed", { errorName: error instanceof Error ? error.name : "unknown-error" });
      return fail(res, 500, "document-request-failed", "La demande d’impression n’a pas pu être enregistrée.");
    }
  });

  const nexaPatientDocumentPrintRequests = onRequest({ region: REGION, maxInstances: 10 }, async (req, res) => {
    if (!prepare(req, res, ["GET"])) return;
    try {
      const user = await authenticate(req, "document-print-list", 30);
      const profile = await db.collection("patientProfiles").doc(user.uid).get();
      const isPatient = profile.exists && profile.get("role") === "patient";
      const refs = await Promise.all([
        db.collection(REQUESTS).where("requesterUid", "==", user.uid).orderBy("createdAt", "desc").limit(50).get(),
        ...(isPatient ? [db.collection(REQUESTS).where("patientUid", "==", user.uid).orderBy("createdAt", "desc").limit(50).get()] : []),
      ]);
      const unique = new Map(refs.flatMap((snapshot) => snapshot.docs.map((doc) => [doc.id, doc])));
      const requests = [...unique.values()].map((doc) => {
        const data = doc.data() || {};
        return { ...publicRequest(data, doc.id, data.requesterUid === user.uid), canPay: data.requesterUid === user.uid };
      }).sort((a, b) => String(b.requestedAt || "").localeCompare(String(a.requestedAt || ""))).slice(0, 50);
      const settingsSnapshot = await db.doc(SETTINGS_PATH).get();
      const documentTypes = configuredTypes(settingsSnapshot.get("documentTypes"))
        .filter((item) => item.active && Number.isSafeInteger(item.price))
        .map(({ id, label, price, requiresDateRange }) => ({ id, label, price, requiresDateRange }));
      await audit(user.uid, "request_listed", "patient-document-print-requests", { resultCount: requests.length });
      return res.status(200).json({ ok: true, requests, documentTypes, selfPatientNumber: isPatient ? clean(profile.get("patientNumber"), 16) : "" });
    } catch (error) {
      if (error instanceof ApiError) return fail(res, error.status, error.code, error.message);
      logger.error("NEXA document print request list failed", { errorName: error instanceof Error ? error.name : "unknown-error" });
      return fail(res, 500, "document-request-list-unavailable", "Vos demandes de documents ne sont pas accessibles.");
    }
  });

  const nexaPatientDocumentPrintPdf = onRequest({ region: REGION, maxInstances: 10 }, async (req, res) => {
    if (!prepare(req, res, ["GET"])) return;
    try {
      const user = await authenticate(req, "document-print-pdf-download", 10);
      const requestId = clean(req.query.requestId, 64);
      if (!requestIdValid(requestId)) throw new ApiError(400, "invalid-document-request-id", "La référence de demande n’est pas valide.");
      const requestSnapshot = await db.collection(REQUESTS).doc(requestId).get();
      if (!requestSnapshot.exists) throw new ApiError(404, "document-delivery-not-found", "Le document sécurisé n’est pas disponible.");
      const profile = await db.collection("patientProfiles").doc(user.uid).get();
      const canAccessAsPatient = profile.exists && profile.get("role") === "patient" && requestSnapshot.get("patientUid") === user.uid;
      if ((requestSnapshot.get("requesterUid") !== user.uid && !canAccessAsPatient) ||
        requestSnapshot.get("status") !== "DELIVERED" || requestSnapshot.get("deliveryMethod") !== "SECURE_PDF") {
        throw new ApiError(404, "document-delivery-not-found", "Le document sécurisé n’est pas disponible.");
      }
      const file = requestSnapshot.get("deliveryFile");
      if (!file || file.fileKind !== "SECURE_PDF" || file.contentType !== "application/pdf" || file.antivirusStatus !== "CLEAN" || file.storagePath !== `nexa-document-print-archive/${requestId}/secure_pdf/${file.id}`) {
        throw new ApiError(404, "document-delivery-not-found", "Le document sécurisé n’est pas disponible.");
      }
      const [downloadUrl] = await bucket.file(file.storagePath).getSignedUrl({
        action: "read", expires: Date.now() + 5 * 60_000,
        responseDisposition: `attachment; filename="${safeFileName(file.name)}"`,
      });
      await audit(user.uid, "secure_pdf_download_link_created", `${REQUESTS}/${requestId}`);
      return res.status(200).json({ ok: true, downloadUrl, expiresInSeconds: 300 });
    } catch (error) {
      if (error instanceof ApiError) return fail(res, error.status, error.code, error.message);
      logger.error("NEXA document print download failed", { errorName: error instanceof Error ? error.name : "unknown-error" });
      return fail(res, 500, "document-download-unavailable", "Le téléchargement sécurisé n’est pas disponible.");
    }
  });

  const nexaAdminDocumentPrintRequests = onRequest({ region: REGION, maxInstances: 10 }, async (req, res) => {
    if (!prepare(req, res, ["GET", "POST"])) return;
    try {
      const admin = await authenticate(req, "admin-document-print", 30, true);
      if (req.method === "GET") {
        const settingsSnapshot = await db.doc(SETTINGS_PATH).get();
        const cursor = clean(req.query.cursor, 64);
        if (cursor && !requestIdValid(cursor)) throw new ApiError(400, "invalid-document-request-cursor", "Le repère de pagination n’est pas valide.");
        const cursorSnapshot = cursor ? await db.collection(REQUESTS).doc(cursor).get() : null;
        if (cursor && !cursorSnapshot?.exists) throw new ApiError(400, "invalid-document-request-cursor", "Le repère de pagination n’est pas valide.");
        let requestQuery = db.collection(REQUESTS).orderBy("createdAt", "desc").limit(101);
        if (cursorSnapshot) requestQuery = requestQuery.startAfter(cursorSnapshot);
        const snapshot = await requestQuery.get();
        const page = snapshot.docs.slice(0, 100);
        const hasMore = snapshot.docs.length > 100;
        const requests = page.map((doc) => {
          const data = doc.data() || {};
          return { ...publicRequest(data, doc.id), patientNumber: clean(data.patientNumber, 16), requesterName: clean(data.requesterName, 160),
            startDate: clean(data.startDate, 10), endDate: clean(data.endDate, 10), evidenceFiles: Array.isArray(data.evidenceFiles) ? data.evidenceFiles.map((file) => ({
              id: clean(file.id, 64), fileKind: clean(file.fileKind, 30), name: clean(file.name, 160), contentType: clean(file.contentType, 80), size: Number(file.size) || 0,
            })) : [], deliveryProofAvailable: Boolean(data.deliveryProof?.storagePath), deliveryProofFileId: clean(data.deliveryProof?.id, 64), };
        });
        await audit(admin.uid, "admin_request_listed", REQUESTS, { resultCount: requests.length });
        return res.status(200).json({ ok: true, requests, documentTypes: configuredTypes(settingsSnapshot.get("documentTypes")),
          archiveRetention: "PERMANENT", serviceLevelHours: [24, 48], hasMore, nextCursor: hasMore && page.length ? page[page.length - 1].id : null });
      }

      const input = bodyOf(req);
      const action = clean(input?.action, 40);
      if (action === "save-settings") {
        const types = configuredTypes(input?.documentTypes);
        if (!Array.isArray(input?.documentTypes) || types.length !== input.documentTypes.length || new Set(types.map((item) => item.id)).size !== types.length) {
          throw new ApiError(400, "invalid-document-print-settings", "Vérifiez les types de document et leurs tarifs.");
        }
        await db.doc(SETTINGS_PATH).set({ documentTypes: types, updatedBy: admin.uid, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        await audit(admin.uid, "document_print_settings_updated", SETTINGS_PATH, { configuredTypeCount: types.length });
        return res.status(200).json({ ok: true, documentTypes: types });
      }

      const requestId = clean(input?.requestId, 64);
      if (!requestIdValid(requestId)) throw new ApiError(400, "invalid-document-request-id", "La référence de demande n’est pas valide.");
      const requestRef = db.collection(REQUESTS).doc(requestId);
      const requestSnapshot = await requestRef.get();
      if (!requestSnapshot.exists) throw new ApiError(404, "document-request-not-found", "La demande n’existe pas.");
      const current = requestSnapshot.data() || {};

      if (action === "download-evidence") {
        const fileId = clean(input?.fileId, 64);
        const file = (Array.isArray(current.evidenceFiles) ? current.evidenceFiles : []).find((item) => item?.id === fileId) ||
          (current.deliveryFile?.id === fileId ? current.deliveryFile : null) || (current.deliveryProof?.id === fileId ? current.deliveryProof : null);
        if (!file || file.antivirusStatus !== "CLEAN" || typeof file.storagePath !== "string" || !file.storagePath.startsWith(`nexa-document-print-archive/${requestId}/`)) {
          throw new ApiError(404, "document-file-not-found", "Le fichier archivé n’est pas disponible.");
        }
        const [downloadUrl] = await bucket.file(file.storagePath).getSignedUrl({ action: "read", expires: Date.now() + 5 * 60_000,
          responseDisposition: `attachment; filename="${safeFileName(file.name)}"` });
        await audit(admin.uid, "admin_file_download_link_created", `${REQUESTS}/${requestId}`, { fileKind: clean(file.fileKind, 30) });
        return res.status(200).json({ ok: true, downloadUrl, expiresInSeconds: 300 });
      }

      if (action === "reject") {
        const reason = clean(input?.reason, 500);
        if (current.status !== "PENDING_ADMIN_REVIEW" || reason.length < 8) throw new ApiError(409, "document-request-review-invalid", "Un motif d’au moins huit caractères est requis pour refuser une demande en attente.");
        await requestRef.update({ status: "REJECTED", rejectionReason: reason, reviewedByUid: admin.uid, reviewedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
        await audit(admin.uid, "document_print_request_rejected", `${REQUESTS}/${requestId}`);
        await createNexaNotification(current.requesterUid, `document-print:${requestId}:rejected`, { type: "document_print_rejected", title: "Demande de document refusée", body: "L’administration NEXARIS a examiné votre demande. Consultez votre espace patient pour le motif.", url: "/espace-patient.html#documents" });
        return res.status(200).json({ ok: true, status: "REJECTED" });
      }

      if (action === "request-wallet-refund") {
        if (!["IN_PRODUCTION", "READY"].includes(current.status) || !validId(clean(current.orderId, 200), 10, 200)) {
          throw new ApiError(409, "document-request-refund-not-eligible", "Seule une demande payée non remise peut être envoyée à la file de remboursement.");
        }
        const reason = clean(input?.reason, 500);
        if (reason.length < 8) throw new ApiError(400, "refund-reason-required", "Indiquez un motif d’au moins huit caractères.");
        const orderRef = db.collection("nexaOrders").doc(current.orderId);
        const orderSnapshot = await orderRef.get();
        if (!orderSnapshot.exists || orderSnapshot.get("kind") !== "document-print" || orderSnapshot.get("patientUid") !== current.requesterUid ||
          orderSnapshot.get("paymentStatus") !== "PAID" || orderSnapshot.get("settlementStatus") !== "CONFIRMED") {
          throw new ApiError(409, "document-print-payment-invalid", "Le paiement de cette demande ne peut pas être remboursé pour le moment.");
        }
        const now = FieldValue.serverTimestamp();
        await db.runTransaction(async (transaction) => {
          const [freshRequest, freshOrder] = await Promise.all([transaction.get(requestRef), transaction.get(orderRef)]);
          if (!freshRequest.exists || !["IN_PRODUCTION", "READY"].includes(freshRequest.get("status")) || !freshOrder.exists ||
            freshOrder.get("paymentStatus") !== "PAID" || freshOrder.get("settlementStatus") !== "CONFIRMED") {
            throw new ApiError(409, "document-request-refund-not-eligible", "La demande ou son paiement a changé avant le remboursement.");
          }
          transaction.update(orderRef, { status: "PAYMENT_REVIEW_REQUIRED", settlementStatus: "REVIEW_REQUIRED", refundRequired: true,
            refundStatus: "PENDING_REVIEW", refundReviewReason: reason, updatedAt: now });
          transaction.update(requestRef, { status: "REFUND_PENDING", refundReviewReason: reason, refundRequestedByUid: admin.uid,
            refundRequestedAt: now, updatedAt: now });
          transaction.create(db.collection("adminAuditLogs").doc(), { actorUid: admin.uid, action: "document_print_wallet_refund_requested", resource: `${REQUESTS}/${requestId}`, createdAt: now });
        });
        await audit(admin.uid, "document_print_wallet_refund_requested", `${REQUESTS}/${requestId}`);
        await createNexaNotification(current.requesterUid, `document-print:${requestId}:refund-review`, { type: "document_print_refund_review", title: "Remboursement en cours d’examen", body: "Votre demande de remboursement sera traitée au Wallet NEXA après validation. Les frais de transaction ne sont pas remboursés.", url: "/espace-patient.html#documents" });
        return res.status(200).json({ ok: true, status: "REFUND_PENDING" });
      }

      if (action === "approve") {
        if (current.status !== "PENDING_ADMIN_REVIEW") throw new ApiError(409, "document-request-review-invalid", "Cette demande a déjà été examinée.");
        const settingsSnapshot = await db.doc(SETTINGS_PATH).get();
        const documentType = configuredTypes(settingsSnapshot.get("documentTypes")).find((item) => item.id === current.documentTypeId && item.active && Number.isSafeInteger(item.price));
        if (!documentType) throw new ApiError(409, "document-type-unavailable", "Aucun tarif actif n’est défini pour ce type de document.");
        const feePolicy = await getTransactionFeePolicy("document-print");
        const amounts = calculateTransactionAmounts(documentType.price, feePolicy);
        const orderRef = db.collection("nexaOrders").doc();
        const paymentRef = randomBytes(24).toString("base64url");
        const paymentRefDoc = db.collection("paymentIntents").doc(paymentRef);
        const now = FieldValue.serverTimestamp();
        await db.runTransaction(async (transaction) => {
          const fresh = await transaction.get(requestRef);
          if (!fresh.exists || fresh.get("status") !== "PENDING_ADMIN_REVIEW") throw new ApiError(409, "document-request-review-invalid", "Cette demande a déjà été examinée.");
          transaction.create(orderRef, {
            kind: "document-print", workflowVersion: "document-print-v1", orderNumber: `NMC-DOC-${orderRef.id.slice(-8).toUpperCase()}`,
            patientUid: current.requesterUid, targetPatientUid: current.patientUid, requesterUid: current.requesterUid, providerName: "NEXARIS", providerUid: "",
            documentPrintRequestId: requestId, items: [{ documentTypeId: current.documentTypeId, name: documentType.label, price: documentType.price,
              ...(current.startDate ? { startDate: current.startDate, endDate: current.endDate } : {}) }],
            amount: documentType.price, transactionFee: amounts.feeAmount, transactionFeeRateBps: amounts.feeRateBps,
            transactionFeeRecipient: amounts.feeRecipient, totalAmount: amounts.totalAmount, currency: "HTG",
            paymentMethod: "MONCASH", paymentStatus: "PENDING", status: "PENDING_PAYMENT", settlementStatus: "PENDING",
            moncashPaymentRef: paymentRef, createdAt: now, updatedAt: now,
          });
        transaction.create(paymentRefDoc, { uid: current.requesterUid, paymentMethod: "MONCASH", resourceType: "document-print-order", resourcePath: orderRef.path,
            amount: amounts.totalAmount, serviceAmount: documentType.price, transactionFee: amounts.feeAmount,
            transactionFeeRateBps: amounts.feeRateBps, feeRecipient: amounts.feeRecipient, currency: "HTG", status: "created", createdAt: now, updatedAt: now });
          transaction.update(requestRef, { status: "AWAITING_PAYMENT", amount: documentType.price, transactionFee: amounts.feeAmount,
            totalAmount: amounts.totalAmount, orderId: orderRef.id, paymentRef, approvedByUid: admin.uid, approvedAt: now, updatedAt: now });
          transaction.create(db.collection("nexaOrderEvents").doc(), { orderId: orderRef.id, fromStatus: null, toStatus: "PENDING_PAYMENT", action: "DOCUMENT_PRINT_APPROVED", actorUid: admin.uid, createdAt: now });
          transaction.create(db.collection("adminAuditLogs").doc(), { actorUid: admin.uid, action: "document_print_request_approved", resource: `${REQUESTS}/${requestId}`, createdAt: now });
        });
        await audit(admin.uid, "document_print_request_approved", `${REQUESTS}/${requestId}`, { amount: documentType.price });
        await createNexaNotification(current.requesterUid, `document-print:${requestId}:approved`, { type: "document_print_approved", title: "Tarif de votre demande disponible", body: "Votre demande est approuvée. Payez le tarif affiché dans votre espace patient avant le traitement du document.", url: "/espace-patient.html#documents" });
        return res.status(200).json({ ok: true, status: "AWAITING_PAYMENT", amount: documentType.price, transactionFee: amounts.feeAmount, totalAmount: amounts.totalAmount });
      }

      if (action === "deliver") {
        if (!["IN_PRODUCTION", "READY"].includes(current.status)) throw new ApiError(409, "document-request-not-ready", "Le paiement doit être confirmé avant la remise du document.");
        const deliveryMethod = clean(input?.deliveryMethod, 20).toUpperCase();
        const deliveryInstructions = clean(input?.deliveryInstructions, 1000);
        const uploadId = clean(input?.uploadId, 64);
        const expectedKind = deliveryMethod === "SECURE_PDF" ? "SECURE_PDF" : deliveryMethod === "PHYSICAL" ? "DELIVERY_PROOF" : "";
        if (!expectedKind || !validId(uploadId, 20, 64) || deliveryInstructions.length < 4) {
          throw new ApiError(400, "document-delivery-incomplete", "Choisissez la remise, ajoutez les instructions et joignez sa preuve.");
        }
        const file = await archiveUpload(uploadId, requestId, expectedKind, admin.uid);
        await db.runTransaction(async (transaction) => {
          const fresh = await transaction.get(requestRef);
          if (!fresh.exists || !["IN_PRODUCTION", "READY"].includes(fresh.get("status"))) throw new ApiError(409, "document-request-not-ready", "La demande a changé avant l’enregistrement de la remise.");
          const now = FieldValue.serverTimestamp();
          transaction.update(requestRef, {
            status: "DELIVERED", deliveryMethod, deliveryInstructions, deliveredAt: now, deliveredByUid: admin.uid,
            ...(deliveryMethod === "SECURE_PDF" ? { deliveryFile: file } : { deliveryProof: file }), updatedAt: now,
          });
          transaction.create(db.collection("adminAuditLogs").doc(), { actorUid: admin.uid, action: "document_print_request_delivered", resource: `${REQUESTS}/${requestId}`, deliveryMethod, createdAt: now });
        });
        await audit(admin.uid, "document_print_request_delivered", `${REQUESTS}/${requestId}`, { deliveryMethod });
        await createNexaNotification(current.requesterUid, `document-print:${requestId}:delivered`, { type: "document_print_delivered", title: "Document prêt", body: deliveryMethod === "SECURE_PDF" ? "Votre document est disponible dans votre espace patient." : "Votre document est prêt. Consultez les consignes de remise dans votre espace patient.", url: "/espace-patient.html#documents" });
        return res.status(200).json({ ok: true, status: "DELIVERED", deliveryMethod });
      }

      if (action === "mark-ready") {
        if (current.status !== "IN_PRODUCTION") throw new ApiError(409, "document-request-not-in-production", "Seule une demande payée en traitement peut être marquée prête.");
        const note = clean(input?.deliveryInstructions, 1000);
        await requestRef.update({ status: "READY", deliveryInstructions: note, readyAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
        await audit(admin.uid, "document_print_request_marked_ready", `${REQUESTS}/${requestId}`);
        await createNexaNotification(current.requesterUid, `document-print:${requestId}:ready`, { type: "document_print_ready", title: "Votre document est prêt", body: "Votre document est prêt pour la remise. Consultez les instructions dans votre espace NEXA.", url: "/demande-documents.html#documents" });
        return res.status(200).json({ ok: true, status: "READY" });
      }

      throw new ApiError(400, "invalid-document-print-action", "Cette action de gestion des demandes n’est pas prise en charge.");
    } catch (error) {
      if (error instanceof ApiError) return fail(res, error.status, error.code, error.message);
      logger.error("NEXA admin document print request failed", { errorName: error instanceof Error ? error.name : "unknown-error" });
      return fail(res, 500, "document-admin-request-failed", "La demande ne peut pas être traitée par l’administration.");
    }
  });

  const nexaDocumentPrintQuarantineCleanup = onSchedule({ schedule: "every 60 minutes", timeZone: "Etc/UTC", region: REGION, maxInstances: 1 }, async () => {
    const expired = await db.collection("nexaDocumentPrintUploadSessions").where("expiresAt", "<", Date.now()).limit(250).get();
    if (expired.empty) return;
    const batch = db.batch();
    await Promise.all(expired.docs.map(async (snapshot) => {
      const session = snapshot.data() || {};
      if (session.status === "OPEN" && typeof session.quarantinePath === "string" && session.quarantinePath.startsWith("nexa-document-print-quarantine/")) {
        await bucket.file(session.quarantinePath).delete({ ignoreNotFound: true }).catch(() => undefined);
      }
      batch.delete(snapshot.ref);
    }));
    await batch.commit();
  });

  return { nexaDocumentPrintCreateUpload, nexaPatientDocumentPrintSubmit, nexaPatientDocumentPrintRequests, nexaPatientDocumentPrintPdf, nexaAdminDocumentPrintRequests, nexaDocumentPrintQuarantineCleanup };
};
