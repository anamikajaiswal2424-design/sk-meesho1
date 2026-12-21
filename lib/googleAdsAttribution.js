const COOKIE = 'sk_google_ads_click';
const MAX_AGE = 90 * 24 * 60 * 60 * 1000;
const ID = /^[A-Za-z0-9._~-]{1,512}$/;
const TYPES = ['gclid', 'gbraid', 'wbraid'];

// An attribution failure must never prevent checkout. No customer info is used.
function captureGoogleAds(req, env = process.env, now = new Date()) {
  try {
    if (env.GOOGLE_ADS_ENABLED !== 'true' || env.VERCEL_ENV !== 'production') return undefined;
    // Where consent is required, leave tracking off until the store's CMP
    // supplies an appropriate consent signal. No synthetic consent is sent.
    const country = String(req.headers?.['x-vercel-ip-country'] || '').toUpperCase();
    const restricted = new Set(['AT','BE','BG','HR','CY','CZ','DK','EE','FI','FR','DE','GR','HU','IS','IE','IT','LI','LV','LT','LU','MT','NL','NO','PL','PT','RO','SK','SI','ES','SE','GB','CH']);
    if (restricted.has(country)) return undefined;
    const raw = String(req.headers?.cookie || '').split(';').map(x => x.trim()).find(x => x.startsWith(COOKIE + '='));
    if (!raw) return undefined;
    const click = JSON.parse(decodeURIComponent(raw.slice(COOKIE.length + 1)));
    if (!click || !TYPES.includes(click.type) || typeof click.id !== 'string' || !ID.test(click.id)) return undefined;
    if (!Number.isSafeInteger(click.at) || click.at < now.getTime() - MAX_AGE || click.at > now.getTime() + 60_000) return undefined;
    return { clickType: click.type, clickId: click.id, clickAt: new Date(click.at), state: 'queued', nextCheckAt: now, attempts: 0 };
  } catch (_) {
    return undefined;
  }
}
module.exports = { captureGoogleAds, ID, TYPES, MAX_AGE };
