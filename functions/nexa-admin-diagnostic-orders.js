"use strict";

const { onRequest } = require("firebase-functions/v2/https");
const { parseNexaLocalDateRange } = require("./nexa-admin-date");

const REGION = "us-east4";
const ORDER_KINDS = new Set(["laboratory", "imaging"]);
const PAGE_SIZE = 25;
const MAX_BODY_BYTES = 4_096;
const FINANCE_ORDER_LIMIT = 2_000;

function cleanText(value, maximum) {
  return typeof value === "string"
    ? value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, maximum)
    : "";
}

function safeDate(value) {
  return value && typeof value.toDate === "function" ? value.toDate().toISOString() : null;
}

function safeAmount(value) {
  const amount = Number(value);
  return Number.isSafeInteger(amount) && amount >= 0 ? amount : 0;
}

module.exports = function createNexaAdminDiagnosticOrderFunctions(dependencies) {
  const {
    db, FieldValue, ApiError, requireUser, requireAppCheckToken,
    enforceUserRateLimit, setCors, fail, logger,
  } = dependencies;

  const nexaAdminDiagnosticOrders = onRequest({ region: REGION, maxInstances: 10 }, async (req, res) => {
    if (!setCors(req, res)) return fail(res, 403, "origin-not-allowed", "Origine non autorisée.");
    if (req.method === "OPTIONS") return res.status(204).end();
    if (req.method !== "POST") {
      res.set("Allow", "POST, OPTIONS");
      return fail(res, 405, "method-not-allowed", "Méthode non autorisée.");
    }
    if ((Number(req.get("Content-Length")) || 0) > MAX_BODY_BYTES ||
      (Buffer.isBuffer(req.rawBody) && req.rawBody.length > MAX_BODY_BYTES)) {
      return fail(res, 413, "request-too-large", "La demande est trop volumineuse.");
    }

    try {
      const admin = await requireUser(req);
      await requireAppCheckToken(req);
      const administrators = new Set(String(process.env.NEXA_ADMIN_UIDS || "").split(",").map((value) => value.trim()).filter(Boolean));
      if (!administrators.size) throw new ApiError(503, "admin-access-not-configured", "L’accès administrateur NEXA n’est pas configuré.");
      if (!administrators.has(admin.uid)) throw new ApiError(403, "administrator-required", "Accès administrateur requis.");
      await enforceUserRateLimit(admin.uid, "admin-diagnostic-orders", 30, 60_000);

      const raw = Buffer.isBuffer(req.rawBody)
        ? req.rawBody
        : Buffer.from(typeof req.body === "string" ? req.body : JSON.stringify(req.body || {}), "utf8");
      if (raw.byteLength > MAX_BODY_BYTES) throw new ApiError(413, "request-too-large", "La demande est trop volumineuse.");
      let body;
      try {
        body = JSON.parse(raw.toString("utf8"));
      } catch {
        throw new ApiError(400, "invalid-request", "La demande n’est pas valide.");
      }
      if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).some((key) => !["action", "type", "cursor", "from", "to", "orderId"].includes(key))) {
        throw new ApiError(400, "invalid-request", "La demande n’est pas valide.");
      }

      const action = cleanText(body.action, 20).toUpperCase();
      if (action === "STATUS_TIMELINE") {
        if (["type", "cursor", "from", "to"].some((key) => body[key] !== undefined)) throw new ApiError(400, "invalid-request", "Les champs de suivi ne correspondent pas à l’action demandée.");
        const orderId = cleanText(body.orderId, 200);
        if (!/^[A-Za-z0-9_-]{10,200}$/.test(orderId)) throw new ApiError(400, "invalid-order-id", "La référence de commande n’est pas valide.");
        const orderSnapshot = await db.collection("nexaOrders").doc(orderId).get();
        if (!orderSnapshot.exists || !ORDER_KINDS.has(String(orderSnapshot.get("kind") || ""))) throw new ApiError(404, "diagnostic-order-not-found", "La commande diagnostique est introuvable.");
        const eventSnapshot = await db.collection("nexaOrderEvents").where("orderId", "==", orderId).limit(50).get();
        const timeline = eventSnapshot.docs.map((document) => {
          const event = document.data() || {};
          return { fromStatus: cleanText(event.fromStatus, 40), toStatus: cleanText(event.toStatus, 40), action: cleanText(event.action, 40), createdAt: safeDate(event.createdAt) };
        }).sort((left, right) => Date.parse(left.createdAt || "") - Date.parse(right.createdAt || ""));
        await db.collection("adminAuditLogs").doc().create({ actorUid: admin.uid, action: "admin_diagnostic_order_timeline_viewed", resource: orderSnapshot.ref.path, eventCount: timeline.length, createdAt: FieldValue.serverTimestamp() });
        res.set("Cache-Control", "no-store, max-age=0");
        return res.status(200).json({ ok: true, orderId, timeline });
      }
      if (action === "DETAILS") {
        if (["type", "cursor", "from", "to"].some((key) => body[key] !== undefined)) {
          throw new ApiError(400, "invalid-request", "Les champs de détail ne correspondent pas à l’action demandée.");
        }
        const orderId = cleanText(body.orderId, 200);
        if (!/^[A-Za-z0-9_-]{10,200}$/.test(orderId)) throw new ApiError(400, "invalid-order-id", "La référence de commande n’est pas valide.");
        const orderSnapshot = await db.collection("nexaOrders").doc(orderId).get();
        if (!orderSnapshot.exists || !ORDER_KINDS.has(String(orderSnapshot.get("kind") || ""))) {
          throw new ApiError(404, "diagnostic-order-not-found", "La commande diagnostique est introuvable.");
        }
        const sourceItems = Array.isArray(orderSnapshot.get("items")) ? orderSnapshot.get("items") : [];
        const items = sourceItems.slice(0, 10).map((item, index) => ({
          number: index + 1,
          name: cleanText(item?.name, 180) || "Examen sans nom",
          category: cleanText(item?.category, 120),
          amount: safeAmount(item?.lineTotal ?? item?.price),
          resultStatus: cleanText(item?.resultStatus, 40) || "NOT_SUBMITTED",
          hasResult: typeof item?.resultId === "string" && item.resultId.length > 0,
        }));
        await db.collection("adminAuditLogs").doc().create({
          actorUid: admin.uid,
          action: "admin_diagnostic_order_details_viewed",
          resource: orderSnapshot.ref.path,
          itemCount: items.length,
          createdAt: FieldValue.serverTimestamp(),
        });
        res.set("Cache-Control", "no-store, max-age=0");
        return res.status(200).json({ ok: true, orderId, kind: cleanText(orderSnapshot.get("kind"), 20), items });
      }
      if (action !== "LIST") throw new ApiError(400, "invalid-action", "L’action demandée n’est pas valide.");
      if (body.orderId !== undefined) throw new ApiError(400, "invalid-request", "La référence de commande n’est pas utilisée pour cette action.");
      const type = cleanText(body.type, 20) || "all";
      if (!["all", ...ORDER_KINDS].includes(type)) throw new ApiError(400, "invalid-order-type", "Le filtre de commandes n’est pas valide.");
      if ((body.from !== undefined && typeof body.from !== "string") || (body.to !== undefined && typeof body.to !== "string")) {
        throw new ApiError(400, "invalid-diagnostic-order-period", "La période sélectionnée n’est pas valide.");
      }
      const fromValue = typeof body.from === "string" ? body.from : "";
      const toValue = typeof body.to === "string" ? body.to : "";
      const period = fromValue || toValue ? parseNexaLocalDateRange(fromValue, toValue) : null;
      if ((fromValue || toValue) && !period) {
        throw new ApiError(400, "invalid-diagnostic-order-period", "Choisissez une période inclusive valide de 1 à 31 jours.");
      }
      const cursor = body.cursor === undefined ? "" : cleanText(body.cursor, 200);
      if (body.cursor !== undefined && (!cursor || !/^[A-Za-z0-9_-]{10,200}$/.test(cursor))) {
        throw new ApiError(400, "invalid-order-cursor", "Le repère de pagination n’est pas valide.");
      }

      let query = db.collection("nexaOrders");
      if (type === "all") query = query.where("kind", "in", Array.from(ORDER_KINDS));
      else query = query.where("kind", "==", type);
      if (period) {
        query = query.where("createdAt", ">=", period.fromDate).where("createdAt", "<", period.toExclusiveDate);
      }
      query = query.orderBy("createdAt", "desc");

      if (cursor) {
        const cursorSnapshot = await db.collection("nexaOrders").doc(cursor).get();
        const cursorCreatedAt = cursorSnapshot.exists ? Date.parse(safeDate(cursorSnapshot.get("createdAt")) || "") : Number.NaN;
        if (!cursorSnapshot.exists || !ORDER_KINDS.has(String(cursorSnapshot.get("kind") || "")) ||
          !Number.isFinite(cursorCreatedAt) ||
          (type !== "all" && cursorSnapshot.get("kind") !== type) ||
          (period && (cursorCreatedAt < period.fromDate.getTime() || cursorCreatedAt >= period.toExclusiveDate.getTime()))) {
          throw new ApiError(400, "invalid-order-cursor", "Le repère de pagination n’appartient pas à cette file.");
        }
        query = query.startAfter(cursorSnapshot);
      }

      const snapshot = await query.limit(PAGE_SIZE + 1).get();
      const hasMore = snapshot.docs.length > PAGE_SIZE;
      const page = snapshot.docs.slice(0, PAGE_SIZE);
      const orders = page.map((document) => {
        const data = document.data() || {};
        const amount = safeAmount(data.amount);
        const transactionFee = safeAmount(data.transactionFee);
        return {
          id: document.id,
          orderNumber: cleanText(data.orderNumber, 80) || "Référence indisponible",
          kind: cleanText(data.kind, 20),
          providerName: cleanText(data.providerName, 120) || "Partenaire NEXA",
          status: cleanText(data.status, 40) || "UNKNOWN",
          paymentStatus: cleanText(data.paymentStatus, 40) || "UNKNOWN",
          settlementStatus: cleanText(data.settlementStatus, 40) || "UNKNOWN",
          paymentMethod: cleanText(data.paymentMethod, 30) || "UNKNOWN",
          itemCount: Array.isArray(data.items) ? data.items.length : 0,
          amount,
          refundedAmount: safeAmount(data.refundedAmount),
          refundedAmountMinor: Number.isSafeInteger(data.refundedAmountMinor) ? data.refundedAmountMinor : safeAmount(data.refundedAmount) * 100,
          refundStatus: cleanText(data.refundStatus, 40),
          refundMethod: cleanText(data.refundMethod, 40),
          transactionFee,
          totalAmount: safeAmount(data.totalAmount) || amount + transactionFee,
          currency: "HTG",
          createdAt: safeDate(data.createdAt),
        };
      });

      await db.collection("adminAuditLogs").doc().create({
        actorUid: admin.uid,
        action: "admin_diagnostic_orders_listed",
        type,
        orderCount: orders.length,
        ...(period ? { periodFrom: period.fromDate, periodTo: period.toDate, timeZone: period.timeZone } : {}),
        createdAt: FieldValue.serverTimestamp(),
      });
      res.set("Cache-Control", "no-store, max-age=0");
      return res.status(200).json({
        ok: true,
        orders,
        hasMore,
        nextCursor: hasMore && page.length ? page[page.length - 1].id : null,
        period: period ? { from: period.from, to: period.to, timeZone: period.timeZone } : null,
      });
    } catch (error) {
      if (error instanceof ApiError) return fail(res, error.status, error.code, error.message);
      logger.error("NEXA diagnostic orders admin list failed", {
        errorName: error instanceof Error ? error.name : "unknown-error",
      });
      return fail(res, 500, "admin-diagnostic-orders-unavailable", "Les commandes diagnostic ne sont pas disponibles.");
    }
  });

  const nexaAdminDiagnosticFinanceReport = onRequest({ region: REGION, maxInstances: 5 }, async (req, res) => {
    if (!setCors(req, res)) return fail(res, 403, "origin-not-allowed", "Origine non autorisée.");
    if (req.method === "OPTIONS") return res.status(204).end();
    if (req.method !== "GET") {
      res.set("Allow", "GET, OPTIONS");
      return fail(res, 405, "method-not-allowed", "Méthode non autorisée.");
    }

    try {
      const admin = await requireUser(req);
      await requireAppCheckToken(req);
      const administrators = new Set(String(process.env.NEXA_ADMIN_UIDS || "").split(",").map((value) => value.trim()).filter(Boolean));
      if (!administrators.size) throw new ApiError(503, "admin-access-not-configured", "L’accès administrateur NEXA n’est pas configuré.");
      if (!administrators.has(admin.uid)) throw new ApiError(403, "administrator-required", "Accès administrateur requis.");
      await enforceUserRateLimit(admin.uid, "admin-diagnostic-finance-report", 20, 60_000);

      const fromValue = typeof req.query?.from === "string" ? req.query.from : "";
      const toValue = typeof req.query?.to === "string" ? req.query.to : "";
      const period = parseNexaLocalDateRange(fromValue, toValue);
      if (!period) {
        throw new ApiError(400, "invalid-diagnostic-finance-period", "Choisissez une période inclusive valide de 1 à 31 jours.");
      }

      const byService = {};
      for (const kind of ORDER_KINDS) {
        const snapshot = await db.collection("nexaOrders")
          .where("kind", "==", kind)
          .where("createdAt", ">=", period.fromDate)
          .where("createdAt", "<", period.toExclusiveDate)
          .orderBy("createdAt", "desc")
          .limit(FINANCE_ORDER_LIMIT + 1)
          .get();
        if (snapshot.docs.length > FINANCE_ORDER_LIMIT) {
          throw new ApiError(400, "diagnostic-finance-period-too-large", "Cette période contient trop de commandes. Réduisez la plage de dates.");
        }

        const statusCounts = {};
        const paymentStatusCounts = {};
        const paymentMethodCounts = {};
        const refundMethodCounts = {};
        let confirmedPaymentCount = 0;
        let serviceAmountTotal = 0;
        let transactionFeeTotal = 0;
        let totalCharged = 0;
        let refundedServiceAmount = 0;
        for (const document of snapshot.docs) {
          const order = document.data() || {};
          const status = cleanText(order.status, 48).toUpperCase() || "UNKNOWN";
          const paymentStatus = cleanText(order.paymentStatus, 40).toUpperCase() || "UNKNOWN";
          const paymentMethod = cleanText(order.paymentMethod, 24).toUpperCase() || "UNKNOWN";
          statusCounts[status] = (statusCounts[status] || 0) + 1;
          paymentStatusCounts[paymentStatus] = (paymentStatusCounts[paymentStatus] || 0) + 1;
          paymentMethodCounts[paymentMethod] = (paymentMethodCounts[paymentMethod] || 0) + 1;
          if (["PAID", "REFUNDED"].includes(paymentStatus)) {
            const amount = safeAmount(order.amount);
            const fee = safeAmount(order.transactionFee);
            const total = safeAmount(order.totalAmount) || amount + fee;
            confirmedPaymentCount += 1;
            serviceAmountTotal += amount;
            transactionFeeTotal += fee;
            totalCharged += total;
            if (safeAmount(order.refundedAmount) > 0) {
              const refundAmount = safeAmount(order.refundedAmount);
              const refundMethod = cleanText(order.refundMethod, 32).toUpperCase() || "UNSPECIFIED";
              refundedServiceAmount += refundAmount;
              refundMethodCounts[refundMethod] = (refundMethodCounts[refundMethod] || 0) + 1;
            }
          }
        }
        byService[kind] = {
          orderCount: snapshot.size,
          confirmedPaymentCount,
          statusCounts,
          paymentStatusCounts,
          paymentMethodCounts,
          refundMethodCounts,
          grossServiceAmount: serviceAmountTotal,
          transactionFeesForNexaris: transactionFeeTotal,
          grossTotalCharged: totalCharged,
          refundedServiceAmount,
        };
      }

      const report = {
        period: { from: fromValue, to: toValue, timeZone: period.timeZone },
        byService,
        orderCount: Object.values(byService).reduce((sum, item) => sum + item.orderCount, 0),
        confirmedPaymentCount: Object.values(byService).reduce((sum, item) => sum + item.confirmedPaymentCount, 0),
        grossServiceAmount: Object.values(byService).reduce((sum, item) => sum + item.grossServiceAmount, 0),
        transactionFeesForNexaris: Object.values(byService).reduce((sum, item) => sum + item.transactionFeesForNexaris, 0),
        grossTotalCharged: Object.values(byService).reduce((sum, item) => sum + item.grossTotalCharged, 0),
        refundedServiceAmount: Object.values(byService).reduce((sum, item) => sum + item.refundedServiceAmount, 0),
        currency: "HTG",
        accountingNote: "Les paiements confirmés indiquent les montants initiaux; les remboursements du prix des services sont présentés à part. Les frais de transaction restent séparés. Aucune commission ni somme due aux partenaires n’est calculée.",
      };
      await db.collection("adminAuditLogs").doc().create({
        actorUid: admin.uid,
        action: "diagnostic_finance_report_viewed",
        periodFrom: period.fromDate,
        periodTo: period.toDate,
        timeZone: period.timeZone,
        orderCount: report.orderCount,
        createdAt: FieldValue.serverTimestamp(),
      });
      res.set("Cache-Control", "no-store, max-age=0");
      return res.status(200).json({ ok: true, report });
    } catch (error) {
      if (error instanceof ApiError) return fail(res, error.status, error.code, error.message);
      logger.error("NEXA diagnostic finance report failed", { errorName: error instanceof Error ? error.name : "unknown-error" });
      return fail(res, 500, "admin-diagnostic-finance-unavailable", "Le rapport financier laboratoire/imagerie n’est pas disponible.");
    }
  });

  return { nexaAdminDiagnosticOrders, nexaAdminDiagnosticFinanceReport };
};
