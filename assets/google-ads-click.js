// Capture only a genuine landing URL click identifier. No customer details.
(() => {
  try {
    const key = 'sk_google_ads_click';
    if (window.googleAdsMeasurementConsent === false) {
      document.cookie = key + '=; Path=/; Max-Age=0; SameSite=Lax; Secure';
      return;
    }
    const params = new URLSearchParams(window.location.search);
    for (const type of ['gclid', 'gbraid', 'wbraid']) {
      const id = params.get(type);
      if (id && /^[A-Za-z0-9._~-]{1,512}$/.test(id)) {
        // Session cookie survives navigation and is sent to same-site checkout.
        document.cookie = key + '=' + encodeURIComponent(JSON.stringify({ type, id, at: Date.now() })) + '; Path=/; SameSite=Lax; Secure';
        return;
      }
    }
  } catch (_) {}
})();
