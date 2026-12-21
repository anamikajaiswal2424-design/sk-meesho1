const test = require('node:test');
const assert = require('node:assert/strict');
const { captureGoogleAds } = require('../lib/googleAdsAttribution');
const { eventPayload, validationPayload } = require('../lib/googleAdsClient');
const { reportGooglePurchases } = require('../lib/googleAdsPurchases');

const config = { customerId: '6168373552', conversionId: '7955728045' };
const now = new Date();
const env = { GOOGLE_ADS_ENABLED: 'true', VERCEL_ENV: 'production' };
const req = { headers: { 'x-vercel-ip-country': 'IN', cookie: 'sk_google_ads_click=' + encodeURIComponent(JSON.stringify({ type: 'gclid', id: 'synthetic-test-only', at: now.getTime() - 60000 })) } };
const attribution = captureGoogleAds(req, env, now);
const paid = () => ({ _id: 'test-order', site: 'SKMeesho', txnid: '12345', amount: 199, status: 'paid', verifiedReceiptId: 'test-receipt',
  paymentEventTime: Math.floor(now.getTime()/1000)-10, googleAdsPurchase: { ...attribution } });

test('capture only valid attributed production checkout, never preview or restricted country', () => {
  assert.equal(attribution.clickType, 'gclid');
  assert.equal(attribution.state, 'queued');
  assert.equal(captureGoogleAds(req, { ...env, GOOGLE_ADS_ENABLED: 'false' }), undefined);
  assert.equal(captureGoogleAds(req, { ...env, VERCEL_ENV: 'preview' }), undefined);
  assert.equal(captureGoogleAds({ headers: {} }, env, now), undefined);
  assert.equal(captureGoogleAds({ headers: { ...req.headers, 'x-vercel-ip-country': 'DE' } }, env, now), undefined);
  assert.equal(captureGoogleAds({ headers: { cookie: 'sk_google_ads_click=%' } }, env, now), undefined);
});

test('payload has verified purchase value, Google destination, stable ID, and no personal info', () => {
  const order = paid();
  const payload = eventPayload(order, config);
  assert.equal(payload.events[0].transactionId, 'SKMeesho-12345');
  assert.equal(payload.events[0].conversionValue, 199);
  assert.equal(payload.events[0].currency, 'INR');
  assert.equal(payload.events[0].eventTimestamp, new Date(order.paymentEventTime*1000).toISOString());
  assert.deepEqual(payload.events[0].adIdentifiers, { gclid: 'synthetic-test-only' });
  assert.equal(payload.destinations[0].operatingAccount.accountId, config.customerId);
  assert.equal(payload.destinations[0].productDestinationId, config.conversionId);
  assert.equal(payload.events[0].userData, undefined);
  assert.equal(eventPayload({ ...order, status: 'pending' }, config), null);
  assert.equal(eventPayload({ ...order, site: 'Another' }, config), null);
  assert.equal(eventPayload({ ...order, verifiedReceiptId: null }, config), null);
  assert.equal(eventPayload({ ...order, googleAdsPurchase: { ...order.googleAdsPurchase, clickId: '' } }, config), null);
});

function mockDb(order) {
  let first = true;
  const writes = [];
  const db = { collection: name => {
    assert.equal(name, 'store_orders');
    return {
      findOneAndUpdate: async filter => {
        assert.equal(filter.site, 'SKMeesho');
        assert.equal(filter.status, 'paid');
        if (!first) return null;
        first = false; return order;
      },
      updateOne: async (filter, update) => { assert.equal(filter._id, order._id); writes.push(update); return { matchedCount: 1 }; }
    };
  } };
  return { db, writes };
}

test('verified order submits once; request ID is saved separately from confirmation', async () => {
  const { db, writes } = mockDb(paid());
  let sends = 0;
  const result = await reportGooglePurchases(db, config, { verifiedReceipt: async () => true, submit: async (_, payload) => { sends++; assert.equal(payload.events[0].conversionValue, 199); return 'mock-request'; } });
  assert.equal(sends, 1);
  assert.equal(result.submitted, 1);
  assert.equal(writes[0].$set['googleAdsPurchase.state'], 'submitted');
  assert.equal(writes[0].$set['googleAdsPurchase.requestId'], 'mock-request');
  assert.equal(writes[0].$set.status, undefined);
});

test('missing verified receipt is retried without sending a purchase', async () => {
  const { db, writes } = mockDb(paid());
  const result = await reportGooglePurchases(db, config, { verifiedReceipt: async () => false, submit: async () => assert.fail('unexpected upload') });
  assert.equal(result.retry, 1);
  assert.equal(writes[0].$set['googleAdsPurchase.state'], 'retry');
});

test('accepted request is polled, not resent; only successful processing is marked processed', async () => {
  const order = paid();
  order.googleAdsPurchase.requestId = 'mock-request';
  order.googleAdsPurchase.state = 'submitted';
  const { db, writes } = mockDb(order);
  const result = await reportGooglePurchases(db, config, { submit: async () => assert.fail('unexpected second upload'), checkStatus: async (_, id) => { assert.equal(id, 'mock-request'); return { status: 'SUCCESS', reasons: [] }; } });
  assert.equal(result.processed, 1);
  assert.equal(writes[0].$set['googleAdsPurchase.state'], 'processed');
});


test('connection check is validation-only and cannot ingest a conversion', () => {
  const payload = validationPayload(config, now);
  assert.equal(payload.validateOnly, true);
  assert.equal(payload.destinations[0].productDestinationId, config.conversionId);
  assert.equal(payload.events[0].transactionId, 'SKMeesho-connection-check');
  assert.equal(payload.events[0].userData, undefined);
});
