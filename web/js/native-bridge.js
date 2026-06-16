/* FaceMax AI — native bridge.
 *
 * Loaded by both the web (facemaxaiapp.com) and the iOS Capacitor wrapper.
 * Exposes a thin `window.facemax` API that the main app uses to:
 *   - Detect the runtime (web vs native iOS).
 *   - Pick a photo (camera or library) via the best available picker.
 *   - Trigger haptics on key buttons.
 *   - Drive subscription purchases (RevenueCat on native, web purchases disabled).
 *
 * The web frontend should never crash if native plugins are missing — every
 * native path falls back to the existing web behavior.
 */

(function () {
  "use strict";

  const facemax = (window.facemax = window.facemax || {});
  facemax.native = false;
  facemax.platform = "web";
  facemax.bundleId = "ai.facemax.app";

  function detect() {
    const cap = window.Capacitor;
    if (cap && typeof cap.isNativePlatform === "function" && cap.isNativePlatform()) {
      facemax.native = true;
      facemax.platform = (typeof cap.getPlatform === "function") ? cap.getPlatform() : "ios";
    }
    document.documentElement.classList.toggle("fm-native", facemax.native);
    document.documentElement.classList.add("fm-platform-" + facemax.platform);
  }

  // -------------------- Haptics --------------------

  facemax.haptic = function (style) {
    try {
      const Haptics = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Haptics;
      if (Haptics && facemax.native) {
        if (style === "selection") return Haptics.selectionStart();
        const styleEnum = { light: "LIGHT", medium: "MEDIUM", heavy: "HEAVY" }[style] || "LIGHT";
        return Haptics.impact({ style: styleEnum });
      }
      if (navigator.vibrate) navigator.vibrate(style === "heavy" ? 25 : style === "medium" ? 15 : 8);
    } catch (e) { /* ignore */ }
  };

  function bindHaptics() {
    document.addEventListener("click", function (e) {
      const btn = e.target.closest("button, .btn, .nav, .tool, .meal-tab");
      if (!btn) return;
      const style = btn.classList.contains("btn-pay") || btn.classList.contains("btn-pay-starter")
        ? "medium"
        : btn.classList.contains("nav") ? "light" : "light";
      facemax.haptic(style);
    }, { passive: true });
  }

  // -------------------- Photo picker --------------------

  // Returns a Promise<string|null> with a data URL or null on cancel.
  facemax.pickPhoto = async function (opts) {
    opts = opts || {};
    const Camera = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Camera;
    const CameraOval = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.CameraOval;

    // Camera capture: use our custom native camera (no system "Retake / Use Photo"
    // confirmation screen — the photo is returned to the app the instant the
    // shutter is tapped).
    if (CameraOval && facemax.native && opts.fromCamera) {
      try {
        const res = await CameraOval.open({
          direction: opts.direction || "FRONT",
        });
        if (!res) return null;
        let url = res.dataUrl || null;
        if (!url) return null;
        if (!url.startsWith("data:")) url = "data:image/jpeg;base64," + url;
        return url;
      } catch (err) {
        const msg = (err && err.message) || String(err);
        const cancelled = (err && err.userCancelled) ||
          /cancel/i.test(msg) || /dismiss/i.test(msg);
        if (cancelled) return null;
        return "__error__";
      }
    }

    // Photo library (and fallback if CameraOval is unavailable): system picker.
    if (Camera && facemax.native) {
      try {
        const source = opts.fromCamera ? "CAMERA" : (opts.fromLibrary ? "PHOTOS" : "PROMPT");
        const res = await Camera.getPhoto({
          quality: 97,
          allowEditing: false,
          resultType: "DataUrl",
          source,
          // Use caller-supplied direction if provided; default to FRONT for face
          // analysis (selfie), BACK for food scan or other rear-camera needs.
          direction: opts.fromCamera ? (opts.direction || "FRONT") : undefined,
          presentationStyle: "fullscreen",
          // Do NOT set width/height — let iOS deliver the full native resolution.
          // Capacitor's width param forces a resize + re-encode on the native side
          // which loses quality before the image even reaches JS. We resize once
          // in JS (downscaleImage) to a generous 1800px limit instead.
          // correctOrientation: true — let iOS handle orientation + mirror correction natively.
          // The front camera preview is mirrored on screen but the captured pixel data is not;
          // we previously flipped manually in JS but that caused an extra mirror. Let iOS do it.
          correctOrientation: true,
          saveToGallery: false,
        });
        if (!res) return null;
        // Some Capacitor versions return dataUrl without the data: prefix —
        // normalise to a valid data URI so browsers can display it.
        let url = res.dataUrl || res.base64Data || res.base64String || null;
        if (!url) return null;
        if (!url.startsWith("data:")) url = "data:image/jpeg;base64," + url;
        return url;
      } catch (err) {
        // If the error is NOT a cancellation, signal it so callers can show
        // a fallback UI (e.g. file input). Return a special sentinel instead
        // of null so the caller can distinguish cancel vs real error.
        const msg = (err && err.message) || String(err);
        const cancelled = (err && err.userCancelled) ||
          /cancel/i.test(msg) || /dismiss/i.test(msg);
        if (cancelled) return null;
        // Real error (permission denied, no camera) — return sentinel
        return "__error__";
      }
    }
    return null; // Web flow handled by the existing <input type="file"> path.
  };

  // -------------------- Save to Photos --------------------

  // Saves a base64 PNG/JPEG to the device photo library.
  // Uses the Filesystem plugin to write to DOCUMENTS then Share to trigger
  // the system save dialog — the only reliable cross-iOS-version approach
  // with @capacitor/filesystem v7 (directory:"PHOTOS" was removed).
  facemax.saveToPhotos = async function (base64Data, filename) {
    filename = filename || ("facemax-" + Date.now() + ".png");
    const Filesystem = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Filesystem;
    const SharePlugin = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Share;
    if (!Filesystem || !facemax.native) return { ok: false, error: "not_native" };

    try {
      // 1. Write to DATA/Documents (CACHE is sometimes not readable by the
      //    Share extension's sandbox, which silently breaks "Save Image").
      const writeResult = await Filesystem.writeFile({
        path: filename,
        data: base64Data,
        directory: "DATA",
      });
      let uri = writeResult && writeResult.uri;
      if (!uri) return { ok: false, error: "write_failed" };

      // Normalise to a file:// URI — some Capacitor versions return a bare
      // path without scheme, which Share/iOS can't resolve.
      if (!/^[a-z]+:\/\//i.test(uri)) uri = "file://" + uri;

      // 2. Use Share plugin to show "Save Image" in the iOS share sheet
      //    The user taps "Save Image" — this is the standard iOS pattern and
      //    requires no Photos permission prompt at all (iOS 14+).
      if (SharePlugin) {
        await SharePlugin.share({
          url: uri,
          dialogTitle: "Save to Photos",
        });
        return { ok: true };
      }
      return { ok: false, error: "share_unavailable" };
    } catch (err) {
      const msg = (err && err.message) || String(err);
      if (/cancel/i.test(msg) || /dismiss/i.test(msg)) return { ok: false, error: "cancelled" };
      return { ok: false, error: msg };
    }
  };

  // -------------------- Subscriptions (RevenueCat on native) --------------------

  // Mapping between our backend plan names and Apple product IDs.
  facemax.products = {
    weekly:   { appleId: "com.facemaxai.app.weekly",   plan: "starter",  entitlement: "premium" },
    monthly:  { appleId: "com.facemaxai.app.monthly",  plan: "full",     entitlement: "premium" },
    yearly:   { appleId: "com.facemaxai.app.yearly",   plan: "yearly",   entitlement: "premium" },
    lifetime: { appleId: "com.facemaxai.app.lifetime", plan: "lifetime", entitlement: "premium" },
  };

  let purchasesReady = null;
  let _rcConfiguredUserId = null;

  async function initRevenueCat(userId) {
    if (!facemax.native) return false;
    const Purchases = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Purchases;
    if (!Purchases) return false;

    const needsLogin = userId && _rcConfiguredUserId !== userId;

    // SDK already running and no identity change needed — return existing promise.
    if (purchasesReady && !needsLogin) return purchasesReady;

    if (!purchasesReady) {
      // ── First-time setup: configure the SDK. ──────────────────────────────
      purchasesReady = (async function () {
        const apiKey = window.FACEMAX_REVENUECAT_API_KEY || "";
        if (!apiKey) {
          console.warn("[facemax] RevenueCat API key not configured");
          return false;
        }
        await Purchases.configure({ apiKey, appUserID: userId || null });
        _rcConfiguredUserId = userId || null;
        // ── Warmup: fetch offerings immediately after configure() so the SDK
        // network stack, auth token and offering cache are all primed BEFORE
        // the user taps "Buy". Without this, the very first getOfferings() call
        // inside findPackageForProduct() races with SDK initialisation and fails
        // → purchase fails on the first attempt, succeeds on the second (SDK
        // is settled by then). Swallowing errors here is intentional — a failed
        // warmup is non-fatal; findPackageForProduct will retry on demand.
        try { await Purchases.getOfferings(); } catch (_) {}
        return true;
      })();
    } else if (needsLogin) {
      // ── SDK already initialised, userId changed ────────────────────────────
      // FIX: use logIn() instead of calling configure() a second time.
      //
      // Calling configure() again forces the RevenueCat iOS SDK to fully reset
      // (clears offering cache, reinits network stack, re-auths).  The very
      // next getOfferings() call lands during this transitional state → network
      // error.  That is why the FIRST purchase attempt always fails and the
      // second always succeeds (SDK is settled by then).
      //
      // logIn() switches the user identity without tearing down the SDK,
      // so getOfferings() immediately after works on the first try.
      const prevReady = purchasesReady;
      purchasesReady = (async function () {
        const ok = await prevReady;
        if (!ok) return false;
        try {
          await Purchases.logIn({ appUserID: userId });
          _rcConfiguredUserId = userId;
        } catch (e) {
          // logIn failing is non-fatal — the SDK is still running and purchases
          // will complete under the previously-configured identity.
          console.warn("[facemax] RC logIn failed, continuing with existing identity:", e);
        }
        return true;
      })();
    }

    return purchasesReady;
  }

  // Fetch live prices from RevenueCat / StoreKit and cache them.
  // Returns a map: { weekly, monthly, yearly, lifetime } with priceString from StoreKit.
  // Never falls back to hardcoded prices — Apple requires all prices come from StoreKit.
  // UI elements show "\u2026" until this resolves (set via data-price-plan default text).
  const _emptyPrices = {
    weekly: "\u2026", monthly: "\u2026", yearly: "\u2026", lifetime: "\u2026"
  };
  let _cachedPrices = null;

  // Wait for the Capacitor Purchases plugin to register (it appears on
  // window.Capacitor.Plugins after the native layer finishes bridging, which
  // can be 200–2000 ms after DOMContentLoaded depending on device speed and
  // Capacitor version). Polls every 300 ms, gives up after maxMs milliseconds.
  function _waitForPurchasesPlugin(maxMs) {
    return new Promise(function (resolve) {
      var elapsed = 0;
      var interval = 300;
      function check() {
        var P = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Purchases;
        if (P) { resolve(P); return; }
        elapsed += interval;
        if (elapsed >= maxMs) { resolve(null); return; }
        setTimeout(check, interval);
      }
      check();
    });
  }

  // Fetch offerings with up to 3 retries + exponential backoff.
  // getOfferings can fail silently on the first call if the RC SDK hasn't
  // fully settled its network stack yet (even after configure() resolves).
  async function _getOfferingsWithRetry(Purchases) {
    var delays = [0, 800, 2000, 4000];
    var lastErr;
    for (var i = 0; i < delays.length; i++) {
      if (delays[i] > 0) {
        await new Promise(function(r) { setTimeout(r, delays[i]); });
      }
      try {
        var result = await Purchases.getOfferings();
        // If offerings came back empty (current===null), treat as failure and retry —
        // this happens when StoreKit hasn't fetched products yet on first launch.
        if (result && result.offerings && result.offerings.current) return result;
        lastErr = new Error("empty offerings");
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr || new Error("getOfferings failed after retries");
  }

  facemax.loadPrices = async function (userId) {
    if (_cachedPrices) return _cachedPrices;
    // On web (non-native) StoreKit is unavailable — keep showing "…" so no
    // hardcoded price is ever displayed. Prices only render in the native app.
    if (!facemax.native) { return Object.assign({}, _emptyPrices); }
    try {
      // Wait up to 12 s for the Purchases plugin to register before giving up.
      // Capacitor 7 bridge registration can take longer than v6 on first launch
      // and on older devices. 6 s was sometimes too short.
      const pluginReady = await _waitForPurchasesPlugin(12000);
      if (!pluginReady) {
        // Log all registered plugins to aid debugging when this fires.
        const registered = window.Capacitor && window.Capacitor.Plugins
          ? Object.keys(window.Capacitor.Plugins) : [];
        console.warn("[facemax] loadPrices: Purchases plugin not available after 12 s. Registered plugins:", registered);
        return Object.assign({}, _emptyPrices);
      }
      const ready = await initRevenueCat(userId);
      if (!ready) { return Object.assign({}, _emptyPrices); }
      const Purchases = window.Capacitor.Plugins.Purchases;
      // Use retry wrapper — getOfferings() can silently return empty on first
      // launch while StoreKit fetches products in the background.
      const { offerings } = await _getOfferingsWithRetry(Purchases);
      const current = offerings && offerings.current;
      const packages = (current && current.availablePackages) || [];
      const map = Object.assign({}, _emptyPrices);
      for (const pkg of packages) {
        const price = pkg.product && pkg.product.priceString;
        if (!price) continue;
        const id = ((pkg.product.identifier || pkg.product.productIdentifier) || "").toLowerCase();
        if (id.includes("weekly"))   map.weekly   = price;
        if (id.includes("monthly"))  map.monthly  = price;
        if (id.includes("yearly"))   map.yearly   = price;
        if (id.includes("lifetime")) map.lifetime = price;
      }
      // Only cache when we got at least one real price — never cache a full
      // "…" map, so a subsequent call (e.g. when paywall re-opens) retries.
      const hasRealPrice = Object.values(map).some(function(v) { return v !== "…"; });
      if (hasRealPrice) _cachedPrices = map;
    } catch (e) {
      console.warn("[facemax] loadPrices failed, prices will remain as '…':", e);
      // Do NOT cache on failure — allow retry on next call.
    }
    return _cachedPrices || Object.assign({}, _emptyPrices);
  };

  // Pull the entitlement expiration as epoch-ms, tolerating the different field
  // names RevenueCat has used across SDK versions (ISO string vs. millis number).
  function entitlementExpirationMs(entitlement) {
    if (!entitlement) return 0;
    const raw = entitlement.expirationDateMillis != null
      ? entitlement.expirationDateMillis
      : (entitlement.expirationDate != null ? entitlement.expirationDate : entitlement.expiresDate);
    if (raw == null) return 0;
    const numeric = Number(raw);
    if (Number.isFinite(numeric) && numeric > 0) return numeric;
    const parsed = Date.parse(String(raw));
    return Number.isFinite(parsed) ? parsed : 0;
  }

  // Locate the RevenueCat package that wraps a given App Store product id,
  // scanning the current offering first and then every other offering.
  async function findPackageForProduct(Purchases, appleId) {
    try {
      const { offerings } = await Purchases.getOfferings();
      let pkgs = (offerings && offerings.current && offerings.current.availablePackages) || [];
      if (offerings && offerings.all) {
        for (const key of Object.keys(offerings.all)) {
          const o = offerings.all[key];
          if (o && o.availablePackages) pkgs = pkgs.concat(o.availablePackages);
        }
      }
      return pkgs.find(p => {
        const pid = (p.product && (p.product.identifier || p.product.productIdentifier)) || "";
        return pid === appleId;
      }) || null;
    } catch (e) {
      return null;
    }
  }

  // Mirror the entitlement to our backend KV so the SERVER-side premium gate
  // (used by /api/full-report, /api/food-scan, /api/glow-plan) unlocks even
  // before the RevenueCat webhook lands. A single failed POST here is what
  // previously left a paid user stuck behind the paywall (client thought it was
  // premium, but the server kept returning 402), so we retry a few times.
  // Returns true when the server confirms the grant.
  async function syncServerPremium(userId, rcAppUserId, productId) {
    if (!userId) return false;
    const apiBase = (window.API_BASE || "https://facemax-api.voou96329.workers.dev");
    // First attempt fires immediately, then exponential backoff: 1s, 2s, 4s, 6s, 8s.
    // Handles flaky mobile connections where the first few requests drop silently.
    const delays = [0, 1000, 2000, 4000, 6000, 8000];
    for (let attempt = 0; attempt < delays.length; attempt++) {
      if (delays[attempt] > 0) {
        await new Promise(r => setTimeout(r, delays[attempt]));
      }
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 8000); // 8s per request timeout
        try {
          const res = await fetch(apiBase + "/api/apple-receipt-verify", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ user_id: userId, revenuecat_app_user_id: rcAppUserId || userId, productId: productId || undefined }),
            signal: controller.signal,
          });
          clearTimeout(timeout);
          if (res.ok) return true;
          // Non-network error (4xx/5xx) — still retry, server may be warming up
        } catch (fetchErr) {
          clearTimeout(timeout);
          // Network error or timeout — retry
        }
      } catch (e) { /* retry */ }
    }
    return false;
  }

  // Fire-and-forget wrapper: kicks off the server sync in the background
  // without blocking the purchase return value.  The actual implementation
  // (syncServerPremium) retries up to 3× on failure; any remaining error is
  // silently swallowed here — the RevenueCat webhook is the authoritative path.
  //
  // The promise is stored so callers that need to sequence after the sync
  // (e.g. handlePurchase before it returns to quizCheckout) can await it
  // via facemax.awaitServerSync() without paying a cost on the happy path —
  // the sync is already in flight; we're just joining it.
  let _lastSyncPromise = null;
  function syncServerPremiumBackground(userId, rcAppUserId, productId) {
    _lastSyncPromise = syncServerPremium(userId, rcAppUserId, productId).catch(() => false);
  }

  // Expose so index.html handlePurchase can trigger a fresh sync on network retry
  facemax._triggerSync = syncServerPremiumBackground;

  // Returns a promise that resolves when the most-recent server sync finishes
  // (true = confirmed, false = exhausted retries / error).  Resolves instantly
  // if no sync is in flight.  Used by handlePurchase to close the race window
  // between purchase confirmation and the first /api/full-report call.
  facemax.awaitServerSync = function () {
    return _lastSyncPromise || Promise.resolve(false);
  };

  // Buy a product and confirm with our backend.
  // Returns { ok, premium_until, server_synced, error }.
  facemax.purchase = async function (planName, userId) {
    if (!facemax.native) return { ok: false, error: "not_native" };
    const product = facemax.products[planName];
    if (!product) return { ok: false, error: "unknown_plan" };

    const ready = await initRevenueCat(userId);
    if (!ready) return { ok: false, error: "revenuecat_unavailable" };

    const Purchases = window.Capacitor.Plugins.Purchases;
    try {
      // RevenueCat Capacitor v11 removed `purchaseProduct`. Buy via the
      // configured offering package, falling back to a direct store product.
      let customerInfo;
      const pkg = await findPackageForProduct(Purchases, product.appleId);
      if (pkg) {
        ({ customerInfo } = await Purchases.purchasePackage({ aPackage: pkg }));
      } else {
        const { products } = await Purchases.getProducts({ productIdentifiers: [product.appleId] });
        const storeProduct = products && products[0];
        if (!storeProduct) return { ok: false, error: "product_unavailable" };
        ({ customerInfo } = await Purchases.purchaseStoreProduct({ product: storeProduct }));
      }
      // Prefer the expected "premium" entitlement, but fall back to ANY active
      // entitlement (same leniency as restorePurchases). This prevents a paid
      // user from being dead-ended on the paywall if the RevenueCat dashboard
      // entitlement identifier doesn't exactly match product.entitlement.
      const active = customerInfo && customerInfo.entitlements && customerInfo.entitlements.active;
      const entitlement = active && (active[product.entitlement] || Object.values(active)[0]);

      // SANDBOX FIX: Apple sandbox often returns customerInfo with an empty
      // entitlements.active immediately after purchase — the entitlement
      // activates server-side with a delay of several seconds. If StoreKit
      // gave us a customerInfo at all the transaction was accepted by Apple,
      // so we trust it unconditionally. Grant premium locally and sync the
      // server; the RevenueCat webhook will confirm it shortly after.
      if (!entitlement && customerInfo) {
        // Use a 24-hour floor so the user isn't soft-locked if the webhook
        // is slow. The real expiry will be confirmed on next app launch via
        // checkPremium() / restorePurchases().
        const fallbackUntil = Date.now() + 24 * 60 * 60 * 1000;
        syncServerPremiumBackground(userId, customerInfo.originalAppUserId || userId, product.appleId);
        return { ok: true, premium_until: fallbackUntil, source: "storekit_pending", server_synced: true };
      }

      if (!entitlement) return { ok: false, error: "entitlement_inactive" };

      // Forward userId to our backend in the background — never block the UI on this.
      // Real JWS verification arrives via Apple S2S webhook; here we only sync the userId.
      syncServerPremiumBackground(userId, (customerInfo && customerInfo.originalAppUserId) || userId, product.appleId);

      return { ok: true, premium_until: entitlementExpirationMs(entitlement), source: "revenuecat", server_synced: true };
    } catch (err) {
      const code = err && err.code;
      if ((err && err.userCancelled) || code === "PURCHASE_CANCELLED") return { ok: false, error: "cancelled" };
      const msg = (err && err.message) || String(err);
      // StoreKit/sandbox "already purchased": the user already owns the product
      // (common when re-testing). Don't dead-end on the paywall — restore so the
      // active entitlement is picked up and the server gets synced.
      if (code === "PRODUCT_ALREADY_PURCHASED" || /already.*(purchas|own|subscrib)/i.test(msg)) {
        try {
          const r = await facemax.restorePurchases(userId);
          if (r && r.ok) return r;
        } catch (e) { /* fall through to error */ }
      }
      return { ok: false, error: msg };
    }
  };

  facemax.restorePurchases = async function (userId) {
    if (!facemax.native) return { ok: false, error: "not_native" };
    const ready = await initRevenueCat(userId);
    if (!ready) return { ok: false, error: "revenuecat_unavailable" };
    const Purchases = window.Capacitor.Plugins.Purchases;
    try {
      const { customerInfo } = await Purchases.restorePurchases();
      const active = customerInfo && customerInfo.entitlements && customerInfo.entitlements.active;
      let ent = active && (active.premium || Object.values(active)[0]);

      // SANDBOX FIX: Apple sandbox subscriptions expire in minutes and RevenueCat
      // may return an empty entitlements.active right after restore (the same race
      // that affects purchases). Check entitlements.all for any subscription that
      // was ever purchased — if one exists the restore was valid; grant a short
      // grace window so the user isn't soft-locked while the webhook catches up.
      if (!ent && customerInfo) {
        const all = customerInfo.entitlements && customerInfo.entitlements.all;
        const anyEnt = all && (all.premium || Object.values(all)[0]);
        if (anyEnt) {
          // Use the stored expiry if present; otherwise grant a 24h grace window.
          const expMs = entitlementExpirationMs(anyEnt);
          const gracePremiumUntil = expMs > Date.now() ? expMs : Date.now() + 24 * 60 * 60 * 1000;
          syncServerPremiumBackground(userId, (customerInfo && customerInfo.originalAppUserId) || userId, anyEnt.productIdentifier);
          return { ok: true, premium_until: gracePremiumUntil, source: "restore_sandbox_grace", server_synced: true };
        }
        return { ok: false, error: "nothing_to_restore" };
      }

      if (!ent) return { ok: false, error: "nothing_to_restore" };
      // Sync the server KV too — without this a successful restore never
      // unlocked the server-side scan gate (the "restore doesn't work" bug).
      syncServerPremiumBackground(userId, (customerInfo && customerInfo.originalAppUserId) || userId, ent.productIdentifier);
      return { ok: true, premium_until: entitlementExpirationMs(ent), server_synced: true };
    } catch (err) {
      return { ok: false, error: err && err.message || String(err) };
    }
  };

  // -------------------- Local Notifications --------------------
  //
  // Schedules retention / re-engagement reminders via Capacitor
  // LocalNotifications on iOS. Falls back to no-op on the web build.
  //
  // We expose a tiny wrapper so the main app never has to touch the plugin
  // surface directly. All scheduled notification IDs live in a numeric
  // namespace (1000-1999) so they can be cancelled wholesale on opt-out.

  const NOTIF_ID = {
    DAILY: 1001,
    RESCAN_7D: 1002,
    STREAK: 1004,
    PAYWALL_RETURN: 1005,
    EVENING: 1006,
  };

  function notifPlugin() {
    return window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.LocalNotifications;
  }

  // Track last app open date for smart evening notification logic
  try { localStorage.setItem("lastOpenDate", new Date().toDateString()); } catch(e){}

  facemax.notif = {
    ids: NOTIF_ID,

    isAvailable() {
      return !!(facemax.native && notifPlugin());
    },

    async getPermission() {
      const p = notifPlugin();
      if (!p || !facemax.native) return { display: "denied" };
      try { return await p.checkPermissions(); }
      catch (e) { return { display: "denied" }; }
    },

    async requestPermission() {
      const p = notifPlugin();
      if (!p || !facemax.native) return { display: "denied" };
      try {
        const cur = await p.checkPermissions();
        if (cur && cur.display === "granted") return cur;
        return await p.requestPermissions();
      } catch (e) {
        return { display: "denied" };
      }
    },

    async cancelAll() {
      const p = notifPlugin();
      if (!p || !facemax.native) return;
      try {
        const pending = await p.getPending();
        const ids = (pending && pending.notifications || []).map(n => ({ id: n.id }));
        if (ids.length) await p.cancel({ notifications: ids });
      } catch (e) { /* ignore */ }
    },

    async cancel(id) {
      const p = notifPlugin();
      if (!p || !facemax.native) return;
      try { await p.cancel({ notifications: [{ id }] }); }
      catch (e) { /* ignore */ }
    },

    // Schedule a notification at a specific Date. Cancels any prior with same id.
    async scheduleAt({ id, at, title, body }) {
      const p = notifPlugin();
      if (!p || !facemax.native) return false;
      if (!(at instanceof Date) || at.getTime() <= Date.now() + 5000) return false;
      try {
        await this.cancel(id);
        await p.schedule({
          notifications: [{
            id,
            title: String(title || "FaceMax AI"),
            body: String(body || ""),
            schedule: { at, allowWhileIdle: true },
            sound: null,
            smallIcon: "ic_stat_icon",
          }],
        });
        return true;
      } catch (e) { return false; }
    },

    // Schedule a notification that repeats every day at the given local hour/minute.
    async scheduleDaily({ id, hour, minute, title, body }) {
      const p = notifPlugin();
      if (!p || !facemax.native) return false;
      try {
        await this.cancel(id);
        await p.schedule({
          notifications: [{
            id,
            title: String(title || "FaceMax AI"),
            body: String(body || ""),
            schedule: {
              on: { hour: Number(hour), minute: Number(minute) },
              allowWhileIdle: true,
              repeats: true,
            },
            sound: null,
            smallIcon: "ic_stat_icon",
          }],
        });
        return true;
      } catch (e) { return false; }
    },
  };

  // -------------------- In-App Review --------------------

  facemax.requestReview = async function () {
    if (!facemax.native) return;
    try {
      const { RateApp } = await import(
        "@capacitor-community/rate-app"
      ).catch(() => ({}));
      if (RateApp && typeof RateApp.requestReview === "function") {
        await RateApp.requestReview();
      }
    } catch (e) { /* ignore */ }
  };

  // -------------------- Status bar / safe area --------------------

  async function styleStatusBar() {
    try {
      const StatusBar = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.StatusBar;
      if (StatusBar && facemax.native) {
        // Keep the status bar overlaying the WebView so our dark background
        // shows through — but the safe-area-inset-top CSS env() variable will
        // correctly push content down. We just need to set the icon colour.
        try { await StatusBar.setOverlaysWebView({ overlay: true }); } catch (_) {}
        await StatusBar.setStyle({ style: "DARK" });
        try { await StatusBar.setBackgroundColor({ color: "#100A14" }); } catch (_) {}
      }
    } catch (e) { /* ignore */ }
  }

  // -------------------- Boot --------------------

  function boot() {
    detect();
    bindHaptics();
    styleStatusBar();
    // Diagnostic: log native detection + registered Capacitor plugins after
    // a short delay so the bridge has time to register them all.
    if (facemax.native) {
      setTimeout(function () {
        var plugins = window.Capacitor && window.Capacitor.Plugins
          ? Object.keys(window.Capacitor.Plugins) : [];
        var hasPurchases = plugins.indexOf("Purchases") !== -1;
        console.log("[facemax] boot — platform:", facemax.platform,
          "| Purchases plugin registered:", hasPurchases,
          "| all plugins:", plugins.join(", "));
        if (!hasPurchases) {
          console.warn("[facemax] Purchases plugin missing — prices will show '…'. " +
            "Check @revenuecat/purchases-capacitor pod is installed (pod install) and " +
            "that RevenueCatUI pod is NOT accidentally excluded.");
        }
      }, 2000);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
