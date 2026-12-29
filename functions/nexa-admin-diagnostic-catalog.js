"use strict";

const { onRequest } = require("firebase-functions/v2/https");
const { FieldPath } = require("firebase-admin/firestore");

const REGION = "us-east4";
const PROVIDER_TYPES = new Set(["laboratory", "imaging"]);
const MAX_BODY_BYTES = 16_384;
const MAX_CATALOG_ITEMS = 500;

function cleanText(value, maximum) {
  return typeof value === "string"
    ? value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, maximum)
    : "";
}

function readBody(req) {
  if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body) && !Array.isArray(req.body)) return req.body;
  if (!Buffer.isBuffer(req.rawBody)) return null;
  try {
    const value = JSON.parse(req.rawBody.toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

function projectEntry(document) {
  const data = document.data() || {};
  return {
    id: document.id,
    name: cleanText(data.name, 180),
    category: cleanText(data.category, 120),
    providerTypes: Array.isArray(data.providerTypes) ? data.providerTypes.filter((type) => PROVIDER_TYPES.has(type)) : [],
    aliases: Array.isArray(data.aliases) ? data.aliases.map((alias) => cleanText(alias, 120)).filter(Boolean).slice(0, 30) : [],
    specimenType: cleanText(data.specimenType, 120),
    preparation: cleanText(data.preparation, 1_000),
    anatomicalRegion: cleanText(data.anatomicalRegion, 120),
    technique: cleanText(data.technique, 180),
    active: data.active === true,
    createdAt: data.createdAt && typeof data.createdAt.toDate === "function" ? data.createdAt.toDate().toISOString() : null,
    updatedAt: data.updatedAt && typeof data.updatedAt.toDate === "function" ? data.updatedAt.toDate().toISOString() : null,
  };
}

module.exports = function createNexaAdminDiagnosticCatalogFunctions(dependencies) {
  const { db, FieldValue, ApiError, requireUser, requireAppCheckToken, enforceUserRateLimit, setCors, fail, logger } = dependencies;

  const nexaAdminDiagnosticCatalog = onRequest({ region: REGION, maxInstances: 5 }, async (req, res) => {
    if (!setCors(req, res)) return fail(res, 403, "origin-not-allowed", "Origine non autorisée.");
    if (req.method === "OPTIONS") return res.status(204).end();
    if (!["GET", "POST"].includes(req.method)) {
      res.set("Allow", "GET, POST, OPTIONS");
      return fail(res, 405, "method-not-allowed", "Méthode non autorisée.");
    }
    if (req.method === "POST" && ((Number(req.get("Content-Length")) || 0) > MAX_BODY_BYTES ||
      (Buffer.isBuffer(req.rawBody) && req.rawBody.length > MAX_BODY_BYTES))) {
      return fail(res, 413, "request-too-large", "La fiche de catalogue est trop volumineuse.");
    }

    try {
      const admin = await requireUser(req);
      await requireAppCheckToken(req);
      const administrators = new Set(String(process.env.NEXA_ADMIN_UIDS || "").split(",").map((value) => value.trim()).filter(Boolean));
      if (!administrators.size) throw new ApiError(503, "admin-access-not-configured", "L’accès administrateur NEXA n’est pas configuré.");
      if (!administrators.has(admin.uid)) throw new ApiError(403, "administrator-required", "Accès administrateur requis.");
      await enforceUserRateLimit(admin.uid, req.method === "GET" ? "admin-diagnostic-catalog-read" : "admin-diagnostic-catalog-write", req.method === "GET" ? 30 : 20, 60_000);
      res.set("Cache-Control", "no-store, max-age=0");

      const collection = db.collection("diagnosticServiceCatalog");
      if (req.method === "GET") {
        const requestedType = cleanText(req.query?.type, 20).toLowerCase() || "all";
        if (!["all", ...PROVIDER_TYPES].includes(requestedType)) throw new ApiError(400, "invalid-diagnostic-catalog-type", "Le type de service n’est pas valide.");
        const snapshot = await collection.orderBy(FieldPath.documentId()).limit(MAX_CATALOG_ITEMS + 1).get();
        const truncated = snapshot.docs.length > MAX_CATALOG_ITEMS;
        const entries = snapshot.docs.slice(0, MAX_CATALOG_ITEMS).map(projectEntry)
          .filter((entry) => requestedType === "all" || entry.providerTypes.includes(requestedType))
          .sort((left, right) => left.name.localeCompare(right.name, "fr-HT"));
        await db.collection("adminAuditLogs").doc().create({
          actorUid: admin.uid,
          action: "diagnostic_service_catalog_listed",
          providerType: requestedType,
          resultCount: entries.length,
          truncated,
          createdAt: FieldValue.serverTimestamp(),
        });
        return res.status(200).json({ ok: true, entries, truncated });
      }

      const body = readBody(req);
      const allowedKeys = new Set(["action", "id", "name", "category", "providerTypes", "aliases", "specimenType", "preparation", "anatomicalRegion", "technique", "active"]);
      if (!body || Object.keys(body).some((key) => !allowedKeys.has(key)) || cleanText(body.action, 20).toUpperCase() !== "SAVE") {
        throw new ApiError(400, "invalid-diagnostic-catalog-entry", "La demande de catalogue n’est pas valide.");
      }
      const id = cleanText(body.id, 200);
      if (id && !/^[A-Za-z0-9_-]{10,200}$/.test(id)) throw new ApiError(400, "invalid-diagnostic-catalog-id", "La référence de catalogue n’est pas valide.");
      const name = cleanText(body.name, 180);
      const category = cleanText(body.category, 120);
      const providerTypes = Array.isArray(body.providerTypes)
        ? [...new Set(body.providerTypes.filter((type) => typeof type === "string").map((type) => type.trim().toLowerCase()))]
        : [];
      const aliases = Array.isArray(body.aliases)
        ? [...new Set(body.aliases.map((alias) => cleanText(alias, 120)).filter(Boolean))].slice(0, 30)
        : [];
      if (name.length < 2 || !providerTypes.length || providerTypes.some((type) => !PROVIDER_TYPES.has(type)) ||
        (body.active !== undefined && typeof body.active !== "boolean")) {
        throw new ApiError(400, "invalid-diagnostic-catalog-entry", "Indiquez un nom, un service autorisé et un état valide.");
      }

      const ref = id ? collection.doc(id) : collection.doc();
      const auditRef = db.collection("adminAuditLogs").doc();
      const data = {
        name,
        category,
        providerTypes,
        aliases,
        specimenType: cleanText(body.specimenType, 120),
        preparation: cleanText(body.preparation, 1_000),
        anatomicalRegion: cleanText(body.anatomicalRegion, 120),
        technique: cleanText(body.technique, 180),
        active: body.active !== false,
        updatedByUid: admin.uid,
        updatedAt: FieldValue.serverTimestamp(),
      };
      await db.runTransaction(async (transaction) => {
        const existing = await transaction.get(ref);
        if (id && !existing.exists) throw new ApiError(404, "diagnostic-catalog-entry-not-found", "Cette entrée de catalogue n’existe plus.");
        transaction.set(ref, { ...data, ...(!existing.exists ? { createdAt: FieldValue.serverTimestamp() } : {}) }, { merge: true });
        transaction.create(auditRef, {
          actorUid: admin.uid,
          action: existing.exists ? "diagnostic_service_catalog_entry_updated" : "diagnostic_service_catalog_entry_created",
          resource: ref.path,
          changedFields: ["name", "category", "providerTypes", "aliases", "specimenType", "preparation", "anatomicalRegion", "technique", "active"],
          createdAt: FieldValue.serverTimestamp(),
        });
      });
      return res.status(200).json({ ok: true, id: ref.id });
    } catch (error) {
      if (error instanceof ApiError) return fail(res, error.status, error.code, error.message);
      logger.error("NEXA diagnostic catalog admin failed", { errorName: error instanceof Error ? error.name : "unknown-error" });
      return fail(res, 500, "admin-diagnostic-catalog-unavailable", "Le catalogue diagnostique n’est pas accessible.");
    }
  });

  return { nexaAdminDiagnosticCatalog };
};
