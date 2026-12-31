import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import createNexaHomeVisitFunctions from "../functions/nexa-home-visits.js";
import createNexaNursingVisitFunctions from "../functions/nexa-nursing-visits.js";

const priorFlag = process.env.NEXA_SIGNED_VISIT_REPORT_ADMIN_REVIEW_ENABLED;

function makeResponse() {
  return {
    statusCode: 200,
    headers: {},
    set(name, value) { this.headers[name] = value; return this; },
    status(value) { this.statusCode = value; return this; },
    json(value) { this.body = value; return this; },
    end() { return this; },
  };
}

function makeDependencies() {
  let authCalls = 0;
  return {
    authCalls: () => authCalls,
    dependencies: {
      setCors: () => true,
      fail: (response, status, code, message) => response.status(status).json({ ok: false, code, message }),
      storage: { bucket: () => ({}) },
      requireUser: async () => { authCalls += 1; throw new Error("auth must not run while the policy gate is closed"); },
      requireAppCheckToken: async () => { throw new Error("App Check must not run while the policy gate is closed"); },
      logger: { error() {}, warn() {} },
    },
  };
}

function request(method) {
  return { method, query: {}, body: {}, rawBody: undefined, get: () => "0" };
}

async function assertClosed(handler, method) {
  const response = makeResponse();
  await handler(request(method), response);
  assert.equal(response.statusCode, 503);
  assert.equal(response.body.code, "signed-visit-review-policy-not-approved");
  assert.equal(response.headers["Cache-Control"], "no-store, max-age=0");
}

afterEach(() => {
  if (priorFlag === undefined) delete process.env.NEXA_SIGNED_VISIT_REPORT_ADMIN_REVIEW_ENABLED;
  else process.env.NEXA_SIGNED_VISIT_REPORT_ADMIN_REVIEW_ENABLED = priorFlag;
});

test("home-visit signed-report admin reads and decisions are blocked until policy approval", async () => {
  delete process.env.NEXA_SIGNED_VISIT_REPORT_ADMIN_REVIEW_ENABLED;
  const setup = makeDependencies();
  const functions = createNexaHomeVisitFunctions(setup.dependencies);
  await assertClosed(functions.nexaAdminHomeVisitMissions, "GET");
  await assertClosed(functions.nexaAdminHomeVisitMissions, "POST");
  assert.equal(setup.authCalls(), 0);
});

test("nursing signed-report admin reads and decisions are blocked unless explicitly enabled", async () => {
  process.env.NEXA_SIGNED_VISIT_REPORT_ADMIN_REVIEW_ENABLED = "false";
  const setup = makeDependencies();
  const functions = createNexaNursingVisitFunctions(setup.dependencies);
  await assertClosed(functions.nexaNursingAdminVisitReview, "GET");
  await assertClosed(functions.nexaNursingAdminVisitReview, "POST");
  assert.equal(setup.authCalls(), 0);
});
