// netlify/functions/lrr-workbook.mts
//
// ACT-800 — Landlord Register Readiness Workbook capture & delivery funnel.
// Governed by PK-WEB-STD-001 (Brevo Forms & Email Integration Standard).
//
// Routes (hub.propertykickstart.co.uk):
//   POST /api/lrr/submit  — validate, upsert Brevo contact (list #33), send
//                           optional tracked delivery email (template #52),
//                           return the Make-a-copy URL to the browser.
//   POST /api/lrr/event   — cookie-less, anonymous funnel counters
//                           (landing visit, delivery-page view, copy click).
//   GET  /api/lrr/stats   — aggregated funnel report (x-stats-token header).
//
// Data rules:
//   - Personal data (name, email, consent) lives ONLY in Brevo.
//   - Netlify Blobs store lrr-workbook-metrics stores anonymous counters only:
//     date, UTM values, optional profile answers and delivery outcome.
//     No name, email or IP.
//   - Store lrr-workbook-ratelimit stores a SHA-256 of the client IP and recent
//     request times. It does not store the IP address, name or email.
//   - Marketing consent is written only when the visitor ticks the box and
//     is never downgraded by a later submission without the box ticked.
//   - Valid requests still get the copy link during a temporary Brevo outage.
//     Failed captures are counted separately and never queued for email.
//   - Submit requests from a missing or untrusted Origin, or over the per-IP
//     limit, are rejected before any Brevo call.
//
// Environment variables (Netlify → Site configuration → Environment variables):
//   BREVO_API_KEY_LRR     Brevo v3 API key "PK Hub LRR Workbook funnel"
//   LRR_STATS_TOKEN       Shared secret for /api/lrr/stats. Sent in the
//                         x-stats-token header, never in the URL.
//   LRR_TEMPLATE_ID       Optional override for the delivery template (default 52)
//   LRR_LIST_ID           Optional override for the Brevo list (default 33)
//   LRR_ALLOWED_ORIGINS   Optional comma-separated extra submit origins.
//                         Non-production deploys read LRR_QA_LRR_ALLOWED_ORIGINS
//                         (the existing LRR_QA_ prefix). The production site and
//                         this site's Netlify preview hosts are allowed without it.
//   SITE_NAME, URL        Existing Netlify read-only variables. Used to recognise
//                         this site's preview hosts and primary URL. Not prefixed.

import { getStore, getDeployStore } from "@netlify/blobs";

const BREVO_BASE = "https://api.brevo.com/v3";
const DEFAULT_LIST_ID = 33; // PK | Landlord Register Readiness
const DEFAULT_TEMPLATE_ID = 52; // PK | LRR Workbook – Delivery email (ACT-800)
const COPY_URL =
  "https://docs.google.com/spreadsheets/d/1KizjSRrEA5oH75xGiJuGzA5VUIEU6oWzcn_Qirb1Sto/copy";
// Confirmation page and delivery email next step (approved by Hanna 12/12/2026 18:45).
export const NEXT_STEP_TEXT = "Open Start Here, add one property and mark anything you still need to find.";
// Approved completed example. TBC: no completed example is marked approved yet,
// so pages show a clearly marked placeholder and the email omits the link.
export const EXAMPLE_URL = "";
export const EXAMPLE_PLACEHOLDER = "[Completed example link TBC: awaiting approval]";
const BRAND = "Property Kickstart";
const LEAD_SOURCE = "Landlord Register Readiness Workbook";
const CONSENT_VERSION = "PK-LRR-MKT-v1";
// Exact wording shown next to the optional checkbox (PK-LRR-MKT-v1):
// "Yes, I'd also like Property Kickstart to email me useful property updates,
//  resources and relevant opportunities. I can unsubscribe at any time."
const RESEND_WINDOW_MS = 10 * 60 * 1000; // repeat submissions inside 10 minutes do not re-send
const STORE_NAME = "lrr-workbook-metrics";
const RATE_STORE_NAME = "lrr-workbook-ratelimit";
const PRODUCTION_ORIGIN = "https://hub.propertykickstart.co.uk";
const DEFAULT_SITE_NAME = "wonderful-brigadeiros-3c2b29";
// One network can request the workbook a handful of times, including typos.
// The next request in the window is rejected before Brevo is called.
export const SUBMIT_RATE_LIMIT = 10;
export const SUBMIT_RATE_WINDOW_MS = 10 * 60 * 1000;

type RateStore = {
  get: (key: string) => Promise<string | null>;
  set: (key: string, value: string) => Promise<void>;
};

const LEAD_TYPES: Record<string, string> = {
  yes: "Landlord",
  planning: "Prospective Landlord",
  no: "Not a landlord",
};
const PORTFOLIO_SIZES = new Set(["0", "1", "2-5", "6-10", "11+"]);
const EVENT_TYPES = new Set(["visit", "ready_view", "copy_click"]);

type Deps = {
  fetch: typeof fetch;
  env: (key: string) => string | undefined;
  store: () => any;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  log: (...args: any[]) => void;
  allowRecipient?: (email: string) => boolean;
  // Netlify's context.ip. Never take this from a request header.
  clientIp?: string;
  // Netlify site.name and site.url. Preview hosts are derived from siteName.
  siteName?: string;
  siteUrl?: string;
  rateStore?: () => RateStore;
};

// ---------- helpers ----------

function json(status: number, body: unknown, extraHeaders: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...extraHeaders },
  });
}

export function londonDate(d: Date): string {
  // YYYY-MM-DD in Europe/London (Brevo date attributes and daily buckets)
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

export function isValidEmail(email: string): boolean {
  return email.length <= 254 && /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[a-z]{2,}$/i.test(email);
}

function clean(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  // strip control characters and angle brackets, collapse whitespace
  return value.replace(/[\u0000-\u001f\u007f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, max);
}

export function cleanTag(value: unknown): string {
  // UTM / content identifiers: letters, digits, _ - . only
  return clean(value, 100).toLowerCase().replace(/[^a-z0-9_.\-]/g, "_").replace(/_+/g, "_").slice(0, 60);
}

function keyPart(value: string): string {
  return value ? value : "none";
}

async function readBody(req: Request): Promise<{ data: Record<string, any>; isForm: boolean }> {
  const type = req.headers.get("content-type") || "";
  const raw = await req.text();
  if (raw.length > 8000) throw new Error("payload_too_large");
  if (type.includes("application/json")) {
    return { data: raw ? JSON.parse(raw) : {}, isForm: false };
  }
  const params = new URLSearchParams(raw);
  const data: Record<string, any> = {};
  params.forEach((v, k) => (data[k] = v));
  return { data, isForm: true };
}

async function brevo(
  deps: Deps,
  apiKey: string,
  path: string,
  init: { method: string; body?: unknown },
  retries = 1
): Promise<{ status: number; body: any }> {
  let attempt = 0;
  while (true) {
    let status = 0;
    let body: any = null;
    try {
      const res = await deps.fetch(`${BREVO_BASE}${path}`, {
        method: init.method,
        signal: AbortSignal.timeout(3500),
        headers: {
          "api-key": apiKey,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      });
      status = res.status;
      const text = await res.text();
      body = text ? safeJson(text) : null;
    } catch (err: any) {
      if (err?.name === "TimeoutError") return { status: 408, body: null };
      status = 0;
      body = { message: String(err?.message || err) };
    }
    const retryable = status === 0 || status === 429 || status >= 500;
    if (!retryable || attempt >= retries) return { status, body };
    attempt += 1;
    await deps.sleep(400 * attempt);
  }
}

function safeJson(text: string) {
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text.slice(0, 300) };
  }
}

async function recordMetric(deps: Deps, key: string) {
  try {
    await deps.store().set(key, "1");
  } catch (err: any) {
    deps.log("metric_write_failed", err?.message || err);
  }
}

function isBot(req: Request) {
  const ua = (req.headers.get("user-agent") || "").toLowerCase();
  return !ua || /bot|crawl|spider|slurp|preview|facebookexternalhit|linkedinbot|headless|lighthouse/.test(ua);
}

function canonicalOrigin(value: string): string | null {
  try {
    const url = new URL(value.trim());
    if (url.username || url.password) return null;
    if (url.pathname !== "/" || url.search || url.hash) return null;
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return url.origin;
  } catch {
    return null;
  }
}

function isLocalOrigin(origin: string): boolean {
  try {
    const host = new URL(origin).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
  } catch {
    return false;
  }
}

// Deploy previews and branch deploys use <slug>--<site>.netlify.app.
// The bare <site>.netlify.app host is the Netlify subdomain.
function netlifyHostAllowed(hostname: string, siteName: string): boolean {
  const site = siteName.trim().toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(site)) return false;
  const host = hostname.toLowerCase();
  if (host === `${site}.netlify.app`) return true;
  const suffix = `--${site}.netlify.app`;
  if (!host.endsWith(suffix)) return false;
  const slug = host.slice(0, -suffix.length);
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(slug)) return false;
  return `${slug}--${site}`.length <= 63;
}

export function isAllowedSubmitOrigin(originHeader: string | null, deps: Deps): boolean {
  if (!originHeader || originHeader.trim().toLowerCase() === "null") return false;
  const origin = canonicalOrigin(originHeader);
  if (!origin) return false;
  const allowed = new Set<string>();
  const production = canonicalOrigin(PRODUCTION_ORIGIN);
  if (production) allowed.add(production);
  if (deps.siteUrl) {
    const site = canonicalOrigin(deps.siteUrl);
    if (site && (site.startsWith("https://") || isLocalOrigin(site))) allowed.add(site);
  }
  for (const part of (deps.env("LRR_ALLOWED_ORIGINS") || "").split(",")) {
    const extra = canonicalOrigin(part);
    if (extra && (extra.startsWith("https://") || isLocalOrigin(extra))) allowed.add(extra);
  }
  if (allowed.has(origin)) return true;
  if (!origin.startsWith("https://")) return false;
  try {
    return netlifyHostAllowed(new URL(origin).hostname, deps.siteName || DEFAULT_SITE_NAME);
  } catch {
    return false;
  }
}

async function submitRateKey(ip: string): Promise<string> {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`lrr-submit-v1\u0000${ip}`)
  );
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// Read-modify-write on one blob. Two overlapping requests can both pass.
async function consumeSubmitRateLimit(deps: Deps): Promise<{ ok: true } | { ok: false; status: 429 | 503; retryAfter: number }> {
  const retryAfter = Math.ceil(SUBMIT_RATE_WINDOW_MS / 1000);
  let store: RateStore;
  try {
    if (!deps.rateStore) return { ok: false, status: 503, retryAfter };
    store = deps.rateStore();
  } catch {
    deps.log("rate_limit_store_failed");
    return { ok: false, status: 503, retryAfter };
  }
  const now = deps.now().getTime();
  const ip = (deps.clientIp || "").trim() || "unknown";
  const key = await submitRateKey(ip);
  let raw: string | null;
  try {
    raw = await store.get(key);
  } catch {
    deps.log("rate_limit_store_failed");
    return { ok: false, status: 503, retryAfter };
  }
  let stamps: number[] = [];
  if (raw) {
    if (raw.length > 2000) {
      deps.log("rate_limit_store_failed");
      return { ok: false, status: 503, retryAfter };
    }
    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        deps.log("rate_limit_store_failed");
        return { ok: false, status: 503, retryAfter };
      }
      stamps = parsed.filter((n) => typeof n === "number" && Number.isFinite(n) && now - n < SUBMIT_RATE_WINDOW_MS);
    } catch {
      deps.log("rate_limit_store_failed");
      return { ok: false, status: 503, retryAfter };
    }
  }
  if (stamps.length >= SUBMIT_RATE_LIMIT) {
    const oldest = Math.min(...stamps);
    const wait = Math.max(1, Math.ceil((SUBMIT_RATE_WINDOW_MS - (now - oldest)) / 1000));
    return { ok: false, status: 429, retryAfter: wait };
  }
  stamps.push(now);
  try {
    await store.set(key, JSON.stringify(stamps));
  } catch {
    deps.log("rate_limit_store_failed");
    return { ok: false, status: 503, retryAfter };
  }
  return { ok: true };
}

// ---------- /api/lrr/submit ----------

// Share concurrent sends in one worker. Brevo's idempotency header covers
// separate workers that saw the same previous delivery. Never include an
// email address in the header or persist an identifier in the metrics store.
const pending = new Map<string, ReturnType<typeof brevo>>();
async function deliveryKey(apiKey: string, template: number, email: string, previous: number) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(apiKey), {name:"HMAC", hash:"SHA-256"}, false, ["sign"]);
  const bytes = await crypto.subtle.sign("HMAC", key, enc.encode(JSON.stringify(["lrr", template, email, previous])));
  // Encode the pseudorandom digest in the UUID format Brevo requires.
  const id = new Uint8Array(bytes, 0, 16);
  id[6] = (id[6] & 15) | 64;
  id[8] = (id[8] & 63) | 128;
  const hex = Array.from(id, n => n.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0,8), hex.slice(8,12), hex.slice(12,16), hex.slice(16,20), hex.slice(20)].join("-");
}

export async function handleSubmit(req: Request, deps: Deps): Promise<Response> {
  if (req.method !== "POST") return json(405, { ok: false, error: "method_not_allowed" }, { Allow: "POST" });

  let data: Record<string, any> = {};
  let isForm = !(req.headers.get("content-type") || "").includes("application/json");

  const respond = (status: number, body: Record<string, any>, extraHeaders: Record<string, string> = {}) => {
    if (isForm) {
      // No-JavaScript fallback: send the visitor to a page rather than raw JSON.
      if (!body.ok || typeof body.copyUrl !== "string") {
        const message = body.error === "validation"
          ? "Please enter your first name and a valid email address."
          : body.error === "forbidden_origin"
          ? "This form can only be submitted from the Property Kickstart site."
          : body.error === "rate_limited"
          ? "Too many workbook requests from this network. Please wait a few minutes and try again."
          : "We couldn’t process your request just now. Please try again in a moment.";
        return new Response(`<!doctype html><html lang="en-GB"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Check your workbook request | Property Kickstart</title><main><h1>Check your workbook request</h1><p>${message}</p><p><a href="/landlord-register-workbook/#get-workbook">Back to the workbook form</a></p></main></html>`, {
          status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow", ...extraHeaders },
        });
      }
      const deliveryNote = body.emailStatus === "not_requested"
        ? "No workbook email was requested. Make your copy using the link above."
        : body.emailStatus === "unconfirmed"
        ? "We couldn’t confirm email delivery. Check your inbox or make your copy now."
        : body.emailStatus === "failed"
        ? "We couldn’t email the link. You can still make your copy now."
        : body.emailStatus === "recently_sent"
          ? "We sent the email recently. You can also make your copy now."
          : "We’ve also sent you the link by email.";
      return new Response(`<!doctype html><html lang="en-GB"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Your workbook is ready | Property Kickstart</title><main><h1>Your Landlord Register Readiness Workbook is ready</h1><p><a href="${COPY_URL}">Make a copy of the workbook</a></p><p>${NEXT_STEP_TEXT}</p><p>${EXAMPLE_URL ? `<a href="${EXAMPLE_URL}">See a completed example</a>` : EXAMPLE_PLACEHOLDER}</p><p>${deliveryNote}</p><p>Sign in to Google to create your own copy.</p></main></html>`, {
        status: 200, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow", ...extraHeaders },
      });
    }
    return json(status, body, extraHeaders);
  };

  // Origin, then per-IP limit. Neither path calls Brevo.
  if (!isAllowedSubmitOrigin(req.headers.get("origin"), deps)) {
    deps.log("origin_rejected");
    return respond(403, {
      ok: false,
      error: "forbidden_origin",
      message: "This form can only be submitted from the Property Kickstart site.",
    });
  }
  const rate = await consumeSubmitRateLimit(deps);
  if (!rate.ok) {
    if (rate.status === 429) deps.log("rate_limited");
    return respond(rate.status, {
      ok: false,
      error: rate.status === 429 ? "rate_limited" : "rate_limit_unavailable",
      message: rate.status === 429
        ? "Too many workbook requests from this network. Please wait a few minutes and try again."
        : "We couldn't process your request right now. Please try again shortly.",
    }, rate.status === 429 ? { "Retry-After": String(rate.retryAfter) } : {});
  }

  try {
    ({ data, isForm } = await readBody(req));
  } catch {
    return json(400, { ok: false, error: "invalid_request", message: "We couldn't read that submission. Please try again." });
  }

  // Honeypot: real visitors never see or fill this field.
  if (clean(data.company_website, 200)) {
    deps.log("honeypot_triggered");
    return respond(422, { ok: false, error: "validation", message: "Please check your details and try again." });
  }

  const firstName = clean(data.firstName, 60);
  const email = clean(data.email, 254).toLowerCase();
  const landlordKey = clean(data.landlordStatus, 20).toLowerCase();
  const portfolio = clean(data.portfolioSize, 10);
  const workbookTracking = data.workbookTracking === true || data.workbookTracking === "yes";
  const optIn = data.marketingOptIn === true || ["yes", "true", "on", "1"].includes(String(data.marketingOptIn || "").toLowerCase());

  const errors: Record<string, string> = {};
  if (!firstName) errors.firstName = "Please enter your first name.";
  if (!email) errors.email = "Please enter your email address.";
  else if (!isValidEmail(email)) errors.email = "Please enter a valid email address.";
  if (landlordKey && !LEAD_TYPES[landlordKey]) errors.landlordStatus = "Please choose one of the options.";
  if (portfolio && !PORTFOLIO_SIZES.has(portfolio)) errors.portfolioSize = "Please choose one of the options.";
  if (Object.keys(errors).length) {
    return respond(422, { ok: false, error: "validation", errors, message: "Please check the highlighted fields." });
  }

  if (deps.allowRecipient && !deps.allowRecipient(email)) {
    return respond(503, { ok: false, error: "preview_restricted", message: "This is a test preview. Workbook requests are restricted." });
  }
  const apiKey = deps.env("BREVO_API_KEY_LRR");
  if (!apiKey) {
    deps.log("config_missing_brevo_key");
    return respond(500, { ok: false, error: "server_misconfigured", message: "We couldn't process your request right now. Please try again shortly." });
  }
  const listId = Number(deps.env("LRR_LIST_ID") || DEFAULT_LIST_ID);
  const templateId = Number(deps.env("LRR_TEMPLATE_ID") || DEFAULT_TEMPLATE_ID);

  const now = deps.now();
  const today = londonDate(now);
  const utm = {
    source: cleanTag(data.utm_source),
    medium: cleanTag(data.utm_medium),
    campaign: cleanTag(data.utm_campaign),
    content: cleanTag(data.utm_content),
  };
  const contentId = clean(data.content_id, 40);
  function attributionUrl(value: unknown, includePath: boolean) {
    try {
      const url = new URL(clean(value, 500));
      if (!["http:", "https:"].includes(url.protocol)) return "";
      return includePath ? `${url.origin}${url.pathname}`.slice(0, 500) : url.origin.slice(0, 500);
    } catch { return ""; }
  }
  const landingUrl = attributionUrl(data.landing_url, true);
  const referrer = attributionUrl(data.referrer, false);

  // Preserve validation, preview restrictions and configuration errors.
  async function captureFailure(status: number) {
    await recordMetric(deps, `submit_failed/${today}/${keyPart(utm.content)}/${now.getTime()}-${rand()}`);
    if (status === 0 || status === 408 || status === 429 || status >= 500) {
      return respond(200, { ok: true, copyUrl: COPY_URL, emailStatus: workbookTracking ? "failed" : "not_requested" });
    }
    return respond(502, { ok: false, error: "capture_failed", message: "Sorry, we couldn't process your request just now. Please try again in a moment." });
  }

  // 1. Look up existing contact (duplicate / resend control).
  const existing = await brevo(deps, apiKey, `/contacts/${encodeURIComponent(email)}`, { method: "GET" });
  let isNewContact = existing.status === 404;
  let lastDeliveredAt = 0;
  if (existing.status === 200 && existing.body?.attributes?.LRR_DELIVERED_AT) {
    const t = Date.parse(existing.body.attributes.LRR_DELIVERED_AT);
    if (!Number.isNaN(t)) lastDeliveredAt = t;
  }
  if (existing.status !== 200 && existing.status !== 404) {
    deps.log("contact_lookup_failed", existing.status);
    return captureFailure(existing.status);
  }

  // 2. Upsert contact.
  const attributes: Record<string, any> = {
    FIRSTNAME: firstName,
    BRAND,
    LEAD_SOURCE,
    LRR_REQUESTED_DATE: today,
    UTM_SOURCE: utm.source || "(none)",
    UTM_MEDIUM: utm.medium || "(none)",
    UTM_CAMPAIGN: utm.campaign || "(none)",
    UTM_CONTENT: utm.content || "(none)",
  };
  if (LEAD_TYPES[landlordKey]) attributes.LEAD_TYPE = LEAD_TYPES[landlordKey];
  if (portfolio) attributes.PORTFOLIO_SIZE = portfolio;
  if (contentId) attributes.CONTENT_ID = contentId;
  if (landingUrl) attributes.LANDING_URL = landingUrl;
  if (referrer) attributes.REFERRER = referrer;
  if (optIn) {
    attributes.EMAIL_CONSENT = true;
    attributes.OPT_IN = true;
    attributes.MARKETING_CONSENT_DATE = today;
    attributes.MARKETING_CONSENT_VERSION = CONSENT_VERSION;
  }

  const upsert = await brevo(deps, apiKey, "/contacts", {
    method: "POST",
    body: { email, attributes, listIds: [listId], updateEnabled: true },
  });
  if (upsert.status !== 201 && upsert.status !== 204) {
    deps.log("contact_upsert_failed", upsert.status);
    return captureFailure(upsert.status);
  }
  if (upsert.status === 201) isNewContact = true;

  // 3. Delivery email (transactional), throttled for rapid repeat submissions.
  let emailStatus: "sent" | "recently_sent" | "failed" | "unconfirmed" | "not_requested";
  // This request alone authorises a tracked workbook email.
  if (!workbookTracking) {
    emailStatus = "not_requested";
  } else if (lastDeliveredAt && now.getTime() - lastDeliveredAt < RESEND_WINDOW_MS) {
    emailStatus = "recently_sent";
  } else {
    const idempotencyKey = await deliveryKey(apiKey, templateId, email, lastDeliveredAt);
    const inflight = pending.get(idempotencyKey);
    const request = inflight ?? brevo(deps, apiKey, "/smtp/email", {
      method: "POST",
      body: {
        templateId,
        // Marketing opt-in never authorises email open or link tracking.
        to: [{ email, name: firstName, contactPixelTrackingConsent: workbookTracking }],
        // The template shows the same button, next step and example link as the page.
        params: { FIRSTNAME: firstName, COPY_URL, NEXT_STEP: NEXT_STEP_TEXT, EXAMPLE_URL },
        headers: { idempotencyKey },
        tags: deps.allowRecipient ? ["ACT-800-QA-LRR"] : ["ACT-800-LRR-Workbook", "lrr-delivery"],
      },
    }, 0); // Do not retry an ambiguous send response: delivery may already have happened.
    if (!inflight) pending.set(idempotencyKey, request);
    const send = await request.finally(() => {
      if (!inflight) pending.delete(idempotencyKey);
    });
    // A duplicate or an ambiguous send is not proof of delivery. Do not
    // overwrite a successful status recorded by a concurrent request.
    const duplicate = send.status >= 400 && send.status < 500 && (
      send.body?.code === "duplicate_request" ||
      (send.body?.code === "duplicate_parameter" && /idempoten/i.test(String(send.body?.message)))
    );
    if (duplicate || send.status === 0 || send.status === 408 || send.status >= 500) {
      emailStatus = "unconfirmed";
      deps.log(duplicate ? "delivery_duplicate" : "delivery_unconfirmed", send.status);
    } else if (send.status === 201 || send.status === 202 || send.status === 200) {
      emailStatus = "sent";
    } else {
      emailStatus = "failed";
      const reason = String(send.body?.message || "").toLowerCase();
      const field = ["idempoten", "sender", "template", "recipient", "permission", "validat", "account", "tag", "ip address"].find(k => reason.includes(k));
      deps.log("delivery_send_failed", send.status, field || "other");
    }
    if (!inflight && emailStatus !== "unconfirmed") {
      const statusUpdate = await brevo(deps, apiKey, `/contacts/${encodeURIComponent(email)}`, {
        method: "PUT",
        body: {
          attributes:
            emailStatus === "sent"
              ? { LRR_DELIVERED_AT: now.toISOString(), LRR_DELIVERY_STATUS: "sent" }
              : { LRR_DELIVERY_STATUS: "failed" },
        },
      });
      if (statusUpdate.status !== 204) deps.log("delivery_status_update_failed", statusUpdate.status);
    }
  }

  // 4. Anonymous funnel counter.
  const leadKey = LEAD_TYPES[landlordKey] ? landlordKey : "none";
  const portfolioKey = portfolio ? portfolio.replace("+", "plus") : "none";
  await recordMetric(
    deps,
    [
      "submit",
      today,
      [keyPart(utm.source), keyPart(utm.medium), keyPart(utm.campaign), keyPart(utm.content)].join("~"),
      [leadKey, portfolioKey, optIn ? "optin" : "nooptin", isNewContact ? "new" : "existing", emailStatus].join("~"),
      `${now.getTime()}-${rand()}`,
    ].join("/")
  );

  return respond(200, { ok: true, copyUrl: COPY_URL, emailStatus });
}

function rand() {
  return Math.random().toString(36).slice(2, 8);
}

// ---------- /api/lrr/event ----------

export async function handleEvent(req: Request, deps: Deps): Promise<Response> {
  if (req.method !== "POST") return json(405, { ok: false }, { Allow: "POST" });
  if (isBot(req)) return new Response(null, { status: 204 });
  let data: Record<string, any>;
  try {
    ({ data } = await readBody(req));
  } catch {
    return new Response(null, { status: 204 });
  }
  const type = clean(data.type, 20);
  if (!EVENT_TYPES.has(type)) return json(400, { ok: false });
  const now = deps.now();
  const dims = [cleanTag(data.utm_source), cleanTag(data.utm_medium), cleanTag(data.utm_campaign), cleanTag(data.utm_content)]
    .map(keyPart)
    .join("~");
  await recordMetric(deps, `${type}/${londonDate(now)}/${dims}/${now.getTime()}-${rand()}`);
  return new Response(null, { status: 204 });
}

// ---------- /api/lrr/stats ----------

function timingSafeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let out = 0;
  for (let i = 0; i < a.length; i++) out |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return out === 0;
}

export async function handleStats(req: Request, deps: Deps): Promise<Response> {
  const url = new URL(req.url);
  const expected = deps.env("LRR_STATS_TOKEN") || "";
  // Header only. A token in the query string is written to access logs and browser history.
  const given = req.headers.get("x-stats-token") || "";
  if (!expected || !timingSafeEqual(given, expected)) return json(401, { ok: false, error: "unauthorised" });

  const from = url.searchParams.get("from") || "0000-00-00";
  const to = url.searchParams.get("to") || "9999-99-99";
  const includeQa = url.searchParams.get("include_qa") === "1";

  const store = deps.store();
  const { blobs } = await store.list();
  type Row = { type: string; date: string; source: string; medium: string; campaign: string; content: string; extra: string[] };
  const rows: Row[] = [];
  for (const b of blobs as { key: string }[]) {
    const parts = b.key.split("/");
    if (parts.length < 4) continue;
    const [type, date, dims] = parts;
    if (date < from || date > to) continue;
    const [source, medium, campaign, content] = (dims || "").split("~");
    if (!includeQa && (source === "qa" || medium === "qa")) continue;
    const extra = type === "submit" ? (parts[3] || "").split("~") : [];
    rows.push({ type, date, source, medium, campaign, content, extra });
  }

  const count = (pred: (r: Row) => boolean) => rows.filter(pred).length;
  const tally = (list: Row[], pick: (r: Row) => string) =>
    list.reduce<Record<string, number>>((acc, r) => {
      const k = pick(r) || "none";
      acc[k] = (acc[k] || 0) + 1;
      return acc;
    }, {});
  const pct = (n: number, d: number) => (d ? Math.round((n / d) * 1000) / 10 : null);

  const visits = rows.filter((r) => r.type === "visit");
  const submits = rows.filter((r) => r.type === "submit");
  const placements = new Set([...visits, ...submits].map((r) => `${r.source}|${r.medium}|${r.campaign}|${r.content}`));
  const byPlacement = [...placements].map((p) => {
    const [source, medium, campaign, content] = p.split("|");
    const match = (r: Row) => r.source === source && r.medium === medium && r.campaign === campaign && r.content === content;
    const v = visits.filter(match).length;
    const s = submits.filter(match).length;
    return { utm_source: source, utm_medium: medium, utm_campaign: campaign, utm_content: content, visits: v, submissions: s, conversion_pct: pct(s, v) };
  }).sort((a, b) => b.submissions - a.submissions || b.visits - a.visits);

  const report = {
    ok: true,
    range: { from, to },
    qa_excluded: !includeQa,
    totals: {
      landing_visits: visits.length,
      submissions: submits.length,
      conversion_pct: pct(submits.length, visits.length),
      failed_captures: count((r) => r.type === "submit_failed"),
      delivery_page_views: count((r) => r.type === "ready_view"),
      copy_button_clicks: count((r) => r.type === "copy_click"),
      new_contacts: submits.filter((r) => r.extra[3] === "new").length,
      existing_contacts: submits.filter((r) => r.extra[3] === "existing").length,
      marketing_opt_ins: submits.filter((r) => r.extra[2] === "optin").length,
      marketing_opt_in_pct: pct(submits.filter((r) => r.extra[2] === "optin").length, submits.length),
    },
    delivery_email: tally(submits, (r) => r.extra[4]),
    lead_type: tally(submits, (r) => r.extra[0]),
    portfolio_size: tally(submits, (r) => (r.extra[1] || "").replace("plus", "+")),
    by_placement: byPlacement,
    by_day: Object.entries(tally(rows.filter((r) => r.type === "visit" || r.type === "submit"), (r) => `${r.date}|${r.type}`))
      .map(([k, n]) => ({ date: k.split("|")[0], type: k.split("|")[1], count: n }))
      .sort((a, b) => (a.date < b.date ? -1 : 1)),
    notes: deps.allowRecipient ? "QA only. Separate deploy store and ACT-800-QA-LRR tag." : "Email open and click reporting is requested only for recipients who opted in for that message. Contact-level data lives in Brevo list #33.",
  };
  return json(200, report);
}

// Preview-only checks exercise the deployed pages. No test credentials in HTML or URLs.
function previewChecks() {
  return new Response(`<!doctype html><html lang="en-GB"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Workbook preview checks</title>
<style>body{font:16px system-ui;color:#10243c;margin:24px}iframe{width:390px;height:844px;border:1px solid #bbb}section{display:flex;flex-wrap:wrap;gap:24px}button,input{padding:8px}pre{white-space:pre-wrap}</style>
<h1>Workbook preview checks</h1>
<form id="report"><label>Preview statistics token <input autocomplete="off" type="password" required></label>
<button>Check preview totals</button></form><pre role="status"></pre>
<section><div><h2>Phone width</h2><iframe title="Phone width" src="/landlord-register-rollout-planner/"></iframe></div>
<div><h2>Scripts disabled</h2><iframe title="Scripts disabled" sandbox="allow-forms allow-same-origin" src="/landlord-register-rollout-planner/"></iframe></div></section>
<script>document.querySelector('form').onsubmit=async function(e){
 e.preventDefault();
 const field=this.querySelector('input'),headers={'x-stats-token':field.value};
 field.value='';
 const result=await fetch('/api/lrr/stats',{headers,cache:'no-store',redirect:'error'});
 const data=await result.json();
 document.querySelector('pre').textContent=JSON.stringify(data.totals||data.error,null,2);
}</script></html>`,{headers:{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store","X-Robots-Tag":"noindex, nofollow","Referrer-Policy":"no-referrer","Content-Security-Policy":"default-src 'none'; frame-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'"}});
}

// ---------- entry point ----------

// This worker's own window. Blob reads can lag, so a repeat submit on the same
// worker is limited immediately. The blob is what other workers see.
const localRateWindows = new Map<string, number[]>();

function mergeRateWindow(remoteRaw: string | null, local: number[] | undefined): string | null {
  if (!local || local.length === 0) return remoteRaw;
  if (remoteRaw && remoteRaw.length > 2000) return remoteRaw;
  let remote: number[] = [];
  if (remoteRaw) {
    try {
      const parsed = JSON.parse(remoteRaw);
      if (!Array.isArray(parsed)) return remoteRaw;
      remote = parsed.filter((n) => typeof n === "number" && Number.isFinite(n));
    } catch {
      return remoteRaw;
    }
  }
  const now = Date.now();
  const merged = Array.from(new Set([...remote, ...local])).filter((n) => now - n < SUBMIT_RATE_WINDOW_MS);
  merged.sort((a, b) => a - b);
  return JSON.stringify(merged);
}

function blobRateStore(isProduction: boolean): RateStore {
  // Same helpers as the metrics store. The key is a hash, not the raw IP.
  const store = isProduction ? getStore(RATE_STORE_NAME) : getDeployStore(RATE_STORE_NAME);
  return {
    get: async (key) => mergeRateWindow((await store.get(key, { type: "text" })) ?? null, localRateWindows.get(key)),
    set: async (key, value) => {
      await store.set(key, value);
      try {
        const parsed = JSON.parse(value);
        if (Array.isArray(parsed)) {
          localRateWindows.set(key, parsed.filter((n) => typeof n === "number" && Number.isFinite(n)));
        }
      } catch {
        // The blob write already succeeded. A bad local copy must not hide that.
      }
    },
  };
}

export default async (req: Request, context: any) => {
  const isProduction = context?.deploy?.context === "production";
  const deps: Deps = {
    fetch: (...args) => fetch(...args),
    env: (key) => Netlify.env.get(isProduction ? key : `LRR_QA_${key}`),
    clientIp: typeof context?.ip === "string" ? context.ip : "",
    // Read-only Netlify values. Do not route these through the LRR_QA_ prefix.
    siteName: context?.site?.name || Netlify.env.get("SITE_NAME") || undefined,
    siteUrl: context?.site?.url || Netlify.env.get("URL") || undefined,
    rateStore: () => blobRateStore(isProduction),
    allowRecipient: isProduction ? undefined : (email) => {
      const configured = Netlify.env.get("LRR_QA_RECIPIENT")?.trim().toLowerCase();
      return Boolean(configured && Netlify.env.get("LRR_QA_BREVO_API_KEY_LRR") &&
        Netlify.env.get("LRR_QA_LRR_LIST_ID") && Netlify.env.get("LRR_QA_LRR_TEMPLATE_ID") &&
        configured === email);
    },
    store: () => (isProduction ? getStore(STORE_NAME) : getDeployStore(STORE_NAME)),
    now: () => new Date(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log: (...args) => console.log("[lrr-workbook]", ...args),
  };
  const path = new URL(req.url).pathname.replace(/\/+$/, "");
  try {
    if (path === "/api/lrr/preview-checks" && context?.deploy?.context === "deploy-preview") return previewChecks();
    if (path.endsWith("/submit")) return await handleSubmit(req, deps);
    if (path.endsWith("/event")) return await handleEvent(req, deps);
    if (path.endsWith("/stats")) return await handleStats(req, deps);
    return json(404, { ok: false, error: "not_found" });
  } catch (err: any) {
    deps.log("unhandled_error");
    return json(500, { ok: false, error: "server_error", message: "Sorry, something went wrong. Please try again shortly." });
  }
};

export const config = {
  path: ["/api/lrr/submit", "/api/lrr/event", "/api/lrr/stats", "/api/lrr/preview-checks"],
  // Edge burst cap, per client IP and domain, for every route on this function.
  // Netlify answers over the limit with 429 and does not run the handler.
  // Submit has a separate 10-minute limit in the handler, before any Brevo call.
  rateLimit: {
    windowLimit: 15,
    windowSize: 60,
    aggregateBy: ["ip", "domain"],
  },
};
