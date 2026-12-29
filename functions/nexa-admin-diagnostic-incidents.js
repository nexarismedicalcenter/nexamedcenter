"use strict";

const { onRequest } = require("firebase-functions/v2/https");
const { FieldPath } = require("firebase-admin/firestore");

const REGION = "us-east4";
const PAGE_SIZE = 25;
const MAX_BODY_BYTES = 4_096;
const PROVIDER_TYPES = new Set(["laboratory", "imaging"]);
const CATEGORIES = new Set(["OFFER_REVIEW", "RESULT_UPLOAD", "ORDER_WORKFLOW", "PARTNER_PROFILE", "SERVICE_AVAILABILITY", "OTHER"]);
const SEVERITIES = new Set(["LOW", "MEDIUM", "HIGH"]);
const STATUSES = new Set(["OPEN", "IN_PROGRESS", "RESOLVED"]);
const RESOLUTION_CODES = new Set(["COMPLETED", "REFERRED_TO_PROVIDER", "NO_ACTION", "DUPLICATE"]);

function cleanText(value, maximum) {
  return typeof value === "string"
    ? value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, maximum)
    : "";
}

function safeDate(value) {
  return value && typeof value.toDate === "function" ? value.toDate().toISOString() : null;
}

function readBody(req) {
  if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body) && !Array.isArray(req.body)) return req.body;
  if (!Buffer.isBuffer(req.rawBody)) return null;
  try {
    const value = JSON.parse(req.rawBody.toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

function projectIncident(document) {
  const data = document.data() || {};
  return {
    id: document.id,
    providerType: cleanText(data.providerType, 20),
    category: cleanText(data.category, 40),
    severity: cleanText(data.severity, 20),
    status: cleanText(data.status, 20),
    relatedOrderId: cleanText(data.relatedOrderId, 200),
    resolutionCode: cleanText(data.resolutionCode, 40),
    createdAt: safeDate(data.createdAt),
    updatedAt: safeDate(data.updatedAt),
  };
}

module.exports = function createNexaAdminDiagnosticIncidentFunctions(dependencies) {
  const { db, FieldValue, ApiError, requireUser, requireAppCheckToken, enforceUserRateLimit, setCors, fail, logger } = dependencies;

  const nexaAdminDiagnosticIncidents = onRequest({ region: REGION, maxInstances: 5 }, async (req, res) => {
    if (!setCors(req, res)) return fail(res, 403, "origin-not-allowed", "Origine non autorisée.");
    if (req.method === "OPTIONS") return res.status(204).end();
    if (!["GET", "POST"].includes(req.method)) {
      res.set("Allow", "GET, POST, OPTIONS");
      return fail(res, 405, "method-not-allowed", "Méthode non autorisée.");
    }
    if (req.method === "POST" && ((Number(req.get("Content-Length")) || 0) > MAX_BODY_BYTES ||
      (Buffer.isBuffer(req.rawBody) && req.rawBody.length > MAX_BODY_BYTES))) {
      return fail(res, 413, "request-too-large", "La demande d’incident est trop volumineuse.");
    }

    try {
      const admin = await requireUser(req);
      await requireAppCheckToken(req);
      const administrators = new Set(String(process.env.NEXA_ADMIN_UIDS || "").split(",").map((value) => value.trim()).filter(Boolean));
      if (!administrators.size) throw new ApiError(503, "admin-access-not-configured", "L’accès administrateur NEXA n’est pas configuré.");
      if (!administrators.has(admin.uid)) throw new ApiError(403, "administrator-required", "Accès administrateur requis.");
      await enforceUserRateLimit(admin.uid, req.method === "GET" ? "admin-diagnostic-incidents-read" : "admin-diagnostic-incidents-write", req.method === "GET" ? 40 : 20, 60_000);
      res.set("Cache-Control", "no-store, max-age=0");
      const collection = db.collection("diagnosticOperationalIncidents");

      if (req.method === "GET") {
        const cursor = cleanText(req.query?.cursor, 200);
        if (req.query?.cursor !== undefined && (!/^[A-Za-z0-9_-]{10,200}$/.test(cursor) || cursor.includes("/"))) {
          throw new ApiError(400, "invalid-diagnostic-incident-cursor", "Le repère d’incident n’est pas valide.");
        }
        let query = collection.orderBy("createdAt", "desc").orderBy(FieldPath.documentId(), "desc");
        if (cursor) {
          const cursorSnapshot = await collection.doc(cursor).get();
          if (!cursorSnapshot.exists || !safeDate(cursorSnapshot.get("createdAt"))) {
            throw new ApiError(400, "invalid-diagnostic-incident-cursor", "Le repère d’incident n’appartient pas à la file.");
          }
          query = query.startAfter(cursorSnapshot);
        }
        const snapshot = await query.limit(PAGE_SIZE + 1).get();
        const hasMore = snapshot.docs.length > PAGE_SIZE;
        const page = snapshot.docs.slice(0, PAGE_SIZE);
        const incidents = page.map(projectIncident);
        await db.collection("adminAuditLogs").doc().create({
          actorUid: admin.uid,
          action: "diagnostic_operational_incidents_listed",
          resultCount: incidents.length,
          cursorUsed: Boolean(cursor),
          createdAt: FieldValue.serverTimestamp(),
        });
        return res.status(200).json({ ok: true, incidents, hasMore, nextCursor: hasMore ? page.at(-1)?.id || null : null });
      }

      const body = readBody(req);
      const action = cleanText(body?.action, 20).toUpperCase();
      if (!body || !["CREATE", "UPDATE"].includes(action)) throw new ApiError(400, "invalid-diagnostic-incident-action", "L’action d’incident n’est pas valide.");

      if (action === "CREATE") {
        const allowedKeys = new Set(["action", "providerType", "category", "severity", "relatedOrderId"]);
        if (Object.keys(body).some((key) => !allowedKeys.has(key))) throw new ApiError(400, "invalid-diagnostic-incident", "La demande contient des champs non autorisés.");
        const providerType = cleanText(body.providerType, 20).toLowerCase();
        const category = cleanText(body.category, 40).toUpperCase();
        const severity = cleanText(body.severity, 20).toUpperCase();
        const relatedOrderId = cleanText(body.relatedOrderId, 200);
        if (!PROVIDER_TYPES.has(providerType) || !CATEGORIES.has(category) || !SEVERITIES.has(severity)) {
          throw new ApiError(400, "invalid-diagnostic-incident", "Choisissez un service, une catégorie et une gravité autorisés.");
        }
        if (relatedOrderId && !/^[A-Za-z0-9_-]{10,200}$/.test(relatedOrderId)) throw new ApiError(400, "invalid-related-order", "La référence de commande n’est pas valide.");
        if (relatedOrderId) {
          const orderSnapshot = await db.collection("nexaOrders").doc(relatedOrderId).get();
          if (!orderSnapshot.exists || orderSnapshot.get("kind") !== providerType) throw new ApiError(404, "diagnostic-order-not-found", "La commande liée est introuvable pour ce service.");
        }
        const ref = collection.doc();
        const auditRef = db.collection("adminAuditLogs").doc();
        const now = FieldValue.serverTimestamp();
        await db.runTransaction(async (transaction) => {
          transaction.create(ref, {
            providerType,
            category,
            severity,
            status: "OPEN",
            ...(relatedOrderId ? { relatedOrderId } : {}),
            resolutionCode: null,
            createdByUid: admin.uid,
            createdAt: now,
            updatedByUid: admin.uid,
            updatedAt: now,
          });
          transaction.create(auditRef, {
            actorUid: admin.uid,
            action: "diagnostic_operational_incident_created",
            resource: ref.path,
            providerType,
            category,
            severity,
            hasRelatedOrder: Boolean(relatedOrderId),
            createdAt: FieldValue.serverTimestamp(),
          });
        });
        return res.status(200).json({ ok: true, incidentId: ref.id, status: "OPEN" });
      }

      const allowedKeys = new Set(["action", "incidentId", "status", "resolutionCode"]);
      if (Object.keys(body).some((key) => !allowedKeys.has(key))) throw new ApiError(400, "invalid-diagnostic-incident", "La demande contient des champs non autorisés.");
      const incidentId = cleanText(body.incidentId, 200);
      const status = cleanText(body.status, 20).toUpperCase();
      const resolutionCode = cleanText(body.resolutionCode, 40).toUpperCase();
      if (!/^[A-Za-z0-9_-]{10,200}$/.test(incidentId) || !STATUSES.has(status) ||
        (status === "RESOLVED" && !RESOLUTION_CODES.has(resolutionCode)) || (status !== "RESOLVED" && resolutionCode)) {
        throw new ApiError(400, "invalid-diagnostic-incident-update", "Le statut ou le code de résolution n’est pas valide.");
      }
      const ref = collection.doc(incidentId);
      const auditRef = db.collection("adminAuditLogs").doc();
      let outcome;
      await db.runTransaction(async (transaction) => {
        const snapshot = await transaction.get(ref);
        if (!snapshot.exists) throw new ApiError(404, "diagnostic-incident-not-found", "Cet incident n’existe plus.");
        const previousStatus = cleanText(snapshot.get("status"), 20).toUpperCase();
        const allowedTransitions = {
          OPEN: new Set(["IN_PROGRESS", "RESOLVED"]),
          IN_PROGRESS: new Set(["OPEN", "RESOLVED"]),
          RESOLVED: new Set(),
        };
        if (!allowedTransitions[previousStatus]?.has(status)) throw new ApiError(409, "diagnostic-incident-transition-invalid", "Cette transition d’incident n’est pas autorisée.");
        const updatedAt = FieldValue.serverTimestamp();
        transaction.update(ref, {
          status,
          resolutionCode: status === "RESOLVED" ? resolutionCode : null,
          updatedByUid: admin.uid,
          updatedAt,
        });
        transaction.create(auditRef, {
          actorUid: admin.uid,
          action: "diagnostic_operational_incident_status_updated",
          resource: ref.path,
          fromStatus: previousStatus,
          toStatus: status,
          ...(status === "RESOLVED" ? { resolutionCode } : {}),
          createdAt: FieldValue.serverTimestamp(),
        });
        outcome = { previousStatus, status };
      });
      return res.status(200).json({ ok: true, incidentId, ...outcome });
    } catch (error) {
      if (error instanceof ApiError) return fail(res, error.status, error.code, error.message);
      logger.error("NEXA diagnostic incidents admin failed", { errorName: error instanceof Error ? error.name : "unknown-error" });
      return fail(res, 500, "admin-diagnostic-incidents-unavailable", "Les incidents diagnostic ne sont pas accessibles.");
    }
  });

  return { nexaAdminDiagnosticIncidents };
};
