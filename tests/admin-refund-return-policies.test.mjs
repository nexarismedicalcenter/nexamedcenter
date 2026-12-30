import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, beforeEach, test } from "node:test";

const projectId = "demo-nexaris";
const firestoreHost = process.env.FIRESTORE_EMULATOR_HOST || "";
const isLocal = (value) => value && ["127.0.0.1", "localhost", "[::1]", "::1"].includes(new URL(`http://${value.replace(/^https?:\/\//, "")}`).hostname);
if (!isLocal(firestoreHost)) throw new Error("Refusing refund and return tests without the local Firestore Emulator.");

class ApiError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

const functionsRequire = createRequire(new URL("../functions/index.js", import.meta.url));
const { deleteApp, initializeApp } = functionsRequire("firebase-admin/app");
const { FieldValue, getFirestore } = functionsRequire("firebase-admin/firestore");
const createNexaAdminFunctions = functionsRequire("./nexa-admin.js");
const createNexaAdminPharmacyFunctions = functionsRequire("./nexa-admin-pharmacy.js");
const app = initializeApp({ projectId }, "nexa-admin-refund-return-policy-tests");
const db = getFirestore(app);
const adminUid = "nexa-refund-return-admin";
const notifications = [];

const dependencies = {
  db,
  FieldValue,
  storage: { bucket: () => ({}) },
  auth: { getUser: async (uid) => ({ uid, disabled: false }) },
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
};

const adminEndpoints = createNexaAdminFunctions(dependencies);
const pharmacyEndpoints = createNexaAdminPharmacyFunctions(dependencies);

async function clearFirestoreEmulator() {
  const response = await fetch(`http://${firestoreHost}/emulator/v1/projects/${projectId}/databases/(default)/documents`, { method: "DELETE" });
  assert.equal(response.ok, true, "Firestore Emulator must be available and clearable.");
}

function makeRequest({ uid = adminUid, method = "POST", query = {}, body = {} } = {}) {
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

async function createSettledOrder({ id, kind, amount = 1_000, transactionFee = 35, status = "COMPLETED", items = [] }) {
  const patientUid = `synthetic-patient-${id}`;
  const paymentRef = `payment-${id}-reference-0001`;
  await db.collection("patientProfiles").doc(patientUid).set({ role: "patient" });
  await db.collection("nexaOrders").doc(id).set({
    kind,
    status,
    paymentStatus: "PAID",
    settlementStatus: "CONFIRMED",
    refundRequired: false,
    patientUid,
    providerUid: "synthetic-provider-pharmacy",
    providerName: "Pharmacie de test",
    orderNumber: `NMC-TEST-${id}`,
    amount,
    transactionFee,
    totalAmount: amount + transactionFee,
    currency: "HTG",
    moncashPaymentRef: paymentRef,
    items,
    createdAt: FieldValue.serverTimestamp(),
  });
  await db.collection("paymentIntents").doc(paymentRef).set({
    status: "paid",
    resourceType: `${kind}-order`,
    resourcePath: `nexaOrders/${id}`,
    uid: patientUid,
    amount: amount + transactionFee,
    serviceAmount: amount,
    transactionFee,
    currency: "HTG",
  });
  return { id, patientUid, paymentRef };
}

beforeEach(async () => {
  process.env.NEXA_ADMIN_UIDS = adminUid;
  notifications.length = 0;
  await clearFirestoreEmulator();
});

after(async () => { await deleteApp(app); });

test("partial refunds cover pharmacy, laboratory, and imaging without refunding NEXARIS fees", async () => {
  const types = [
    ["pharmacy", "pharmacy-order"],
    ["laboratory", "laboratory-order"],
    ["imaging", "imaging-order"],
  ];

  for (const [kind, resourceType] of types) {
    const order = await createSettledOrder({ id: `refund-${kind}-001`, kind });
    const response = await call(adminEndpoints.nexaAdminPartialServiceRefunds, {
      body: {
        resourceType,
        resourceId: order.id,
        amount: 100,
        reason: "Service incomplet déclaré",
        refundMethod: "NEXA_WALLET",
        requestId: `refund-request-${kind}-0001`,
        confirmAction: true,
      },
    });

    assert.equal(response.statusCode, 200, JSON.stringify(response.body));
    assert.equal(response.body.remainingAmount, 900);
    assert.equal(response.body.alreadyProcessed, false);
    assert.equal((await db.collection("nexaPatientWallets").doc(order.patientUid).get()).get("availableMinor"), 10_000);
    const source = await db.collection("nexaOrders").doc(order.id).get();
    assert.equal(source.get("refundedAmountMinor"), 10_000);
    assert.equal(source.get("amount"), 1_000);
    assert.equal(source.get("transactionFee"), 35);
    assert.equal(source.get("refundStatus"), "PARTIALLY_COMPLETED");
  }
});

test("partial Wallet refunds are idempotent and cannot exceed the remaining service price", async () => {
  const order = await createSettledOrder({ id: "refund-cap-001", kind: "laboratory", transactionFee: 50 });
  const firstBody = {
    resourceType: "laboratory-order",
    resourceId: order.id,
    amount: 600,
    reason: "Partie du service non réalisée",
    refundMethod: "NEXA_WALLET",
    requestId: "refund-request-cap-first-0001",
    confirmAction: true,
  };
  const first = await call(adminEndpoints.nexaAdminPartialServiceRefunds, { body: firstBody });
  assert.equal(first.statusCode, 200, JSON.stringify(first.body));
  const retry = await call(adminEndpoints.nexaAdminPartialServiceRefunds, { body: firstBody });
  assert.equal(retry.statusCode, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.alreadyProcessed, true);
  assert.equal((await db.collection("nexaPatientWallets").doc(order.patientUid).get()).get("availableMinor"), 60_000);

  const overBalance = await call(adminEndpoints.nexaAdminPartialServiceRefunds, {
    body: { ...firstBody, amount: 401, requestId: "refund-request-cap-over-0001" },
  });
  assert.equal(overBalance.statusCode, 409);
  assert.equal(overBalance.body.code, "refund-exceeds-service-balance");

  const lastBalance = await call(adminEndpoints.nexaAdminPartialServiceRefunds, {
    body: { ...firstBody, amount: 400, requestId: "refund-request-cap-last-0001" },
  });
  assert.equal(lastBalance.statusCode, 200, JSON.stringify(lastBalance.body));
  assert.equal(lastBalance.body.remainingAmount, 0);
  const finalOrder = await db.collection("nexaOrders").doc(order.id).get();
  assert.equal(finalOrder.get("status"), "REFUNDED");
  assert.equal(finalOrder.get("paymentStatus"), "REFUNDED");
  assert.equal(finalOrder.get("refundedAmount"), 1_000);
  assert.equal(finalOrder.get("transactionFee"), 50);
  assert.equal((await db.collection("nexaPatientWallets").doc(order.patientUid).get()).get("availableMinor"), 100_000);

  const extra = await call(adminEndpoints.nexaAdminPartialServiceRefunds, {
    body: { ...firstBody, amount: 1, requestId: "refund-request-cap-extra-0001" },
  });
  assert.equal(extra.statusCode, 409);
  assert.equal((await db.collection("nexaPatientWallets").doc(order.patientUid).get()).get("availableMinor"), 100_000);
});

test("manual cash refunds require a reason and receipt reference and do not credit Wallet", async () => {
  const order = await createSettledOrder({ id: "refund-cash-001", kind: "imaging", amount: 500, transactionFee: 20 });
  const body = {
    resourceType: "imaging-order",
    resourceId: order.id,
    amount: 200,
    reason: "Une prestation non réalisée",
    refundMethod: "CASH_MANUAL",
    requestId: "refund-request-cash-first-0001",
    confirmAction: true,
  };
  const missingReceipt = await call(adminEndpoints.nexaAdminPartialServiceRefunds, { body });
  assert.equal(missingReceipt.statusCode, 400);
  assert.equal(missingReceipt.body.code, "refund-receipt-required");
  assert.equal((await db.collection("nexaPatientWallets").doc(order.patientUid).get()).exists, false);

  const valid = await call(adminEndpoints.nexaAdminPartialServiceRefunds, {
    body: { ...body, receiptReference: "RECU-TEST-2026-001" },
  });
  assert.equal(valid.statusCode, 200, JSON.stringify(valid.body));
  assert.equal(valid.body.refundMethod, "CASH_MANUAL");
  assert.equal((await db.collection("nexaPatientWallets").doc(order.patientUid).get()).exists, false);
  const history = await db.collection("nexaOrders").doc(order.id).collection("refunds").get();
  assert.equal(history.size, 1);
  assert.equal(history.docs[0].get("receiptReference"), "RECU-TEST-2026-001");
  assert.equal(history.docs[0].get("reason"), body.reason);

  const duplicateReceipt = await call(adminEndpoints.nexaAdminPartialServiceRefunds, {
    body: { ...body, receiptReference: "RECU-TEST-2026-001", requestId: "refund-request-cash-second-0001" },
  });
  assert.equal(duplicateReceipt.statusCode, 409);
  assert.equal(duplicateReceipt.body.code, "refund-receipt-already-used");
});

test("pharmacy returns stay quarantined, never restock, and are idempotent", async () => {
  const order = await createSettledOrder({
    id: "pharmacy-return-001",
    kind: "pharmacy",
    items: [{ productId: "pharmacy-product-001", name: "Médicament synthétique", quantity: 5, reservedLots: [{ lotNumber: "LOT-TEST-001", quantity: 5 }] }],
  });
  await db.collection("pharmacyProducts").doc("pharmacy-product-001").set({
    providerUid: "synthetic-provider-pharmacy",
    stock: 5,
    lots: [{ lotNumber: "LOT-TEST-001", quantityAvailable: 5, reservedQuantity: 0, quantityReceived: 5, status: "ACTIVE" }],
  });

  const returnBody = {
    action: "RETURN_QUARANTINE",
    orderId: order.id,
    itemIndex: 0,
    quantity: 2,
    reason: "Retour signalé après remise",
    requestId: "pharmacy-return-request-0001",
  };
  const first = await call(pharmacyEndpoints.nexaAdminPharmacyOrders, { body: returnBody });
  assert.equal(first.statusCode, 200, JSON.stringify(first.body));
  assert.equal(first.body.status, "QUARANTINED");
  assert.equal(first.body.stockRestocked, false);

  const retry = await call(pharmacyEndpoints.nexaAdminPharmacyOrders, { body: returnBody });
  assert.equal(retry.statusCode, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.alreadyProcessed, true);
  const updatedOrder = await db.collection("nexaOrders").doc(order.id).get();
  assert.equal(updatedOrder.get("items")[0].returnedQuantity, 2);
  const product = await db.collection("pharmacyProducts").doc("pharmacy-product-001").get();
  assert.equal(product.get("stock"), 5);
  assert.equal(product.get("lots")[0].quantityAvailable, 5);

  const returns = await db.collection("pharmacyQuarantinedReturns").get();
  assert.equal(returns.size, 1);
  assert.equal(returns.docs[0].get("status"), "QUARANTINED");
  assert.equal(returns.docs[0].get("sellable"), false);
  const movements = await db.collection("pharmacyStockMovements").where("orderId", "==", order.id).get();
  assert.equal(movements.size, 1);
  assert.equal(movements.docs[0].get("movementType"), "CUSTOMER_RETURN_QUARANTINE");
  assert.equal(movements.docs[0].get("direction"), "NONE");
  assert.equal(movements.docs[0].get("sellable"), false);

  const overReturn = await call(pharmacyEndpoints.nexaAdminPharmacyOrders, {
    body: { ...returnBody, quantity: 4, requestId: "pharmacy-return-request-0002" },
  });
  assert.equal(overReturn.statusCode, 409);
  assert.equal(overReturn.body.code, "pharmacy-return-exceeds-quantity");
});
