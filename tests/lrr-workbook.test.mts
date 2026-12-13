import assert from "node:assert/strict";
import { test } from "node:test";
import {
  SUBMIT_RATE_LIMIT,
  SUBMIT_RATE_WINDOW_MS,
  EXAMPLE_URL,
  NEXT_STEP_TEXT,
  config,
  handleStats,
  handleSubmit,
} from "../netlify/functions/lrr-workbook.mts";

const COPY_URL =
  "https://docs.google.com/spreadsheets/d/1KizjSRrEA5oH75xGiJuGzA5VUIEU6oWzcn_Qirb1Sto/copy";
const PRODUCTION = "https://hub.propertykickstart.co.uk";
const PREVIEW = "https://deploy-preview-2--wonderful-brigadeiros-3c2b29.netlify.app";

type Call = { url: string; method: string; body: any };

function memoryRateStore() {
  const data = new Map<string, string>();
  return {
    data,
    get: async (key: string) => data.get(key) ?? null,
    set: async (key: string, value: string) => {
      data.set(key, value);
    },
  };
}

function brevoOk(calls: Call[]) {
  return async (url: unknown, init: { method?: string; body?: string } = {}) => {
    const method = init.method || "GET";
    calls.push({ url: String(url), method, body: init.body ? JSON.parse(init.body) : undefined });
    if (String(url).includes("/smtp/email")) return new Response("{}", { status: 201 });
    if (method === "GET") return new Response("{}", { status: 404 });
    if (method === "PUT") return new Response("", { status: 204 });
    return new Response("{}", { status: 201 });
  };
}

function harness(overrides: Record<string, any> = {}) {
  const calls: Call[] = [];
  const rates = overrides.rateStore ? null : memoryRateStore();
  const envValues = overrides.envValues || {};
  const deps = {
    fetch: overrides.fetch || brevoOk(calls),
    env: (key: string) => (key in envValues ? envValues[key] : key === "BREVO_API_KEY_LRR" ? "test-brevo-key" : undefined),
    store: () => ({ set: async () => {}, list: async () => ({ blobs: [] }) }),
    now: overrides.now || (() => new Date("2026-12-12T12:00:00Z")),
    sleep: async () => {},
    log: () => {},
    clientIp: "203.0.113.10",
    rateStore: () => rates,
    ...overrides,
  };
  if (overrides.rateStore) deps.rateStore = overrides.rateStore;
  if (rates && !overrides.rateStore) deps.rateStore = () => rates;
  return { calls, deps, rates };
}

function submitRequest(body: Record<string, unknown> = {}, origin: string | null = PRODUCTION, form = false) {
  const payload = {
    firstName: "Ada",
    email: "ada@example.com",
    workbookTracking: true,
    marketingOptIn: false,
    ...body,
  };
  const headers = new Headers();
  if (form) headers.set("content-type", "application/x-www-form-urlencoded");
  else headers.set("content-type", "application/json");
  if (origin !== null) headers.set("origin", origin);
  const raw = form
    ? new URLSearchParams(Object.fromEntries(Object.entries(payload).map(([k, v]) => [k, String(v)]))).toString()
    : JSON.stringify(payload);
  return new Request(`${PRODUCTION}/api/lrr/submit`, { method: "POST", headers, body: raw });
}

test("happy path still sends the tracked workbook email and returns the copy link", async () => {
  const { calls, deps } = harness();
  const res = await handleSubmit(submitRequest(), deps);
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.copyUrl, COPY_URL);
  assert.equal(body.emailStatus, "sent");
  assert.equal(res.headers.get("content-type"), "application/json");
  const upsert = calls.find((call) => call.method === "POST" && call.url.endsWith("/contacts"));
  const send = calls.find((call) => call.url.includes("/smtp/email"));
  assert.ok(upsert);
  assert.equal(upsert.body.email, "ada@example.com");
  assert.equal(upsert.body.attributes.EMAIL_CONSENT, undefined);
  assert.equal(upsert.body.updateEnabled, true);
  assert.ok(send);
  assert.equal(send.body.to[0].contactPixelTrackingConsent, true);
  assert.equal(send.body.to[0].email, "ada@example.com");
  assert.equal(calls.filter((call) => call.url.includes("/smtp/email")).length, 1);
});

test("marketing consent alone still does not send the workbook email", async () => {
  const { calls, deps } = harness();
  const res = await handleSubmit(submitRequest({ marketingOptIn: true, workbookTracking: false }), deps);
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.copyUrl, COPY_URL);
  assert.equal(body.emailStatus, "not_requested");
  const upsert = calls.find((call) => call.method === "POST" && call.url.endsWith("/contacts"));
  assert.equal(upsert.body.attributes.EMAIL_CONSENT, true);
  assert.equal(calls.some((call) => call.url.includes("/smtp/email")), false);
});

test("a native form from the production origin still returns the copy link", async () => {
  const { calls, deps } = harness();
  const res = await handleSubmit(submitRequest({ workbookTracking: "yes" }, PRODUCTION, true), deps);
  const html = await res.text();
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") || "", /text\/html/);
  assert.match(html, /Make a copy of the workbook/);
  assert.ok(calls.some((call) => call.url.includes("/smtp/email")));
});

test("deploy-preview origins are allowed and another Netlify site is not", async () => {
  const allowed = harness();
  const ok = await handleSubmit(submitRequest({ email: "preview@example.com" }, PREVIEW), allowed.deps);
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).copyUrl, COPY_URL);

  const branch = harness();
  const branchOrigin = "https://act-796-planner--wonderful-brigadeiros-3c2b29.netlify.app";
  const branchRes = await handleSubmit(submitRequest({ email: "branch@example.com" }, branchOrigin), branch.deps);
  assert.equal(branchRes.status, 200);

  const other = harness();
  const blocked = await handleSubmit(
    submitRequest({}, "https://deploy-preview-2--not-our-site.netlify.app"),
    other.deps
  );
  assert.equal(blocked.status, 403);
  assert.equal(other.calls.length, 0);
});

test("a missing or untrusted Origin is rejected before Brevo", async () => {
  for (const origin of [null, "https://evil.example", "http://hub.propertykickstart.co.uk", "null"]) {
    let touched = false;
    const { calls, deps } = harness({
      rateStore: () => ({
        get: async () => {
          touched = true;
          return null;
        },
        set: async () => {
          touched = true;
        },
      }),
    });
    const res = await handleSubmit(submitRequest({ email: "stranger@example.com" }, origin), deps);
    const body = await res.json();
    assert.equal(res.status, 403, `origin ${origin}`);
    assert.equal(body.error, "forbidden_origin");
    assert.equal(body.ok, false);
    assert.equal(calls.length, 0);
    assert.equal(touched, false);
  }

  const form = harness();
  const formRes = await handleSubmit(submitRequest({}, null, true), form.deps);
  assert.equal(formRes.status, 403);
  assert.match(await formRes.text(), /Property Kickstart site/);
  assert.equal(form.calls.length, 0);
});

test("an extra origin is allowed only when LRR_ALLOWED_ORIGINS lists it", async () => {
  const blocked = harness();
  const denied = await handleSubmit(submitRequest({}, "https://preview.example"), blocked.deps);
  assert.equal(denied.status, 403);
  assert.equal(blocked.calls.length, 0);

  const allowed = harness({ envValues: { LRR_ALLOWED_ORIGINS: "https://preview.example" } });
  const ok = await handleSubmit(submitRequest({ email: "extra@example.com" }, "https://preview.example"), allowed.deps);
  assert.equal(ok.status, 200);

  const insecure = harness({ envValues: { LRR_ALLOWED_ORIGINS: "http://evil.example" } });
  const stillDenied = await handleSubmit(submitRequest({}, "http://evil.example"), insecure.deps);
  assert.equal(stillDenied.status, 403);
  assert.equal(insecure.calls.length, 0);
});

test("localhost is allowed only when it is this deploy's site URL", async () => {
  const production = harness({ siteUrl: PRODUCTION });
  const denied = await handleSubmit(submitRequest({}, "http://localhost:8888"), production.deps);
  assert.equal(denied.status, 403);
  assert.equal(production.calls.length, 0);

  const dev = harness({ siteUrl: "http://localhost:8888" });
  const ok = await handleSubmit(submitRequest({ email: "local@example.com" }, "http://localhost:8888"), dev.deps);
  assert.equal(ok.status, 200);
});

test("the per-IP limit rejects the next address before Brevo and leaves another IP alone", async () => {
  const rates = memoryRateStore();
  let now = Date.parse("2026-12-12T12:00:00Z");
  const { calls, deps } = harness({
    clientIp: "203.0.113.20",
    now: () => new Date(now),
    rateStore: () => rates,
  });
  for (let i = 0; i < SUBMIT_RATE_LIMIT; i++) {
    const res = await handleSubmit(
      submitRequest({ email: `person${i}@example.com`, workbookTracking: false }),
      deps
    );
    assert.equal(res.status, 200, `request ${i}`);
    assert.equal((await res.json()).emailStatus, "not_requested");
  }
  const before = calls.length;
  assert.ok(before > 0);
  const blocked = await handleSubmit(
    submitRequest({ email: "stranger@example.com", workbookTracking: true }),
    deps
  );
  const blockedBody = await blocked.json();
  assert.equal(blocked.status, 429);
  assert.equal(blockedBody.error, "rate_limited");
  assert.equal(blockedBody.ok, false);
  assert.equal(blocked.headers.get("retry-after"), String(SUBMIT_RATE_WINDOW_MS / 1000));
  assert.equal(calls.length, before);
  assert.equal(calls.some((call) => String(call.url).includes("stranger@example.com")), false);
  for (const key of rates.data.keys()) {
    assert.equal(key.includes("203.0.113.20"), false);
    assert.match(key, /^[0-9a-f]{64}$/);
  }

  const other = harness({
    clientIp: "203.0.113.21",
    now: () => new Date(now),
    rateStore: () => rates,
    fetch: deps.fetch,
  });
  const otherRes = await handleSubmit(submitRequest({ email: "other@example.com", workbookTracking: false }), other.deps);
  assert.equal(otherRes.status, 200);

  now += SUBMIT_RATE_WINDOW_MS + 1000;
  const again = await handleSubmit(submitRequest({ email: "later@example.com", workbookTracking: false }), deps);
  assert.equal(again.status, 200);
});

test("a rate-limit store failure does not call Brevo", async () => {
  const { calls, deps } = harness({
    rateStore: () => ({
      get: async () => {
        throw new Error("blobs unavailable");
      },
      set: async () => {},
    }),
  });
  const res = await handleSubmit(submitRequest(), deps);
  const body = await res.json();
  assert.equal(res.status, 503);
  assert.equal(body.error, "rate_limit_unavailable");
  assert.equal(calls.length, 0);
});

test("preview recipient allow-list and Brevo outage behaviour are unchanged", async () => {
  const restricted = harness({ allowRecipient: () => false });
  const denied = await handleSubmit(submitRequest(), restricted.deps);
  assert.equal(denied.status, 503);
  assert.equal((await denied.json()).error, "preview_restricted");
  assert.equal(restricted.calls.length, 0);

  const outageCalls: Call[] = [];
  const outage = harness({
    fetch: async (url: unknown, init: { method?: string; body?: string } = {}) => {
      outageCalls.push({ url: String(url), method: init.method || "GET", body: undefined });
      return new Response("", { status: 503 });
    },
  });
  const res = await handleSubmit(submitRequest(), outage.deps);
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.copyUrl, COPY_URL);
  assert.equal(body.emailStatus, "failed");
  assert.ok(outageCalls.length >= 1);
  assert.ok(outageCalls.every((call) => call.method === "GET"));
  assert.equal(outageCalls.some((call) => call.url.includes("/smtp/email")), false);
});

test("an uncertain duplicate send still leaves the copy link and does not mark delivery failed", async () => {
  const calls: Call[] = [];
  const { deps } = harness({
    fetch: async (url: unknown, init: { method?: string; body?: string } = {}) => {
      const method = init.method || "GET";
      calls.push({ url: String(url), method, body: init.body ? JSON.parse(init.body) : undefined });
      if (String(url).includes("/smtp/email")) {
        return new Response(JSON.stringify({ code: "duplicate_request" }), { status: 400 });
      }
      if (method === "GET") return new Response("{}", { status: 404 });
      if (method === "PUT") return new Response("", { status: 204 });
      return new Response("{}", { status: 201 });
    },
  });
  const res = await handleSubmit(submitRequest(), deps);
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.copyUrl, COPY_URL);
  assert.equal(body.emailStatus, "unconfirmed");
  assert.equal(calls.some((call) => call.method === "PUT"), false);
});

test("the function rate limit is per IP and covers submit", () => {
  assert.deepEqual(config.rateLimit.aggregateBy, ["ip", "domain"]);
  assert.equal(config.rateLimit.windowLimit, 15);
  assert.equal(config.rateLimit.windowSize, 60);
  assert.ok(config.path.includes("/api/lrr/submit"));
});

test("stats token is accepted from the header only", async () => {
  let listed = 0;
  const deps = {
    fetch: async () => new Response(""),
    env: (key: string) => (key === "LRR_STATS_TOKEN" ? "stats-token-test" : undefined),
    store: () => ({
      list: async () => {
        listed += 1;
        return { blobs: [] };
      },
    }),
    now: () => new Date(),
    sleep: async () => {},
    log: () => {},
  };
  const fromQuery = await handleStats(
    new Request(`${PRODUCTION}/api/lrr/stats?token=stats-token-test`),
    deps
  );
  assert.equal(fromQuery.status, 401);
  assert.equal(listed, 0);

  const fromHeader = await handleStats(
    new Request(`${PRODUCTION}/api/lrr/stats?token=wrong`, { headers: { "x-stats-token": "stats-token-test" } }),
    deps
  );
  assert.equal(fromHeader.status, 200);
  assert.equal((await fromHeader.json()).ok, true);
  assert.equal(listed, 1);
});

test("the tracked delivery email carries the copy link, next step and example link", async () => {
  const { calls, deps } = harness();
  const res = await handleSubmit(submitRequest(), deps);
  assert.equal((await res.json()).emailStatus, "sent");
  const send = calls.find((call) => call.url.includes("/smtp/email"));
  assert.ok(send);
  assert.equal(send.body.params.COPY_URL, COPY_URL);
  assert.equal(send.body.params.NEXT_STEP, "Open Start Here, add one property and mark anything you still need to find.");
  assert.equal(send.body.params.NEXT_STEP, NEXT_STEP_TEXT);
  assert.equal(send.body.params.EXAMPLE_URL, EXAMPLE_URL);
  assert.equal(send.body.params.FIRSTNAME, "Ada");
});

test("without the tracked-email request no email is sent but the page still has the button and next step", async () => {
  for (const body of [{ workbookTracking: false }, { workbookTracking: false, marketingOptIn: "yes" }]) {
    const { calls, deps } = harness();
    const res = await handleSubmit(submitRequest(body, PRODUCTION, true), deps);
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.match(html, /Make a copy of the workbook/);
    assert.ok(html.includes(COPY_URL));
    assert.ok(html.includes(NEXT_STEP_TEXT));
    if (EXAMPLE_URL) assert.ok(html.includes(EXAMPLE_URL));
    else {
      assert.equal(html.includes("See a completed example"), false);
      assert.equal(html.includes("TBC"), false);
    }
    assert.match(html, /No workbook email was requested/);
    assert.equal(calls.some((call) => call.url.includes("/smtp/email")), false);
  }
});

test("the site never sets the once-only follow-up flag, so repeat requests cannot reset it", async () => {
  const { calls, deps } = harness();
  await handleSubmit(submitRequest({ marketingOptIn: true }), deps);
  await handleSubmit(submitRequest({ marketingOptIn: true }), deps);
  const upserts = calls.filter((call) => call.method === "POST" && call.url.endsWith("/contacts"));
  assert.equal(upserts.length, 2);
  for (const upsert of upserts) {
    assert.equal("LRR_FOLLOWUP_SENT" in upsert.body.attributes, false);
    assert.deepEqual(upsert.body.listIds, [33]);
  }
});

test("while no completed example is approved, no page shows a placeholder", async () => {
  const { readFileSync } = await import("node:fs");
  const ready = readFileSync(new URL("../landlord-register-workbook/ready/index.html", import.meta.url), "utf8");
  assert.equal(EXAMPLE_URL, "");
  assert.equal(ready.includes("TBC"), false);
  assert.equal(ready.includes("Completed example link"), false);
  const { deps } = harness();
  const html = await (await handleSubmit(submitRequest({}, PRODUCTION, true), deps)).text();
  assert.equal(html.includes("TBC"), false);
  assert.match(html, /Make a copy of the workbook/);
  assert.ok(html.includes(NEXT_STEP_TEXT));
});
