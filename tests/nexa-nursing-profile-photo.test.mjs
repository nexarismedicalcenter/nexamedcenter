import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, before, beforeEach, test } from "node:test";
import { once } from "node:events";
import { createServer } from "node:http";
import { deleteApp, initializeApp } from "firebase-admin/app";
import { FieldValue, getFirestore } from "firebase-admin/firestore";

const projectId = "demo-nexaris";
const firestoreHost = process.env.FIRESTORE_EMULATOR_HOST || "";
const localHost = (value) => value && ["127.0.0.1", "localhost", "[::1]", "::1"].includes(new URL(`http://${value.replace(/^https?:\/\//, "")}`).hostname);
if (!localHost(firestoreHost)) throw new Error("Refusing profile photo tests without the local Firestore Emulator.");

class ApiError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

const functionRequire = createRequire(new URL("../functions/nexa-nursing-profile-photo.js", import.meta.url));
const createProfilePhotoFunction = functionRequire("../functions/nexa-nursing-profile-photo.js");
const sharp = functionRequire("sharp");
const app = initializeApp({ projectId }, "nexa-nursing-profile-photo-tests");
const db = getFirestore(app);
const storedObjects = new Map();
const scannerServer = createServer(async (req, res) => {
  for await (const _chunk of req) { /* consume the bounded test image */ }
  res.writeHead(scannerStatus === "CLEAN" || scannerStatus === "INFECTED" ? 200 : 503, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ status: scannerStatus, scannerVersion: "test-clamav" }));
});
let scannerStatus = "CLEAN";
let previousScannerUrl;
let previousScannerAudience;
let endpoint;

const bucket = {
  file(path) {
    return {
      async save(buffer, options) {
        storedObjects.set(path, {
          buffer: Buffer.from(buffer),
          contentType: options.metadata.contentType,
          metadata: { ...options.metadata.metadata },
        });
      },
      async getMetadata() {
        const object = storedObjects.get(path);
        if (!object) throw new Error("storage-object-not-found");
        return [{ contentType: object.contentType, metadata: object.metadata }];
      },
      async getSignedUrl() {
        if (!storedObjects.has(path)) throw new Error("storage-object-not-found");
        return [`https://storage.example.test/${encodeURIComponent(path)}?signature=test-only`];
      },
      async delete() { storedObjects.delete(path); },
    };
  },
};

async function clearFirestoreEmulator() {
  const response = await fetch(`http://${firestoreHost}/emulator/v1/projects/${projectId}/databases/(default)/documents`, { method: "DELETE" });
  assert.equal(response.ok, true, "Firestore Emulator must be available and clearable.");
}

function makeRequest({ method = "GET", uid = "nexa-nurse-photo-test", body } = {}) {
  const rawBody = body === undefined ? Buffer.from("{}") : Buffer.from(JSON.stringify(body));
  return {
    method,
    authUid: uid,
    body,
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
  await endpoint(makeRequest(options), response);
  return response;
}

async function sampleJpeg() {
  return sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 75, g: 122, b: 164 } } }).jpeg().toBuffer();
}

before(async () => {
  scannerServer.listen(0, "127.0.0.1");
  await once(scannerServer, "listening");
  previousScannerUrl = process.env.NEXA_MALWARE_SCANNER_URL;
  previousScannerAudience = process.env.NEXA_MALWARE_SCANNER_AUDIENCE;
  process.env.NEXA_MALWARE_SCANNER_URL = `http://127.0.0.1:${scannerServer.address().port}`;
  process.env.NEXA_MALWARE_SCANNER_AUDIENCE = "";
  endpoint = createProfilePhotoFunction({
    db,
    FieldValue,
    storage: { bucket: () => bucket },
    ApiError,
    requireUser: async (req) => {
      if (!req.authUid) throw new ApiError(401, "unauthenticated", "Connexion requise.");
      return { uid: req.authUid };
    },
    requireAppCheckToken: async () => {},
    enforceUserRateLimit: async () => {},
    setCors: (_req, res) => { res.set("Access-Control-Allow-Origin", "https://nexarishaiti.com"); return true; },
    fail: (res, status, code, message) => res.status(status).json({ ok: false, code, error: message }),
    logger: { error() {}, warn() {} },
  });
});

beforeEach(async () => {
  scannerStatus = "CLEAN";
  storedObjects.clear();
  await clearFirestoreEmulator();
  await db.doc("providerProfiles/nexa-nurse-photo-test").set({
    type: "nurse", status: "verified", nursingCredentialsVerified: true,
    nursingServiceProfile: { serviceIds: ["home-care"] }, serviceProfileStatus: "INCOMPLETE",
    nursingDirectoryListed: false, publiclyListed: false,
  });
});

after(async () => {
  await new Promise((resolve, reject) => scannerServer.close((error) => error ? reject(error) : resolve()));
  if (previousScannerUrl === undefined) delete process.env.NEXA_MALWARE_SCANNER_URL;
  else process.env.NEXA_MALWARE_SCANNER_URL = previousScannerUrl;
  if (previousScannerAudience === undefined) delete process.env.NEXA_MALWARE_SCANNER_AUDIENCE;
  else process.env.NEXA_MALWARE_SCANNER_AUDIENCE = previousScannerAudience;
  await deleteApp(app);
});

test("nurse photo upload requires explicit public-display consent", async () => {
  const image = await sampleJpeg();
  const response = await call({ method: "POST", body: { photoBase64: image.toString("base64"), consentToPublicDisplay: false } });
  assert.equal(response.statusCode, 400);
  assert.equal(response.body.code, "nursing-photo-consent-required");
  assert.equal(storedObjects.size, 0);
  assert.equal((await db.doc("providerProfiles/nexa-nurse-photo-test").get()).get("nursingProfilePhotoPath"), undefined);
});

test("clean photo is normalized, private, consent-stamped and left pending admin review", async () => {
  const image = await sampleJpeg();
  const response = await call({ method: "POST", body: { photoBase64: image.toString("base64"), consentToPublicDisplay: true } });
  assert.equal(response.statusCode, 200, JSON.stringify(response.body));
  assert.equal(response.body.photoStatus, "PENDING_REVIEW");
  assert.match(response.body.photoUrl, /^https:\/\/storage\.example\.test\//);
  assert.equal(storedObjects.size, 1);

  const [path, object] = [...storedObjects.entries()][0];
  assert.match(path, /^nexa-nursing-profile-photos\/nexa-nurse-photo-test\/[a-f0-9]{32}\.jpg$/);
  assert.equal(object.contentType, "image/jpeg");
  assert.equal(object.metadata.nexaScanStatus, "CLEAN");
  assert.equal(object.metadata.nexaOwnerUid, "nexa-nurse-photo-test");
  assert.equal(object.metadata.nexaConsentVersion, "nexa-nursing-photo-v1");

  const profile = await db.doc("providerProfiles/nexa-nurse-photo-test").get();
  assert.equal(profile.get("nursingProfilePhotoPath"), path);
  assert.equal(profile.get("nursingProfilePhotoStatus"), "PENDING_REVIEW");
  assert.equal(profile.get("nursingProfilePhotoConsentVersion"), "nexa-nursing-photo-v1");
  assert.equal(profile.get("nursingDirectoryListed"), false);
  assert.equal(profile.get("publiclyListed"), false);
  assert.equal((await db.collection("adminAuditLogs").where("actorUid", "==", "nexa-nurse-photo-test").get()).size, 1);

  const read = await call();
  assert.equal(read.statusCode, 200, JSON.stringify(read.body));
  assert.equal(read.body.photoStatus, "PENDING_REVIEW");
  assert.equal(read.body.consentToPublicDisplay, true);
  assert.equal(read.body.photoUrl, response.body.photoUrl);
});

test("infected or unverifiable photos never reach Storage", async () => {
  scannerStatus = "INFECTED";
  const image = await sampleJpeg();
  const infected = await call({ method: "POST", body: { photoBase64: image.toString("base64"), consentToPublicDisplay: true } });
  assert.equal(infected.statusCode, 422);
  assert.equal(infected.body.code, "malware-detected");
  assert.equal(storedObjects.size, 0);

  scannerStatus = "UNKNOWN";
  const unavailable = await call({ method: "POST", body: { photoBase64: image.toString("base64"), consentToPublicDisplay: true } });
  assert.equal(unavailable.statusCode, 503);
  assert.equal(unavailable.body.code, "malware-scanner-unavailable");
  assert.equal(storedObjects.size, 0);
});

test("unverified accounts cannot upload a profile photo", async () => {
  await db.doc("providerProfiles/not-a-verified-nurse").set({ type: "nurse", status: "pending", nursingCredentialsVerified: false });
  const denied = await call({ uid: "not-a-verified-nurse", method: "POST", body: { photoBase64: "", consentToPublicDisplay: true } });
  assert.equal(denied.statusCode, 403);
  assert.equal(denied.body.code, "verified-provider-required");
  assert.equal(storedObjects.size, 0);
});
