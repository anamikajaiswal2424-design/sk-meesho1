const { createSign } = require('node:crypto');
const { ID, TYPES, MAX_AGE } = require('./googleAdsAttribution');
const BASE = 'https://datamanager.googleapis.com/v1';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/datamanager';
let cachedToken;

function configuration(env = process.env) {
  if (env.GOOGLE_ADS_ENABLED !== 'true') return null;
  const customerId = String(env.GOOGLE_ADS_CUSTOMER_ID || '').replace(/-/g, '');
  const conversionId = String(env.GOOGLE_ADS_CONVERSION_ACTION_ID || '');
  if (!/^\d{10}$/.test(customerId) || !/^\d+$/.test(conversionId)) throw new Error('Invalid Google Ads destination configuration');
  let credentials;
  try { credentials = JSON.parse(env.GOOGLE_ADS_SERVICE_ACCOUNT_JSON || ''); } catch (_) { throw new Error('Google service account is not configured'); }
  if (credentials.type !== 'service_account' || !credentials.client_email || !credentials.private_key || !credentials.project_id) throw new Error('Invalid Google service account configuration');
  return { customerId, conversionId, credentials };
}

async function accessToken(config, fetchImpl = fetch) {
  const creds = config.credentials;
  const cacheKey = creds.client_email + ':' + (creds.private_key_id || '');
  if (cachedToken?.key === cacheKey && cachedToken.expiresAt > Date.now() + 60_000) return cachedToken.value;
  const now = Math.floor(Date.now() / 1000);
  const enc = x => Buffer.from(JSON.stringify(x)).toString('base64url');
  const unsigned = enc({ alg: 'RS256', typ: 'JWT', ...(creds.private_key_id ? { kid: creds.private_key_id } : {}) }) + '.' +
    enc({ iss: creds.client_email, scope: SCOPE, aud: TOKEN_URL, iat: now, exp: now + 3600 });
  const assertion = unsigned + '.' + createSign('RSA-SHA256').update(unsigned).sign(creds.private_key).toString('base64url');
  const response = await fetchImpl(TOKEN_URL, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
    signal: AbortSignal.timeout(5000),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body?.access_token) throw new Error('Google OAuth token request failed (HTTP ' + response.status + ')');
  cachedToken = { key: cacheKey, value: body.access_token, expiresAt: Date.now() + Math.min(Number(body.expires_in) || 3600, 3600) * 1000 };
  return body.access_token;
}

function eventPayload(order, config, now = Date.now()) {
  const a = order.googleAdsPurchase;
  const value = order.amount;
  const paidTime = order.paymentEventTime * 1000;
  const clickTime = new Date(a?.clickAt).getTime();
  if (order.site !== 'SKMeesho' || order.status !== 'paid' || order.verifiedReceiptId == null ||
      !/^\d{5}$/.test(order.txnid) || typeof value !== 'number' || !Number.isFinite(value) || value <= 0 ||
      !Number.isSafeInteger(order.paymentEventTime) || paidTime > now || paidTime < now - MAX_AGE ||
      !TYPES.includes(a?.clickType) || typeof a?.clickId !== 'string' || !ID.test(a.clickId) ||
      !Number.isFinite(clickTime) || clickTime > paidTime + 60_000 || paidTime - clickTime > MAX_AGE) return null;
  const account = { accountType: 'GOOGLE_ADS', accountId: config.customerId };
  return {
    destinations: [{ operatingAccount: account, loginAccount: account, productDestinationId: config.conversionId }],
    events: [{ adIdentifiers: { [a.clickType]: a.clickId }, eventTimestamp: new Date(paidTime).toISOString(),
      transactionId: 'SKMeesho-' + order.txnid, eventSource: 'WEB', currency: 'INR', conversionValue: value }],
  };
}

class GoogleHttpError extends Error {
  constructor(status) { super('Google Data Manager HTTP ' + status); this.status = status; }
}

async function googleRequest(config, path, init, fetchImpl = fetch) {
  const token = await accessToken(config, fetchImpl);
  const response = await fetchImpl(BASE + path, {
    ...init, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'x-goog-user-project': config.credentials.project_id },
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) {
    if (response.status === 401) cachedToken = undefined;
    throw new GoogleHttpError(response.status);
  }
  return response.json();
}

function validationPayload(config, now = new Date()) {
  const account = { accountType: 'GOOGLE_ADS', accountId: config.customerId };
  return {
    validateOnly: true,
    destinations: [{ operatingAccount: account, loginAccount: account, productDestinationId: config.conversionId }],
    events: [{ adIdentifiers: { gclid: 'VALIDATION_ONLY' }, eventTimestamp: now.toISOString(),
      transactionId: 'SKMeesho-connection-check', eventSource: 'WEB', currency: 'INR', conversionValue: 1 }],
  };
}

async function validateConnection(config) {
  // API validation performs no conversion ingestion. No real order or customer data is used.
  await accessToken(config);
  await googleRequest(config, '/events:ingest', { method: 'POST', body: JSON.stringify(validationPayload(config)) });
  return true;
}

async function submit(config, payload) {
  const response = await googleRequest(config, '/events:ingest', { method: 'POST', body: JSON.stringify(payload) });
  if (typeof response.requestId !== 'string' || !response.requestId) throw new Error('Google request acknowledgement missing');
  return response.requestId;
}

async function checkStatus(config, requestId) {
  const response = await googleRequest(config, '/requestStatus:retrieve?requestId=' + encodeURIComponent(requestId), { method: 'GET' });
  const destination = response.requestStatusPerDestination?.[0];
  return {
    status: destination?.requestStatus || 'REQUEST_STATUS_UNKNOWN',
    reasons: (destination?.errorInfo?.errorCounts || []).map(x => String(x.reason || x.errorReason || '')).filter(x => /^[A-Z0-9_]+$/.test(x)).slice(0, 8),
  };
}
module.exports = { configuration, eventPayload, accessToken, validationPayload, validateConnection, submit, checkStatus, GoogleHttpError };
