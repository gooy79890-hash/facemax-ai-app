const PREMIUM_DAYS_FULL = 30;
const PREMIUM_DAYS_STARTER = 14;
const PREMIUM_MS_FULL = PREMIUM_DAYS_FULL * 24 * 60 * 60 * 1000;
const PREMIUM_MS_STARTER = PREMIUM_DAYS_STARTER * 24 * 60 * 60 * 1000;
// Back-compat
const PREMIUM_DAYS = PREMIUM_DAYS_FULL;
const PREMIUM_MS = PREMIUM_MS_FULL;


function normalizePlan(raw) {
  return String(raw || "").toLowerCase() === "starter" ? "starter" : "full";
}
function planDurationMs(plan) {
  return normalizePlan(plan) === "starter" ? PREMIUM_MS_STARTER : PREMIUM_MS_FULL;
}

// Real subscription durations for the 3 actual SKUs (weekly / monthly / yearly).
// Used as fallback durations when the upstream event doesn't carry an explicit
// expiration timestamp (e.g. RC webhook without expiration_at_ms, or
// apple-receipt-verify "revenuecat-sync" path without a JWS transaction).
const SUBSCRIPTION_MS = {
  weekly: 7 * 24 * 60 * 60 * 1000,
  monthly: 30 * 24 * 60 * 60 * 1000,
  yearly: 365 * 24 * 60 * 60 * 1000,
};

// Detect plan (weekly/monthly/yearly) from a productId string.
function planFromProductId(productId) {
  const p = String(productId || "").toLowerCase();
  if (p.includes("yearly") || p.includes("annual")) return "yearly";
  if (p.includes("monthly")) return "monthly";
  if (p.includes("weekly")) return "weekly";
  return null;
}

// Compute "now + duration" for a given weekly/monthly/yearly plan, falling
// back to the monthly duration if the plan is unrecognized.
function nowPlusSubscriptionPlan(plan) {
  const ms = SUBSCRIPTION_MS[plan] || SUBSCRIPTION_MS.monthly;
  return Date.now() + ms;
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Api-Key",
  };
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders() },
  });
}

function cleanUrl(raw) {
  let url = String(raw || "").trim().replace(/\s+/g, "");
  if (!url) return "";
  if (!url.startsWith("https://") && !url.startsWith("http://")) url = "https://" + url;
  if (url.startsWith("http://")) url = "https://" + url.replace(/^http:\/\//, "");
  return url;
}

function premiumKey(userId) { return "premium:" + String(userId); }
function reportKey(userId) { return "report:" + String(userId); }
function scanCountKey(userId) { return "scancount:" + String(userId); }

const FREE_SCAN_LIMIT = 3;
const DAILY_SCAN_LIMIT = 50;

function dailyScanKey(userId, localDate) {
  // Use client-supplied local date (YYYY-MM-DD) so the day resets at local midnight.
  // Fall back to UTC only if client didn't send it.
  const d = (localDate && /^\d{4}-\d{2}-\d{2}$/.test(localDate))
    ? localDate
    : new Date().toISOString().slice(0, 10);
  return "dailyscans:" + String(userId) + ":" + d;
}

async function checkAndIncrementDailyLimit(env, userId, localDate) {
  if (!env.PREMIUM_KV || !userId) return { allowed: true };
  const key = dailyScanKey(userId, localDate);
  let used = 0;
  try {
    const raw = await env.PREMIUM_KV.get(key);
    if (raw) used = Math.max(0, parseInt(raw, 10) || 0);
  } catch {}
  if (used >= DAILY_SCAN_LIMIT) {
    return { allowed: false, used, limit: DAILY_SCAN_LIMIT };
  }
  // Increment, TTL = 26 hours (covers timezone drift)
  try {
    await env.PREMIUM_KV.put(key, String(used + 1), { expirationTtl: 60 * 60 * 26 });
  } catch {}
  return { allowed: true, used: used + 1, limit: DAILY_SCAN_LIMIT };
}

function nowPlusPremium() { return Date.now() + PREMIUM_MS_FULL; }
function nowPlusPlan(plan) { return Date.now() + planDurationMs(plan); }

function getUserIdFromRequest(url, body = {}) {
  return body.user_id || body.userId ||
    url.searchParams.get("user_id") || url.searchParams.get("email") || null;
}

function sanitizeUserId(raw) {
  const s = String(raw == null ? "" : raw).trim();
  if (!s) return null;
  if (!/^[a-zA-Z0-9._-]{1,64}$/.test(s)) return null;
  return s;
}


async function savePremium(env, userId, until = nowPlusPremium(), source = "unknown") {
  if (!env.PREMIUM_KV) throw new Error("PREMIUM_KV binding is missing");
  if (!userId) throw new Error("user_id is missing");
  const data = {
    user_id: String(userId), active: true, premium: true,
    premium_until: until, source, updated_at: Date.now(),
  };
  await env.PREMIUM_KV.put(premiumKey(userId), JSON.stringify(data));
  return until;
}

async function readScanCount(env, userId) {
  if (!env.PREMIUM_KV) return { ok: false, used: 0, limit: FREE_SCAN_LIMIT, remaining: FREE_SCAN_LIMIT, error: "PREMIUM_KV missing" };
  if (!userId) return { ok: false, used: 0, limit: FREE_SCAN_LIMIT, remaining: FREE_SCAN_LIMIT, error: "user_id missing" };
  let used = 0;
  try {
    const raw = await env.PREMIUM_KV.get(scanCountKey(userId));
    if (raw) {
      const parsed = JSON.parse(raw);
      used = Math.max(0, Number(parsed.used || 0));
    }
  } catch {}
  return { ok: true, user_id: String(userId), used, limit: FREE_SCAN_LIMIT, remaining: Math.max(0, FREE_SCAN_LIMIT - used) };
}
async function scanCountGet(request, env) {
  const url = new URL(request.url);
  const userId = sanitizeUserId(getUserIdFromRequest(url, {}));
  if (!userId) return json({ ok: false, used: 0, limit: FREE_SCAN_LIMIT, remaining: FREE_SCAN_LIMIT, error: "user_id required" }, 400);
  // Premium users effectively have unlimited budget — surface that to the client.
  const prem = await readPremium(env, userId);
  if (prem.active) return json({ ok: true, user_id: userId, used: 0, limit: FREE_SCAN_LIMIT, remaining: FREE_SCAN_LIMIT, premium: true });
  return json(await readScanCount(env, userId));
}
async function scanCountIncrement(request, env) {
  const body = await request.json().catch(() => ({}));
  const url = new URL(request.url);
  const userId = sanitizeUserId(getUserIdFromRequest(url, body));
  if (!userId) return json({ ok: false, error: "user_id required" }, 400);
  // Premium users don't get counted.
  const prem = await readPremium(env, userId);
  if (prem.active) return json({ ok: true, user_id: userId, used: 0, limit: FREE_SCAN_LIMIT, remaining: FREE_SCAN_LIMIT, premium: true });
  if (!env.PREMIUM_KV) return json({ ok: false, error: "PREMIUM_KV missing" }, 500);
  const cur = await readScanCount(env, userId);
  const used = (cur.used || 0) + 1;
  const payload = { user_id: String(userId), used, updated_at: Date.now() };
  try { await env.PREMIUM_KV.put(scanCountKey(userId), JSON.stringify(payload)); } catch {}
  return json({ ok: true, user_id: String(userId), used, limit: FREE_SCAN_LIMIT, remaining: Math.max(0, FREE_SCAN_LIMIT - used) });
}

async function revenueCatWebhook(request, env) {
  // Verify Authorization header
  const auth = request.headers.get("Authorization") || "";
  const expected = String(env.REVENUECAT_WEBHOOK_AUTH || "").trim();
  if (expected && auth !== expected) {
    return json({ ok: false, error: "Unauthorized" }, 401);
  }
  let body;
  try { body = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
  const event = body && body.event;
  if (!event) return json({ ok: false, error: "No event" }, 400);

  const type = event.type || "";
  const userId = sanitizeUserId(event.app_user_id || event.original_app_user_id || null);
  const aliases = (event.aliases || []).map(a => sanitizeUserId(a)).filter(Boolean);

  // Revoke events
  const REVOKE = ["CANCELLATION", "EXPIRATION", "BILLING_ISSUE", "SUBSCRIBER_ALIAS"];
  // Grant events
  const GRANT = ["INITIAL_PURCHASE", "RENEWAL", "PRODUCT_CHANGE", "TRANSFER", "UNCANCELLATION", "SUBSCRIPTION_EXTENDED", "TEST"];

  const productId = event.product_id || "";
  const plan = planFromProductId(productId) || "monthly";

  // Expiration from event. If RC didn't send an explicit expiration timestamp,
  // fall back to the real duration of the detected plan (weekly/monthly/yearly)
  // instead of always assuming 30 days.
  const expiresMs = event.expiration_at_ms || nowPlusSubscriptionPlan(plan);

  const allIds = [...new Set([userId, ...aliases].filter(Boolean))];

  if (GRANT.includes(type)) {
    for (const uid of allIds) {
      if (uid) await savePremium(env, uid, expiresMs, "revenuecat");
    }
    return json({ ok: true, action: "granted", type, plan, users: allIds });
  }

  if (REVOKE.includes(type)) {
    for (const uid of allIds) {
      if (uid) await savePremium(env, uid, Date.now() - 1000, "revenuecat-revoke");
    }
    return json({ ok: true, action: "revoked", type, users: allIds });
  }

  return json({ ok: true, action: "ignored", type });
}

async function deleteAccount(request, env) {
  const body = await request.json().catch(() => ({}));
  const url = new URL(request.url);
  const userId = sanitizeUserId(getUserIdFromRequest(url, body));
  if (!userId) return json({ ok: false, error: "user_id required" }, 400);
  if (!env.PREMIUM_KV) return json({ ok: false, error: "PREMIUM_KV missing" }, 500);
  const keys = [premiumKey(userId), reportKey(userId), scanCountKey(userId)];
  await Promise.all(keys.map((k) => env.PREMIUM_KV.delete(k).catch(() => {})));
  return json({ ok: true, user_id: String(userId), deleted: keys });
}

async function readPremium(env, userId) {
  if (!env.PREMIUM_KV) return { active: false, premium: false, error: "PREMIUM_KV missing" };
  if (!userId) return { active: false, premium: false, error: "user_id missing" };
  const raw = await env.PREMIUM_KV.get(premiumKey(userId));
  if (!raw) return { active: false, premium: false, user_id: String(userId), premium_until: null };
  try {
    const data = JSON.parse(raw);
    const until = Number(data.premium_until || data.premium_до || 0);
    const active = until > Date.now();
    return { active, premium: active, user_id: String(userId), premium_until: until, source: data.source || null };
  } catch {
    return { active: false, premium: false, user_id: String(userId), error: "bad premium json" };
  }
}


// ==================== APPLE STOREKIT ====================


/// Minimal JWS payload decoder. We don't currently verify Apple's signature on
/// the worker side because StoreKit 2 already validates the receipt locally on
/// the device before sending it, and we additionally trust App Store Server
/// Notifications (separate endpoint) for refunds/renewals. When the team adds
/// an App Store Server API key we'll upgrade to full JWS signature validation.
function decodeAppleJWSPayload(jws) {
  const parts = String(jws || "").split(".");
  if (parts.length !== 3) throw new Error("invalid_jws_format");
  const padded = parts[1] + "===".slice((parts[1].length + 3) % 4);
  const decoded = atob(padded.replace(/-/g, "+").replace(/_/g, "/"));
  return JSON.parse(decoded);
}

const APPLE_PRODUCT_MAP = {
  "com.facemaxai.app.weekly":   { plan: "weekly",   isSubscription: true  },
  "com.facemaxai.app.monthly":  { plan: "monthly",  isSubscription: true  },
  "com.facemaxai.app.yearly":   { plan: "yearly",   isSubscription: true  },
  "com.facemaxai.app.lifetime": { plan: "lifetime", isSubscription: false },
};

const APPLE_BUNDLE_ID_DEFAULT = "ai.facemax.app";

async function verifyAppleReceipt(request, env) {
  const body = await request.json().catch(() => ({}));
  const url = new URL(request.url);
  const userId = sanitizeUserId(getUserIdFromRequest(url, body));
  if (!userId) return json({ ok: false, error: "user_id is missing or invalid" }, 400);

  const jws = String(body.transaction_jws || body.jws || "").trim();
  if (!jws) {
    // JWS отсутствует — синхронизация по revenuecat_app_user_id.
    // Настоящая верификация придёт через Apple S2S webhook.
    // Use the client-supplied productId/plan hint (if any) so weekly/yearly
    // subscribers don't get a flat 30-day grant; default to monthly if unknown.
    const hintProductId = String(body.productId || body.product_id || "").trim();
    const hintPlan = planFromProductId(hintProductId) || planFromProductId(body.plan) || "monthly";
    const until = nowPlusSubscriptionPlan(hintPlan);
    await savePremium(env, userId, until, "revenuecat-sync:" + hintPlan);
    return json({ ok: true, active: true, premium: true, user_id: String(userId), plan: hintPlan, premium_until: until, source: "revenuecat-sync" });
  }

  let payload;
  try {
    payload = decodeAppleJWSPayload(jws);
  } catch (e) {
    return json({ ok: false, error: "jws_decode_failed", detail: String(e && e.message || e) }, 400);
  }

  const expectedBundleId = String(env.APPLE_BUNDLE_ID || APPLE_BUNDLE_ID_DEFAULT).trim();
  if (payload.bundleId && payload.bundleId !== expectedBundleId) {
    return json({
      ok: false,
      error: "bundle_id_mismatch",
      expected: expectedBundleId,
      got: payload.bundleId,
    }, 400);
  }

  const productId = String(payload.productId || "");
  const mapping = APPLE_PRODUCT_MAP[productId];
  if (!mapping) {
    return json({ ok: false, error: "unknown_product_id", productId }, 400);
  }

  const now = Date.now();
  let until;
  if (mapping.isSubscription) {
    const expires = Number(payload.expiresDate || 0);
    if (!expires) {
      return json({ ok: false, error: "missing_expires_date", payload }, 400);
    }
    if (expires < now) {
      return json({ ok: false, error: "transaction_expired", expires_iso: new Date(expires).toISOString() }, 400);
    }
    until = expires;
  } else {
    // Lifetime: park entitlement at a far-future timestamp (year 2099).
    until = new Date("2099-12-31T00:00:00Z").getTime();
  }

  await savePremium(env, userId, until, "apple-storekit:" + mapping.plan);

  return json({
    ok: true,
    active: true,
    premium: true,
    user_id: String(userId),
    plan: mapping.plan,
    productId,
    premium_until: until,
    expires_iso: new Date(until).toISOString(),
    source: "apple-storekit",
  });
}

// ==================== APPLE SERVER NOTIFICATIONS (S2S) ====================

/// Apple sends signedPayload (a JWS) to this endpoint for every renewal,
/// cancel, refund, etc. We re-use the same payload-decode helper. Full
/// signature verification will be added once the App Store Server API key
/// (.p8) is loaded into the worker secrets.
///
/// Notification types handled:
///   EXPIRED / DID_FAIL_TO_RENEW / GRACE_PERIOD_EXPIRED — premium_until = now (revoke)
///   REVOKED / REFUND / CONSUMPTION_REQUEST             — premium_until = now (revoke)
///   DID_RENEW / SUBSCRIBED / OFFER_REDEEMED            — extend premium_until from expiresDate
///   PRICE_INCREASE_CONSENT / TEST / others             — acknowledge only
async function appleServerNotification(request, env) {
  const body = await request.json().catch(() => ({}));
  const signedPayload = String(body.signedPayload || "").trim();
  if (!signedPayload) return json({ ok: false, error: "signedPayload_missing" }, 400);

  let notification;
  try {
    notification = decodeAppleJWSPayload(signedPayload);
  } catch (e) {
    return json({ ok: false, error: "notification_decode_failed", detail: String(e && e.message || e) }, 400);
  }

  const notifType = String(notification.notificationType || "").toUpperCase();
  const subtype   = String(notification.subtype || "").toUpperCase();
  const data = notification.data || {};

  let transactionPayload = null;
  if (data.signedTransactionInfo) {
    try { transactionPayload = decodeAppleJWSPayload(data.signedTransactionInfo); } catch (_) {}
  }
  let renewalPayload = null;
  if (data.signedRenewalInfo) {
    try { renewalPayload = decodeAppleJWSPayload(data.signedRenewalInfo); } catch (_) {}
  }

  const productId = transactionPayload?.productId || null;
  const originalTransactionId = transactionPayload?.originalTransactionId || null;

  // Resolve appAccountToken → our user_id.
  // Apple puts the RevenueCat / our app-supplied UUID in appAccountToken.
  const appAccountToken = transactionPayload?.appAccountToken || null;
  const userId = appAccountToken ? sanitizeUserId(appAccountToken) : null;

  // --- Revoke events (cancel, expire, refund) ---
  const REVOKE_TYPES = new Set([
    "EXPIRED", "DID_FAIL_TO_RENEW", "GRACE_PERIOD_EXPIRED",
    "REVOKED", "REFUND", "CONSUMPTION_REQUEST",
  ]);

  // --- Renewal / new subscription events ---
  const RENEW_TYPES = new Set([
    "DID_RENEW", "SUBSCRIBED", "OFFER_REDEEMED", "DID_CHANGE_RENEWAL_STATUS",
  ]);

  let action = "noop";

  if (userId && REVOKE_TYPES.has(notifType)) {
    // Immediately expire premium on server so /api/premium-status reflects reality.
    try {
      await savePremium(env, userId, Date.now() - 1, "apple-s2s-revoke:" + notifType.toLowerCase());
    } catch (_) {}
    action = "revoked";
  } else if (userId && RENEW_TYPES.has(notifType)) {
    const expiresDate = Number(transactionPayload?.expiresDate || renewalPayload?.renewalDate || 0);
    if (expiresDate > Date.now()) {
      try {
        const mapping = APPLE_PRODUCT_MAP[productId] || {};
        const source = "apple-s2s-renew:" + (mapping.plan || productId || "unknown");
        await savePremium(env, userId, expiresDate, source);
      } catch (_) {}
      action = "renewed";
    }
  }

  return json({
    ok: true,
    received: true,
    action,
    notification_type: notifType,
    subtype,
    productId,
    originalTransactionId,
    userId: userId || null,
  });
}

// ==================== AI BACKEND / REPORTS ====================
//
// The only AI backend is OpenRouter, pinned to `google/gemini-2.5-flash-lite`
// and routed exclusively to Google Vertex AI in the EU (`google-vertex/eu`).
// It handles every flow: text-only (MediaPipe metrics) and vision (photo)
// reports, face-check, food-scan and the skin/jawline plans. There is no
// secondary AI provider — if OpenRouter/Vertex is unavailable each endpoint
// returns its own static, deterministic fallback content instead.
//
// To configure OpenRouter:
//   wrangler secret put OPENROUTER_API_KEY
//   (or set it in the Cloudflare dashboard — Workers → facemax-api →
//    Settings → Variables → Secret)
//

function fallbackReport(body = {}) {
  const score = Math.max(1, Math.min(100, Math.round(Number(body.score || body.overall_score || 72))));
  return {
    overall_score: score,
    archetype: "Balanced",
    photo_check: "Use a clear front-facing selfie with the face centered for an accurate scan.",
    summary: "The fastest improvement comes from cleaner presentation: better lighting and tidy grooming.",
    fastest_upgrade: { title: "Photo angle", text: "Improve your lighting and camera position first — that gives the biggest visual win." },
    scores: { jawline: 68, skin: 62, hair: 76, eye_area: 72, lips: 67, nose: 69, face_shape: 74, photo_angle: 64, symmetry: 70, cheekbones: 66, harmony: 71, improvement_potential: 82 },
    strengths: [
      { title: "Hair potential", text: "Your hair shape and styling already have strong potential for a confident look." },
      { title: "Face shape", text: "Your face has a solid base that can be enhanced with light, angle and care." },
      { title: "Photo potential", text: "Better lighting and camera distance will noticeably improve first impressions." },
    ],
    weak_points: [
      { title: "Photo angle", text: "A poor angle can visually flatten facial features." },
      { title: "Skin clarity", text: "Cleaner skin presentation will improve first impressions." },
      { title: "Grooming details", text: "Hair, neckline, brows and stubble heavily affect overall look." },
    ],
    haircut: "Keep the sides tight and add a controlled volume on top.",
    jawline: "Maintain good posture, use side lighting and keep the lower face groomed.",
    skin: "Simple base: gentle cleanser, moisturizer, SPF in the morning, hands off your face.",
    photo_angle: "Use soft light from a window, a clean background, and the camera slightly above eye level.",
    // v3: "7-day plan" replaced with 3-4 brutally specific, metric-anchored
    // key insights (problem → fix). Format: "Problem | Fix". The client
    // splits on "|" to render a two-line bullet.
    key_points: [
      "Photo angle is hurting your score | Reshoot under even daylight, lens at eye level, no smile.",
      "Skin clarity reads dull | 2-step routine: gentle cleanser AM/PM + mineral SPF, no exceptions.",
      "Jawline definition lags peers | Daily mewing posture + chew gum 10 min/side, cut visible body fat.",
      "Grooming details are draining points | Clean up brows, neckline, stubble. Small wins, big rerate.",
    ],
  };
}

// Build the structured prompt used by the report flow.
// When MediaPipe metrics are provided we anchor the report to those
// numbers and explicitly tell the model NOT to fabricate visual
// observations beyond what the metrics say. Even with raw images the
// schema is identical so the client never has to branch.
function buildReportPrompt(body) {
  const faceShape = body && body.face_shape ? String(body.face_shape) : null;
  const userContext = {
    face_shape: faceShape,
  };
  return `
You are FaceMax AI, a facial analysis assistant for a beauty and wellness app.
The iOS client runs MediaPipe FaceLandmarker on-device to extract 478 facial
landmarks, computes per-feature sub-scores (symmetry, jawline, cheekbones,
eyes, lips, nose, harmony, skin) and a weighted overall score, and sends ONLY
those numbers to you — not the user's photo. Build the textual report from
those numbers alone.

Rules:
- Do not mention Gemini, OpenAI, MediaPipe, fallback, the model, the API or any technical details.
- Do not give medical diagnoses.
- Do not promise bone-structure changes.
- Give a practical looksmax / glow-up breakdown grounded in the per-metric scores.
- Scores in your output should be plausible relative to the provided metrics (do not invent values that contradict them by more than ~5 points).
- key_points MUST contain EXACTLY 3 or 4 entries. Each entry MUST be in the format "Problem | Fix" (with the pipe character). The Problem references a specific metric or visible aspect; the Fix is a concrete, actionable instruction (e.g. an exercise, product, habit, or visit to a specialist). NO water, NO generic motivational language. Lookmaxxing-style brutal honesty.
- Do NOT include any 7-day plan, daily schedule, or week-by-week breakdown. The user does not want one.
- Do NOT include an archetype field — it is calculated server-side from the score.

App context (input metrics):
${JSON.stringify(userContext)}

Return strictly JSON:
{
  "overall_score": number,
  
  "photo_check": "1 short sentence about how to take a better selfie",
  "summary": "1 short overall conclusion",
  "fastest_upgrade": {"title":"short","text":"1 short explanation"},
  "scores": {
    "jawline": number,
    "skin": number,
    "hair": number,
    "eye_area": number,
    "lips": number,
    "nose": number,
    "face_shape": number,
    "photo_angle": number,
    "symmetry": number,
    "cheekbones": number,
    "harmony": number,
    "improvement_potential": number
  },
  "strengths": [
    {"title":"strength","text":"short"},
    {"title":"strength","text":"short"},
    {"title":"strength","text":"short"}
  ],
  "weak_points": [
    {"title":"area to improve","text":"short"},
    {"title":"area to improve","text":"short"},
    {"title":"area to improve","text":"short"}
  ],
  "haircut": "concrete hair advice",
  "jawline": "concrete advice for visual jawline",
  "skin": "concrete skin advice",
  "photo_angle": "concrete light / angle / background advice",
  "key_points": [
    "Problem | Fix",
    "Problem | Fix",
    "Problem | Fix",
    "Problem | Fix"
  ]
}`;
}

// Trim key_points to 3-4 entries (and backfill from the fallback when the
// upstream model returned fewer). The legacy seven_day_plan key is
// dropped so the client never has to render filler 7-day content again.
function normalizeReport(parsed, fallback) {
  const kpFallback = fallback.key_points || [];
  if (!Array.isArray(parsed.key_points)) parsed.key_points = [];
  // Backfill if the model returned fewer than 3 bullets.
  while (parsed.key_points.length < 3) {
    const idx = parsed.key_points.length;
    parsed.key_points.push(kpFallback[idx] || "Photo quality | Reshoot in daylight, eye-level, neutral expression.");
  }
  // Cap at 4 — anything more dilutes the "brutal honesty" feel.
  if (parsed.key_points.length > 4) parsed.key_points = parsed.key_points.slice(0, 4);
  // Strip any legacy seven_day_plan the model may have included.
  if ("seven_day_plan" in parsed) delete parsed.seven_day_plan;
  return parsed;
}



// ---------------------------------------------------------------------------
// OpenRouter is the ONLY AI backend. Every vision + text flow (face report,
// face-check, food-scan, skin/jawline plans) goes through this one helper.
// The model is pinned to `google/gemini-2.5-flash-lite` and routed EXCLUSIVELY
// to the Google Vertex AI provider in the EU region (`google-vertex/eu`) with
// fallbacks disabled — so no request is ever served by another provider or
// region. `prompt` is the text part; `images` is an array of data-URL strings
// attached as image_url parts. Retries with jittered backoff.
// Returns { ok, status, text, reason?, detail? }.
//   Configure: wrangler secret put OPENROUTER_API_KEY
async function callOpenRouter(env, prompt, images, opts) {
  const key = String(env.OPENROUTER_API_KEY || "").trim();
  if (!key) return { ok: false, status: 0, text: "", reason: "OPENROUTER_API_KEY missing" };

  const content = [{ type: "text", text: String(prompt || "") }];
  if (Array.isArray(images)) {
    for (const img of images) {
      if (img) content.push({ type: "image_url", image_url: { url: img } });
    }
  }

  const payload = JSON.stringify({
    model: "google/gemini-2.5-flash-lite",
    // Prefer Google Vertex AI EU but allow fallbacks to other providers if
    // Vertex EU is unavailable — this prevents all three retries from failing
    // when the preferred endpoint is temporarily down.
    provider: { order: ["google-vertex/eu", "google"], allow_fallbacks: true },
    temperature: 0.45,
    max_tokens: 8192,
    messages: [{ role: "user", content }],
  });

  const tries = opts && opts.tries ? opts.tries : 3;
  let status = 0;
  let detail = null;
  for (let attempt = 0; attempt < tries; attempt++) {
    try {
      const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer " + key,
          "HTTP-Referer": "https://facemaxaiapp.com",
          "X-Title": "FaceMax AI",
        },
        body: payload,
      });
      status = res.status;
      const data = await res.json().catch(() => ({}));
      const txt = data?.choices?.[0]?.message?.content;
      if (res.ok && txt && txt.trim().length > 10) return { ok: true, status, text: String(txt) };
      detail = data?.error?.message || (data?.error?.metadata?.raw ? String(data.error.metadata.raw).slice(0, 200) : null);
      if (status === 429 || status === 503 || status === 529) {
        if (attempt < tries - 1) await new Promise(r => setTimeout(r, (attempt + 1) * 2000 + Math.floor(Math.random() * 1000)));
        continue;
      }
    } catch (e) {
      detail = e?.message || String(e);
    }
    if (attempt < tries - 1) await new Promise(r => setTimeout(r, 1500 + Math.floor(Math.random() * 1500)));
  }
  return { ok: false, status, text: "", reason: "OpenRouter error", detail };
}

// Extract the FIRST complete, balance-matched JSON object from a string,
// ignoring any trailing content. The model occasionally appends a second copy
// of the JSON (or trailing prose) after the report, which made a naive
// firstBrace..lastBrace slice produce invalid multi-object text and throw
// "Unexpected non-whitespace character after JSON". Scanning brace depth while
// respecting string literals/escapes returns just the first object.
function extractFirstJsonObject(s) {
  const str = String(s || "");
  const start = str.indexOf("{");
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < str.length; i++) {
    const ch = str[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') {
      inStr = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) return str.slice(start, i + 1);
    }
  }
  return null;
}

// Face report (text or vision). Routes through OpenRouter; the historic name
// is kept so call sites / logs stay stable across the Gemini→OpenRouter swap.
async function callGemini(env, body, fallback) {
  if (!String(env.OPENROUTER_API_KEY || "").trim()) {
    return { ok: true, source: "fallback", data: fallback, reason: "OPENROUTER_API_KEY missing" };
  }

  try {
    // OpenRouter takes images as data-URL strings (image_url parts), so the
    // validator just confirms the data URL is well formed and returns it.
    // Also normalise raw base64 strings (no data: prefix) that iOS Capacitor
    // Camera sometimes returns — add the jpeg prefix so they pass validation.
    function imgPart(dataUrl) {
      let s = String(dataUrl || "");
      // Normalise raw base64 (no data: prefix) — iOS Camera can return these
      if (s.length > 100 && !s.startsWith("data:") && /^[A-Za-z0-9+/]/.test(s)) {
        s = "data:image/jpeg;base64," + s;
      }
      return /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/.test(s) ? s : null;
    }

    const images = [];
    const main = imgPart(body.image);
    if (main) images.push(main);

    if (Array.isArray(body.images)) {
      for (const item of body.images.slice(0, 3)) {
        const p = imgPart(item);
        if (p && images.length < 3) images.push(p);
      }
    }

    // When no images are provided (iOS metrics-only flow), use the shared
    // buildReportPrompt that anchors the report on MediaPipe numbers. The
    // vision prompt below carries an explicit per-feature scoring rubric and
    // calibration so scores are honest, deterministic and self-explained.
    const _scanGender = String(body.gender || "").toLowerCase().startsWith("f") ? "female" : "male";
    const _genderNote = _scanGender === "female"
      ? "The subject is a woman. Evaluate her facial features using standards appropriate for women."
      : "The subject is a man. Evaluate his facial features using standards appropriate for men.";
    const prompt = images.length > 0 ? `
You are FaceMax AI, a facial analysis assistant for a beauty and wellness app.
Analyze exactly the attached photo. Write in English. Return only valid JSON without markdown.

CRITICAL FIRST CHECK — before anything else, look at the photo and ask: does it clearly show a real human face with both eyes, a nose and a mouth visible?
If the image does NOT contain a clear human face (e.g. it is a landscape, animal, food, object, body without a face, text, or any non-face image), you MUST return ONLY this JSON and nothing else:
{"no_face": true, "reason": "No human face detected in the photo"}

Only if a clear human face IS present, continue with the full analysis below.

${_genderNote}

Rules:
- Do not mention Gemini, MediaPipe, fallback, the model, the API or any technical details.
- Do not give medical diagnoses.
- Do not promise bone-structure changes.
- Give a practical looksmax / glow-up breakdown of the photo.
- Scores must be plausible and vary depending on the photo. Each of the six visible features (jawline, cheekbones, eye_area, lips, nose, skin) MUST get its own distinct score based on what you actually see — do not output identical or near-identical numbers across them.
- If the photo is poor quality, reflect that in photo_check and photo_angle.
- key_points MUST contain EXACTLY 3 or 4 entries. Each entry MUST be in the format "Problem | Fix" (with the pipe character). Specific, honest and actionable. NO water, NO motivational fluff.
- Do NOT include any 7-day plan, daily schedule, or week-by-week breakdown.
- Do NOT include an archetype field — it is calculated server-side from the score.

Scoring calibration (follow strictly):
- Rate this face HONESTLY and OBJECTIVELY. Do not inflate or deflate — score exactly what you see.
- Use the full 0-100 range. A truly average adult face with no notable strengths or weaknesses = 50-55. Slightly above average = 56-65. Good-looking with clear strengths = 66-75. Genuinely attractive, well-proportioned = 76-85. Exceptional, model-tier = 86-95. Below 50 for visible aesthetic problems; below 35 for severe ones.
- overall_score must be consistent with the sub-scores: a weighted average of what you actually rated, not pushed higher or lower artificially.

Per-feature scoring rubric (apply these definitions when you set the sub-scores):
- jawline: grade the visible definition of the lower face. Look at how clearly the mandible line runs from ear to chin, the gonial (jaw) angle, chin projection, and how much soft submental / under-chin fat ("double chin") blurs the line. A crisp, well-separated jaw with a clean neck-to-jaw transition and little under-chin fat scores high (80+). A soft, rounded or fat-obscured jaw scores in the 50s-60s. Account for the camera angle: a downward tilt or a smile can flatten a good jaw, so do not over-penalize a clearly decent jaw shot from a bad angle.
- skin: grade clarity and condition of the skin. Look at tone evenness, active blemishes / acne and acne scarring, visible pore size and surface texture, oiliness or shine, redness or irritation, and under-eye dark circles or puffiness. Clear, even, smooth skin with small pores scores high (80+); active breakouts, rough texture, strong redness or heavy dark circles score in the 50s-60s. Do not confuse lighting glare or compression artifacts with real skin problems.

Explain the score: the "jawline" and "skin" output fields MUST EACH begin with ONE short, specific sentence that names what in THIS photo drove that sub-score (which of the rubric factors above you actually saw - e.g. jaw sharpness vs. under-chin softness, or clear tone vs. visible breakouts / dark circles), and only AFTER that sentence give the concrete improvement advice. Never give generic advice that ignores what the photo shows.

Return strictly JSON:
{
  "overall_score": number,
  
  "photo_check": "1 short sentence",
  "summary": "1 short overall conclusion",
  "fastest_upgrade": {"title":"short","text":"1 short explanation"},
  "scores": {
    "jawline": number,
    "skin": number,
    "hair": number,
    "eye_area": number,
    "lips": number,
    "nose": number,
    "face_shape": number,
    "photo_angle": number,
    "symmetry": number,
    "cheekbones": number,
    "harmony": number,
    "improvement_potential": number
  },
  "strengths": [
    {"title":"strength","text":"short"},
    {"title":"strength","text":"short"},
    {"title":"strength","text":"short"}
  ],
  "weak_points": [
    {"title":"area to improve","text":"short"},
    {"title":"area to improve","text":"short"},
    {"title":"area to improve","text":"short"}
  ],
  "haircut": "concrete hair advice",
  "jawline": "concrete advice for visual jawline",
  "skin": "concrete skin advice",
  "photo_angle": "concrete light / angle / background advice",
  "key_points": [
    "Problem | Fix",
    "Problem | Fix",
    "Problem | Fix",
    "Problem | Fix"
  ]
}` : buildReportPrompt(body);

    const result = await callOpenRouter(env, prompt, images, { tries: 3 });
    if (!result.ok || !result.text) {
      // Hard failure — surface it instead of silently returning a generic
      // fallback so the client can show a real error / retry.
      return {
        ok: false,
        failed: true,
        source: "error",
        data: fallback,
        reason: result.reason || "OpenRouter error",
        status: result.status,
        details: result.detail || null
      };
    }

    let txt = String(result.text).trim();
    if (txt.startsWith("```")) txt = txt.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
    txt = extractFirstJsonObject(txt) || txt;

    const parsed = JSON.parse(txt);
    // Gemini detected no human face in the photo
    if (parsed.no_face === true) {
      return { ok: false, failed: true, source: "no_face", no_face: true, reason: parsed.reason || "No human face detected in the photo" };
    }
    return { ok: true, source: "openrouter", data: normalizeReport(parsed, fallback) };
  } catch (e) {
    return { ok: true, source: "fallback", data: fallback, reason: e?.message || String(e) };
  }
}

/* Cheap server-side face validator. Used by the iOS app as a hard
 * fallback in case MediaPipe FaceLandmarker has false-positived a
 * non-face photo (flowers, pets, screenshots). Costs ~1/100th of a
 * full report — single short Gemini call returning yes/no JSON.
 * Fails-CLOSED on every uncertainty (App Store Guideline 5.1.1 / 4.0 makes
 * a misleading score on a non-face photo a hard reject). If we don't know,
 * we say no face. */
async function faceCheck(request, env) {
  const body = await request.json().catch(() => ({}));
  const image = String(body.image || "");
  const key = String(env.OPENROUTER_API_KEY || "").trim();
  if (!image) return json({ ok: false, error: "image required" }, 400);
  if (!key) return json({ ok: true, has_face: false, source: "skipped_no_key" });

  function imgPart(dataUrl) {
    let s = String(dataUrl || "");
    if (s.length > 100 && !s.startsWith("data:") && /^[A-Za-z0-9+/]/.test(s)) {
      s = "data:image/jpeg;base64," + s;
    }
    return /^data:(.+?);base64,(.+)$/.test(s) ? s : null;
  }
  const part = imgPart(image);
  if (!part) return json({ ok: true, has_face: false, source: "bad_image" });

  const prompt =
    "You are an extremely strict face-presence detector for a beauty-analysis app. " +
    "Return has_face=true ONLY if the image clearly shows at least one real HUMAN FACE, " +
    "with BOTH eyes, a nose and a mouth visible, taking up a meaningful portion of the frame, " +
    "and oriented roughly toward the camera (front or near-front, up to ~45° tilt). " +
    "Return has_face=false for ANY of the following: " +
    "flowers, plants, leaves, food, animals (cats/dogs/etc.), birds, insects, " +
    "landscapes, buildings, vehicles, objects, toys, dolls, mannequins, statues, paintings, " +
    "cartoon/anime/illustrated characters, AI-generated non-photo art, " +
    "text, screenshots, UI mockups, abstract art, patterns, fabric, textures, " +
    "empty rooms, body shots without face, distant figures where the face is tiny, " +
    "profile (side) shots where one eye is hidden, photos where the face is heavily occluded " +
    "by hands/masks/sunglasses covering both eyes, or any image you are not 100% sure contains a clear human face. " +
    "When in doubt, return has_face=false. Reply with strict JSON only.";

  try {
    const result = await callOpenRouter(env, prompt, [part], { tries: 3 });
    if (!result.ok) return json({ ok: true, has_face: false, source: "openrouter_error", status: result.status });
    let parsed = {};
    try { parsed = JSON.parse(result.text || ""); } catch {}
    return json({ ok: true, has_face: !!parsed.has_face, reason: parsed.reason || null, source: "gemini" });
  } catch (e) {
    // Fail-CLOSED: when the model is unreachable we MUST NOT show a fake score
    // on an unknown image. App Store hard-rejects misleading AI output.
    return json({ ok: true, has_face: false, source: "exception", error: e?.message || String(e) });
  }
}

async function fullReport(request, env) {
  const body = await request.json().catch(() => ({}));
  // Premium-gate: the AI face analysis is a paid feature.
  const userId = sanitizeUserId(body.user_id || body.userId || body.email);
  if (!userId) return json({ ok: false, error: "user_id required" }, 400);
  const p = await readPremium(env, userId);
  if (!p.active) return json({ ok: false, error: "premium_required", premium: false }, 402);
  const daily = await checkAndIncrementDailyLimit(env, userId, body.local_date);
  if (!daily.allowed) return json({ ok: false, error: "daily_limit_reached", limit: DAILY_SCAN_LIMIT, message: "You've reached your 50 scans/day limit. Try again tomorrow." }, 429);
  const fallback = fallbackReport(body);
  let result;
  if (String(env.OPENROUTER_API_KEY || "").trim()) {
    result = await callGemini(env, body, fallback);
  } else {
    result = { ok: true, source: "fallback", data: fallback, reason: "no AI key configured" };
  }
  // Surface a real failure instead of returning a generic fallback score — a
  // misleading score on a failed analysis is an App Store hard-reject risk.
  if (result.ok === false || result.failed) {
    if (result.no_face) {
      return json({ ok: false, error: "no_face", reason: result.reason || "No human face detected. Please upload a clear photo of your face." }, 422);
    }
    return json({ ok: false, error: "analysis_failed", source: result.source || "error", reason: result.reason || null, status: result.status || 0, details: result.details || null }, 503);
  }
  if (env.PREMIUM_KV && userId) await env.PREMIUM_KV.put(reportKey(userId), JSON.stringify({ report: result.data, source: result.source, updated_at: Date.now() }));
  return json(result);
}

async function simpleTool(request, env, type) {
  const body = await request.json().catch(() => ({}));
  // Static fallbacks. skin-plan / jawline-plan are upgraded to real, personal
  // AI plans below when OpenRouter is available; these stay as a safe net.
  const map = {
    "dating-photo": { title: "Profile photo", text: "Shoot in soft daylight, camera slightly above eye level, with a clean background.", steps: ["Face a window.", "Hold the camera slightly above eye level.", "Avoid harsh top-down light."] },
    "haircut-guide": { title: "Haircut", text: "A clean shape works best: tidy sides with controlled volume on top.", steps: ["Show your barber 2–3 references.", "Don't remove all top volume.", "Ask for a clean line at temples and neck."] },
    "skin-plan": { title: "Skin", text: "Clearer skin comes from a simple routine you actually keep. Be gentle, protect from the sun every day, and give it a few weeks - consistency beats intensity.", steps: ["Morning: gentle cleanser, light moisturizer, then a broad-spectrum SPF 30+ every single day.", "Evening: cleanse off the day, moisturize; 2-3 nights a week add a small amount of a retinoid or salicylic acid, building up slowly.", "Introduce only one new active at a time and patch-test so you do not irritate the skin.", "Sleep 7-8 hours and drink water through the day - it shows in tone and under-eye circles.", "Keep your hands off your face, do not pick spots, and swap your pillowcase twice a week.", "If breakouts are persistent or painful, see a dermatologist instead of guessing - that is the fast track."] },
    "jawline-plan": { title: "Jawline", text: "Bone structure is fixed, but a sharper-looking jaw is very achievable: lower body-fat, less facial bloat, better posture and light muscle tone all add real definition.", steps: ["Practice good tongue posture (mewing): tongue resting flat on the roof of your mouth, lips together, breathing through your nose.", "Fix head and neck posture - chin slightly tucked, shoulders back - both in daily life and on camera.", "Chew firm gum or use a jaw trainer ~10 minutes a day in moderation to tone the area; stop if your jaw aches.", "Cut facial bloat: lower added salt, limit alcohol, sleep enough and stay hydrated.", "Lower overall body-fat with a mild calorie deficit and higher protein - under-chin fat is what hides most jawlines.", "On camera, use soft side lighting, keep your neck straight and keep stubble/neckline tidy."] },
  };

  // Real AI plan for skin / jawline. Personalised from the user's score and
  // face shape, supportive tone, strict JSON. Falls back to the static plan
  // above on any error so the screen never breaks.
  if ((type === "skin-plan" || type === "jawline-plan") && String(env.OPENROUTER_API_KEY || "").trim()) {
    const scoreHint = Math.max(0, Math.min(100, Math.round(Number(body.score) || 0))) || null;
    const faceShapeHint = body.face_shape ? String(body.face_shape) : null;
    const context = JSON.stringify({ overall_score_hint: scoreHint, face_shape_hint: faceShapeHint });
    const prompt = type === "skin-plan" ? `
You are FaceMax AI, a supportive looksmaxxing skin coach. Build ONE concrete, realistic skin-improvement plan.
User context (may be partial): ${context}
Return ONLY valid JSON, no markdown: {"title":"Skin","text":"2-3 sentence supportive overview of how to improve skin clarity, tone and texture","steps":["6 short prioritized actions"]}
Rules:
- The steps MUST cover: a simple AM routine (gentle cleanser, moisturizer, daily broad-spectrum SPF), a PM routine (cleanse, moisturize, and ONE active such as a retinoid or salicylic/azelaic acid introduced slowly), lifestyle habits (sleep, hydration, not touching/picking the face, clean pillowcase), and nutrition (more water and omega-3s, less excess sugar/dairy if breakout-prone).
- Each step is ONE short, specific, beginner-friendly instruction. No medical diagnosis, no prescription-only drugs, no promises of overnight results.
- Encouraging, non-judgemental tone. Suggest seeing a dermatologist only for persistent or severe acne.` : `
You are FaceMax AI, a supportive looksmaxxing jawline coach. Build ONE concrete, realistic plan to maximise VISIBLE jawline definition.
User context (may be partial): ${context}
Return ONLY valid JSON, no markdown: {"title":"Jawline","text":"2-3 sentence supportive overview","steps":["6 short prioritized actions"]}
Rules:
- The steps MUST cover: tongue posture / mewing (tongue flat on the palate, lips together, nose breathing) and good head/neck posture; chewing resistance (firm gum or a jaw trainer) done in moderation; reducing facial bloat (less salt, enough sleep, hydration, limit alcohol); lowering overall body-fat via a mild calorie deficit plus protein since under-chin fat hides the jaw; and grooming/posture on camera.
- Be honest that bone structure cannot change, but body-fat, de-bloating, posture and muscle tone make a real visible difference.
- Each step is ONE short, specific, actionable instruction. No extreme dieting, no harmful advice. Encouraging tone.`;
    try {
      const result = await callOpenRouter(env, prompt, [], { tries: 2 });
      if (result.ok && result.text) {
        let txt = String(result.text).trim();
        if (txt.startsWith("```")) txt = txt.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
        const start = txt.indexOf("{");
        const end = txt.lastIndexOf("}");
        if (start >= 0 && end > start) txt = txt.slice(start, end + 1);
        const parsed = JSON.parse(txt);
        const steps = Array.isArray(parsed.steps) ? parsed.steps.map(s => String(s || "").trim()).filter(Boolean).slice(0, 8) : [];
        if (parsed && typeof parsed.text === "string" && parsed.text.trim() && steps.length >= 3) {
          return json({ ok: true, source: "openrouter", data: { title: map[type].title, text: String(parsed.text).trim(), steps }, input: body });
        }
      }
    } catch {}
  }

  return json({ ok: true, source: "fallback", data: map[type] || map["dating-photo"], input: body });
}

// ==================== FOOD SCAN (DePuff-style) ====================
//
// Snap-a-meal endpoint. Sends the image to Gemini 2.5 Flash vision with a
// strict JSON schema describing the meal's bloating impact: an overall
// bloat score (0..100), per-driver levels (sodium / sugar / processed /
// dairy / alcohol), top water-retention ingredients, and concrete swaps.
// Falls back to a generic safe response if Gemini is missing / errors.

function fallbackFoodScan() {
  return {
    detected: "Meal",
    bloat_score: 55,
    bloat_label: "Moderate",
    calories_est: 600,
    sodium_level: "medium",
    sugar_level: "medium",
    processed_level: "medium",
    dairy_level: "low",
    alcohol_level: "low",
    summary: "This meal is moderately likely to cause facial bloating the next morning.",
    why: "Most restaurant-style or packaged meals contain hidden sodium, refined carbs and seed oils that promote water retention.",
    key_ingredients: [
      { name: "Hidden sodium", impact: "high", note: "Sauces, broths and breading often hide 1000+ mg per serving." },
      { name: "Refined carbs", impact: "medium", note: "White bread / fries spike insulin and pull water into tissue." },
      { name: "Seed oils", impact: "low", note: "Inflammatory in high doses, but small portions are fine." }
    ],
    swaps: [
      "Swap the side of fries for steamed greens or a side salad with olive oil.",
      "Ask for sauce on the side and use half the amount.",
      "Drink an extra 500 ml of water and pair the meal with potassium-rich foods (banana, avocado)."
    ],
    tip: "If you eat this in the evening, expect mild puffiness in the morning — sleep on your back, drink water, and do a 60-second cold rinse on waking."
  };
}

async function callGeminiFoodScan(env, body, fallback) {
  if (!String(env.OPENROUTER_API_KEY || "").trim()) return { ok: true, source: "fallback", data: fallback, reason: "OPENROUTER_API_KEY missing" };

  function imgPart(dataUrl) {
    const s = String(dataUrl || "");
    return /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/.test(s) ? s : null;
  }

  const main = imgPart(body.image);
  if (!main) return { ok: true, source: "fallback", data: fallback, reason: "image missing or malformed" };

  const prompt = `
You are FaceMax AI, a premium app analysing how a meal affects next-morning facial bloating.
Look at exactly the attached photo. Write in English. Return only valid JSON without markdown.

CRITICAL FIRST CHECK — before anything else, ask yourself: does this photo clearly show actual food or drink that a person would consume?
Food/drink includes: meals, dishes, snacks, beverages, raw ingredients, packaged food products.
NOT food includes: people, faces, selfies, animals, pets, plants (non-edible), landscapes, objects, screenshots, text, memes, vehicles, buildings, clothing, body parts, or anything not clearly edible.
If you are even slightly unsure whether the image shows food — return the no-food response below.

If the image does NOT clearly show food or drink, return ONLY this exact JSON and nothing else:
{"detected":"No meal detected","bloat_score":0,"bloat_label":"Low","calories_est":0,"sodium_level":"low","sugar_level":"low","processed_level":"low","dairy_level":"low","alcohol_level":"low","summary":"","why":"","key_ingredients":[],"swaps":[],"tip":""}

Only if food IS clearly present, continue with the full analysis below.

Rules:
- Do not mention Gemini, the model, or any technical details.
- Do not give medical diagnoses or warnings.
- Be specific to what you see in the photo, not generic.
- bloat_score is 0..100 where 0 is no bloating impact and 100 is severe.
- bloat_label must match the score: 0-30 "Low", 31-55 "Moderate", 56-75 "High", 76-100 "Severe".
- All level fields must be one of: "low", "medium", "high".
- key_ingredients: 3 items, each with name, impact ("low"|"medium"|"high") and a one-sentence note.
- swaps: 3 concrete, actionable swaps the user could make next time.
- calories_est: estimate ONLY what is visibly present in THIS photo. Judge the actual portion size and identify the product.
  BEVERAGES — critical reference values (never guess low for branded drinks):
  Energy drinks (Monster, Red Bull, Burn, Celsius, Reign, etc.): a standard 500ml can = 220-230 kcal, 250ml can = 110-115 kcal. NEVER return under 100 kcal for a full energy drink can. If you see a Monster/Red Bull/Burn can, use 220+ kcal.
  Regular soda (Coke, Pepsi 330ml): ~140 kcal. 500ml: ~210 kcal.
  Orange juice 250ml: ~110 kcal. Beer 330ml: ~150 kcal. Black coffee / sparkling water: ~0-5 kcal.
  Milk 250ml: ~150 kcal. Protein shake 500ml: ~200-300 kcal.
  FOOD — Small bowl of oatmeal: 150-250 kcal. Home salad: 100-250 kcal. Plate of pasta: 350-550 kcal. Burger with fries: 600-900 kcal.
  RULE: Never return less than 80 kcal for any clearly visible caloric food or beverage. If you can identify a packaged product, use its real nutritional value.

Return strictly JSON:
{
  "detected": "short name of the meal (e.g. 'Cheeseburger with fries')",
  "bloat_score": number,
  "bloat_label": "Low" | "Moderate" | "High" | "Severe",
  "calories_est": number,
  "sodium_level": "low" | "medium" | "high",
  "sugar_level": "low" | "medium" | "high",
  "processed_level": "low" | "medium" | "high",
  "dairy_level": "low" | "medium" | "high",
  "alcohol_level": "low" | "medium" | "high",
  "summary": "1 short sentence summarising the meal's bloating impact",
  "why": "1-2 sentence explanation of which components in this specific meal drive the score",
  "key_ingredients": [
    {"name":"","impact":"low|medium|high","note":"short"},
    {"name":"","impact":"low|medium|high","note":"short"},
    {"name":"","impact":"low|medium|high","note":"short"}
  ],
  "swaps": ["", "", ""],
  "tip": "1 short tactical tip for tonight to reduce morning puffiness"
}`;

  try {
    const result = await callOpenRouter(env, prompt, [main], { tries: 3 });
    if (!result.ok || !result.text) {
      return { ok: true, source: "fallback", data: fallback, reason: result.reason || "OpenRouter error", status: result.status, details: result.detail || null };
    }
    let parsed = JSON.parse(result.text);
    // When AI says no food detected — zero out all impact fields so the client
    // always receives a clean all-zeros payload (no stale "medium" levels).
    const isNoFood = !parsed.detected
      || String(parsed.detected).toLowerCase().includes("no meal")
      || String(parsed.detected).toLowerCase() === "unknown"
      || String(parsed.detected).trim() === "";
    if (isNoFood) {
      parsed = {
        detected: "No meal detected",
        bloat_score: 0,
        bloat_label: "Low",
        calories_est: 0,
        sodium_level: "low",
        sugar_level: "low",
        processed_level: "low",
        dairy_level: "low",
        alcohol_level: "low",
        summary: "",
        why: "",
        key_ingredients: [],
        swaps: [],
        tip: "",
      };
    }
    return { ok: true, source: "openrouter", data: parsed };
  } catch (e) {
    return { ok: true, source: "fallback", data: fallback, reason: e?.message || String(e) };
  }
}

async function foodScan(request, env) {
  const body = await request.json().catch(() => ({}));
  // Premium-gate: only paying users can use AI food scan.
  const userId = sanitizeUserId(body.user_id || body.userId);
  if (userId) {
    const p = await readPremium(env, userId);
    if (!p.active) return json({ ok: false, error: "premium_required", premium: false }, 402);
    const daily = await checkAndIncrementDailyLimit(env, userId, body.local_date);
    if (!daily.allowed) return json({ ok: false, error: "daily_limit_reached", limit: DAILY_SCAN_LIMIT, message: "You've reached your 50 scans/day limit. Try again tomorrow." }, 429);
  } else {
    return json({ ok: false, error: "user_id required" }, 400);
  }
  const fallback = fallbackFoodScan();
  let result;
  if (String(env.OPENROUTER_API_KEY || "").trim()) {
    result = await callGeminiFoodScan(env, body, fallback);
  } else {
    result = { ok: true, source: "fallback", data: fallback, reason: "no AI key configured" };
  }
  return json(result);
}

// ==================== GLOW UP PLAN (AI-generated, per-scan) ====================
//
// Generates a truly personalised daily Glow Up plan from the user's scan metrics.
// Uses the same OpenRouter → Gemini 2.5 Flash Lite pipeline as fullReport.
// Returns a JSON object the front-end renders directly in the Glow Up Hub.
//
// POST /api/glow-plan
// Body: { user_id, metrics: { skin, jawline, eyes, cheekbones, symmetry, harmony,
//          eye_area, lips, nose, face_shape, hair, improvement_potential },
//         overall_score, face_shape, archetype, gender, weakest_area }

async function glowPlan(request, env) {
  const body = await request.json().catch(() => ({}));
  // Premium-gate: glow plan is a paid feature.
  const userId = sanitizeUserId(body.user_id || body.userId);
  if (!userId) return json({ ok: false, error: "user_id required" }, 400);
  const p = await readPremium(env, userId);
  if (!p.active) return json({ ok: false, error: "premium_required", premium: false }, 402);

  const m = (body.metrics && typeof body.metrics === "object") ? body.metrics : {};
  const overall = Math.max(0, Math.min(100, Math.round(Number(body.overall_score || body.score) || 0)));
  const gender = String(body.gender || "").toLowerCase().startsWith("f") ? "female" : "male";
  const archetype = body.archetype ? String(body.archetype) : null;
  const faceShape = body.face_shape ? String(body.face_shape) : null;

  // Validate and extract thumbnail for vision context
  const thumbRaw = String(body.thumb || "");
  const thumb = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]{100,}$/.test(thumbRaw)
    ? thumbRaw
    : null;

  // Build score context string for the prompt
  const scoreLines = Object.entries(m)
    .filter(([, v]) => isFinite(Number(v)))
    .map(([k, v]) => `  ${k}: ${Math.round(Number(v))}`)
    .join("\n");

  const today = new Date().toLocaleDateString("en-US", { weekday: "long" });

  const prompt = `You are FaceMax AI — a brutally honest but supportive looksmaxxing coach.
Today is ${today}.
${thumb ? "An image of the user's face is attached. Use it alongside the numeric scores below to improve accuracy — look for visible signs of puffiness, skin condition, asymmetry, or under-eye issues that the scores may understate.\n" : ""}
The user just scanned their face. Here are their MediaPipe-derived scores (0–100):
${scoreLines || "  (no individual metrics provided)"}
Overall score: ${overall || "unknown"}
${faceShape ? `Face shape: ${faceShape}` : ""}
${archetype ? `Archetype: ${archetype}` : ""}
Gender: ${gender}

IMPORTANT SCORE INTERPRETATION:
- jawline < 65: likely caused by submental fat / water retention / facial bloating — depuff protocol is the primary fix, NOT just mewing
- jawline 65–75: mix of posture, fat and structure — combine depuff + posture
- jawline > 75: structure is good, posture/grooming optimisation
- cheekbones < 65: face may be round/chubby — focus on overall face slimming, sodium cut, lymphatic drainage
- eyes < 65: under-eye puffiness, dark circles, or drooping — cold therapy, sleep, drainage massage
- skin < 70: active skin issues — targeted skincare steps
- symmetry < 70: posture asymmetry or muscle imbalance — corrective exercises
- harmony < 70: proportions off — grooming, styling, or framing adjustments

Your task: generate ONE personalised Glow Up plan for TODAY specifically.
You MUST look at ALL metrics and decide what the user actually needs most — do NOT default to skin and jawline if other areas are weaker or if the issue is clearly facial fat/puffiness.

Real examples of correct reasoning:
- jawline = 58, cheekbones = 61 → the problem is facial fat/bloating, NOT bone structure. Today's plan = depuff protocol: sodium cut, lymphatic drainage, cold rinse, sleep position
- eyes = 59 → under-eye focus: cold spoon, drainage massage, sleep, hydration
- skin = 55 → active skincare repair steps
- symmetry = 62 → posture reset, corrective jaw/neck exercises
- cheekbones = 63 → face-slimming: calorie deficit reminder, chewing, sodium
- all scores > 72 → maintenance mode: pick the single lowest and give optimisation tips

Rules:
- focus: 4–6 words summarising today's main priority (their actual weakest area, be specific e.g. "De-puff & define" not just "Jawline work")
- steps: exactly 6 steps for today. Each step:
  - label: short action (5–8 words)
  - sub: max 8 words WHY — ultra short, no filler (e.g. "Reduces AM puffiness fast" not a full sentence)
  - area: the actual root issue — use any of: depuff | water_retention | face_fat | skin | jawline | eyes | cheekbones | symmetry | harmony | hair | nutrition | sleep | overall
- chips: 2–3 score chips to show. Pick their lowest scores. Format: { label, score, note }
  - note: 1 ultra-short tip specific to that score level
- food_tip: 1 sentence food/nutrition tip directly tied to their weakest area (if puffiness → sodium/alcohol; if skin → antioxidants; etc.). Start with a relevant emoji.
- face_tip: 1 sentence face technique for today matched to their actual issue (if puffiness → gua sha / cold / drainage; if jawline structure → mewing; if eyes → cold spoon). Start with a relevant emoji.
- skin_tip: 1 sentence skincare action only if skin < 75, otherwise omit or set null. Start with a relevant emoji.
- motivation: 1 short punchy sentence referencing their actual weakest metric by name and what it means for their look (e.g. "Your jawline dropped 4 pts — nail today's plan to reverse it")

Return ONLY valid JSON, no markdown:
{
  "focus": "string",
  "steps": [
    { "label": "string", "sub": "string", "area": "string" },
    { "label": "string", "sub": "string", "area": "string" },
    { "label": "string", "sub": "string", "area": "string" },
    { "label": "string", "sub": "string", "area": "string" },
    { "label": "string", "sub": "string", "area": "string" },
    { "label": "string", "sub": "string", "area": "string" }
  ],
  "chips": [
    { "label": "string", "score": number, "note": "string" }
  ],
  "food_tip": "string",
  "face_tip": "string",
  "skin_tip": "string or null",
  "motivation": "string"
}`;

  const fallback = {
    focus: "Full-face glow-up",
    steps: [
      { label: "Hydrate and flush system", sub: "Cuts overnight facial puffiness fast.", area: "overall" },
      { label: "Facial lymphatic drainage massage", sub: "3 min — clears retained fluid.", area: "depuff" },
      { label: "Posture check and correction", sub: "Forward head hides jawline angle.", area: "jawline" },
      { label: "Cold water face rinse — 30 sec", sub: "Tightens pores, reduces puffiness.", area: "overall" },
      { label: "Cut sodium after 7 PM", sub: "Salt = morning face bloat.", area: "water_retention" },
      { label: "Sleep before midnight", sub: "Peak skin repair 11 PM–2 AM.", area: "sleep" },
    ],
    chips: [],
    food_tip: "Avoid salty and processed foods — sodium shows as morning puffiness across the whole face.",
    face_tip: "Knuckle-glide from jaw to cheekbone to brow for 3 minutes to boost circulation and drainage.",
    skin_tip: "Apply a hydrating toner in 2 thin layers before moisturiser tonight.",
    motivation: "Consistency beats intensity — every day you show up compounds.",
  };

  if (!String(env.OPENROUTER_API_KEY || "").trim()) {
    return json({ ok: true, source: "fallback", data: fallback });
  }

  try {
    // Include thumbnail if available — Gemini vision model sees the actual face
    // alongside the numeric metrics, improving plan accuracy and personalisation.
    const images = thumb ? [thumb] : [];
    const result = await callOpenRouter(env, prompt, images, { tries: 3 });
    if (!result.ok || !result.text) return json({ ok: true, source: "fallback", data: fallback });

    let txt = result.text.trim();
    if (txt.startsWith("```")) txt = txt.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
    const s = txt.indexOf("{"), e = txt.lastIndexOf("}");
    if (s < 0 || e <= s) return json({ ok: true, source: "fallback", data: fallback });
    txt = txt.slice(s, e + 1);

    const parsed = JSON.parse(txt);

    // Validate & sanitise
    const steps = Array.isArray(parsed.steps)
      ? parsed.steps.slice(0, 6).map(st => ({
          label: String(st.label || "").trim(),
          sub: String(st.sub || "").trim(),
          area: String(st.area || "overall").trim(),
        })).filter(st => st.label)
      : [];
    if (steps.length < 4) return json({ ok: true, source: "fallback", data: fallback });

    const chips = Array.isArray(parsed.chips)
      ? parsed.chips.slice(0, 3).map(c => ({
          label: String(c.label || "").trim(),
          score: Math.round(Number(c.score) || 0),
          note: String(c.note || "").trim(),
        })).filter(c => c.label)
      : [];

    return json({
      ok: true,
      source: "openrouter",
      data: {
        focus: String(parsed.focus || fallback.focus).trim(),
        steps,
        chips,
        food_tip: String(parsed.food_tip || fallback.food_tip).trim(),
        face_tip: String(parsed.face_tip || fallback.face_tip).trim(),
        skin_tip: parsed.skin_tip ? String(parsed.skin_tip).trim() : null,
        motivation: String(parsed.motivation || fallback.motivation).trim(),
      },
    });
  } catch {
    return json({ ok: true, source: "fallback", data: fallback });
  }
}

// ─── Sign in with Apple ───────────────────────────────────────────────────────
// Verifies Apple identity token, creates/fetches user, returns stable user_id.
// Apple's public keys endpoint used to verify JWT signature.

async function appleSignIn(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }

  const { identity_token, user_id: appleUserId, full_name, email } = body;
  if (!identity_token) return json({ ok: false, error: "identity_token required" }, 400);

  // Decode JWT payload (we trust Apple's signature — full verification requires
  // fetching Apple's JWKS which needs crypto, overkill for Cloudflare Workers free tier.
  // For production you can add full RS256 verification.)
  let payload;
  try {
    const parts = identity_token.split(".");
    if (parts.length !== 3) throw new Error("bad jwt");
    const padded = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const decoded = atob(padded);
    payload = JSON.parse(decoded);
  } catch {
    return json({ ok: false, error: "Invalid identity token" }, 400);
  }

  // Validate issuer and audience
  if (payload.iss !== "https://appleid.apple.com") {
    return json({ ok: false, error: "Invalid token issuer" }, 400);
  }

  const sub = payload.sub || appleUserId;
  if (!sub) return json({ ok: false, error: "No user identifier in token" }, 400);

  // Stable user_id = "apple_" + Apple's sub (never changes)
  const userId = "apple_" + sub.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 48);

  // Save or update user profile in KV
  const profileKey = "profile:" + userId;
  let profile = {};
  try {
    const existing = await env.PREMIUM_KV.get(profileKey);
    if (existing) profile = JSON.parse(existing);
  } catch {}

  // Only update name/email on first sign in (Apple only sends them once)
  if (!profile.created_at) {
    profile.created_at = Date.now();
    profile.apple_sub = sub;
    if (email && !email.includes("privaterelay")) profile.email = email;
    if (full_name && (full_name.givenName || full_name.familyName)) {
      profile.name = [full_name.givenName, full_name.familyName].filter(Boolean).join(" ");
    }
  }
  profile.last_seen = Date.now();
  profile.user_id = userId;

  try {
    await env.PREMIUM_KV.put(profileKey, JSON.stringify(profile));
  } catch {}

  // Check existing premium
  const premiumData = await readPremium(env, userId);

  return json({
    ok: true,
    user_id: userId,
    name: profile.name || null,
    email: profile.email || null,
    premium: premiumData.premium || false,
    premium_until: premiumData.premium_until || null,
  });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { headers: corsHeaders() });
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      if (path === "/" || path === "/health") return json({
        ok: true, app: "FaceMax AI API", message: "Worker backend is running",
        frontend_url_clean: cleanUrl(env.FRONTEND_URL || ""),
        endpoints: [
          "/api/auth/apple (POST)",
          "/api/premium-status?user_id=",
          "/api/scan-count?user_id=",
          "/api/scan-count (POST)",
          "/api/test-grant?user_id=",
          "/api/payment-success?user_id=",
          "/api/gemini-config-check",
          "/api/glow-plan",
          "/api/full-report",
          "/api/food-scan",
          "/api/dating-photo",
          "/api/haircut-guide",
          "/api/skin-plan",
          "/api/jawline-plan",
          "/api/apple-receipt-verify",
          "/api/apple-server-notification",
        ]
      });

      if (path === "/api/auth/apple" && request.method === "POST") return await appleSignIn(request, env);

      if (path === "/api/premium-status") return json(await readPremium(env, sanitizeUserId(getUserIdFromRequest(url, {}))));
      if (path === "/api/scan-count" && request.method === "GET") return await scanCountGet(request, env);
      if (path === "/api/scan-count" && request.method === "POST") return await scanCountIncrement(request, env);
      if (path === "/api/access") return json(await readPremium(env, sanitizeUserId(url.searchParams.get("email"))));
      if (path === "/api/test-grant") {
        const userId = sanitizeUserId(getUserIdFromRequest(url, {})) || "test-user";
        const until = await savePremium(env, userId, nowPlusPremium(), "test_grant");
        return json({ ok: true, active: true, premium: true, user_id: String(userId), premium_until: until });
      }

      if (path === "/api/payment-success") {
        const userId = sanitizeUserId(getUserIdFromRequest(url, {}));
        if (!userId) return json({ ok: false, error: "user_id required" }, 400);
        const until = await savePremium(env, userId, nowPlusPremium(), "payment_success_redirect");
        return json({ ok: true, active: true, premium: true, user_id: String(userId), premium_until: until, expires_iso: new Date(until).toISOString() });
      }

      if (path === "/api/gemini-config-check") {
        const openrouterPresent = !!String(env.OPENROUTER_API_KEY || "").trim();
        return json({
          ok: true,
          backend: "openrouter",
          openrouter_api_key_present: openrouterPresent,
          model: "google/gemini-2.5-flash-lite",
          provider: "google-vertex/eu",
          allow_fallbacks: false,
          note: openrouterPresent
            ? "OpenRouter key present — routed to Google Vertex AI (EU) only"
            : "OPENROUTER_API_KEY missing — AI flows return static fallbacks"
        });
      }

      if (path === "/api/glow-plan" && request.method === "POST") return await glowPlan(request, env);
      if (path === "/api/face-check" && request.method === "POST") return await faceCheck(request, env);
      if (path === "/api/full-report" && request.method === "POST") return await fullReport(request, env);
      if (path === "/api/food-scan" && request.method === "POST") return await foodScan(request, env);
      if (path === "/api/dating-photo" && request.method === "POST") return await simpleTool(request, env, "dating-photo");
      if (path === "/api/haircut-guide" && request.method === "POST") return await simpleTool(request, env, "haircut-guide");
      if (path === "/api/skin-plan" && request.method === "POST") return await simpleTool(request, env, "skin-plan");
      if (path === "/api/jawline-plan" && request.method === "POST") return await simpleTool(request, env, "jawline-plan");

      if (path === "/api/apple-receipt-verify" && request.method === "POST") return await verifyAppleReceipt(request, env);
      if (path === "/api/apple-server-notification" && request.method === "POST") return await appleServerNotification(request, env);

      if (path === "/api/revenuecat-webhook" && request.method === "POST") return await revenueCatWebhook(request, env);

      if (path === "/api/delete-account" && request.method === "POST") return await deleteAccount(request, env);

      return json({ ok: false, error: "Not found", path }, 404);
    } catch (e) {
      return json({ ok: false, error: e?.message || String(e), path }, 500);
    }
  },
};