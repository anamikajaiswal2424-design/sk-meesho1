const { createHash } = require('node:crypto');
const { mongoDb } = require('./mongo');
const { settleCheckoutPayment } = require('./checkoutPayments');
const {
  checkMongoPayment,
  markMetaPurchaseProcessing,
  markMetaPurchaseSent,
  markMetaPurchaseFailed,
  markMetaPurchaseDeliveryUnknown,
  transactionsCollection,
} = require('./paymentDatabase');

// SK Meesho has its own Meta queue so purchases never mix with Jackie Jacket /
// WinterAura queues that share the same paytm_db.
const QUEUE_COLLECTION = 'skmeesho_meta_purchase_orders';
const SITE = 'SKMeesho';
const FALLBACK_PIXEL_ID = '1101069989071290'; // pixel already in index.html
const minute = 60_000;
const day = 24 * 60 * minute;
const dispatchLeaseMs = 2 * minute;
const retentionDays = 7;
const terminalStates = ['sent', 'expired', 'delivery_unknown'];

class MetaPurchaseRejected extends Error {}

function definiteRejection(status) {
  return status >= 400 && status < 500 && status !== 408 && status !== 409;
}

function pixelId(env = process.env) {
  const configured = String(env.META_PIXEL_ID || '').trim();
  return /^\d{5,30}$/.test(configured) ? configured : FALLBACK_PIXEL_ID;
}

function metaPurchaseConfigured(env = process.env) {
  return Boolean(String(env.META_CAPI_ACCESS_TOKEN || '').trim() && /^\d{5,30}$/.test(pixelId(env)));
}

function hash(value) {
  return createHash('sha256').update(value).digest('hex');
}

function cookieValues(header) {
  const result = {};
  for (const part of String(header || '').split(';')) {
    const separator = part.indexOf('=');
    if (separator < 1) continue;
    result[part.slice(0, separator).trim()] = part.slice(separator + 1).trim();
  }
  return result;
}

function confirmationUrl(req) {
  const productionHost = (process.env.VERCEL_PROJECT_PRODUCTION_URL || '').trim();
  const configured = (process.env.PUBLIC_BASE_URL || '').trim() || (productionHost ? `https://${productionHost}` : '');
  const forwardedHost = String((req && req.headers && (req.headers['x-forwarded-host'] || req.headers.host)) || '').split(',')[0].trim();
  const base = configured || (forwardedHost ? `https://${forwardedHost}` : '');
  if (!base) throw new Error('PUBLIC_BASE_URL is required for Meta Purchase reporting');
  const parsed = new URL(base);
  if (parsed.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(parsed.hostname)) {
    throw new Error('PUBLIC_BASE_URL must use HTTPS');
  }
  return new URL('/success.html', parsed).href;
}

async function purchaseOrders() {
  return (await mongoDb()).collection(QUEUE_COLLECTION);
}

// Recorded at initiate time (even before the CAPI token is filled, so no
// purchase is lost). Reporter sends it once payment is verified SUCCESS.
async function recordPurchaseOrder(orderId, amount, req, customer = {}) {
  if (process.env.VERCEL_ENV === 'preview') return;
  const cookies = cookieValues(req.headers.cookie);
  const userData = {};
  for (const key of ['fbc', 'fbp']) {
    const value = (req.body && req.body[key]) || cookies[`_${key}`];
    if (value && /^fb\.\d+\.\d+\.[\w-]{1,512}$/.test(value)) userData[key] = value;
  }
  const email = String(customer.email || '').trim().toLowerCase();
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) userData.em = [hash(email)];
  const phone = String(customer.phone || customer.mobile || '').replace(/\D/g, '');
  if (phone.length === 10) userData.ph = [hash(`91${phone}`)];
  else if (/^91\d{10}$/.test(phone)) userData.ph = [hash(phone)];
  const ip = String(req.headers['x-vercel-forwarded-for'] || req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  if (ip) userData.client_ip_address = ip;
  if (req.headers['user-agent']) userData.client_user_agent = String(req.headers['user-agent']).slice(0, 500);

  const now = new Date();
  try {
    await (await purchaseOrders()).insertOne({
      _id: orderId,
      amount,
      site: SITE,
      state: 'pending',
      attemptCount: 0,
      userData,
      sourceUrl: confirmationUrl(req),
      createdAt: now,
      nextCheckAt: now,
      expiresAt: new Date(now.getTime() + retentionDays * day),
    });
  } catch (error) {
    if (error.code !== 11000) throw error; // duplicate queue doc is fine
  }
}

async function sendPurchase(order, eventTime, token, fetchImpl = fetch) {
  const pid = pixelId();
  const apiVersion = /^v\d+\.\d+$/.test(process.env.META_GRAPH_API_VERSION || '')
    ? process.env.META_GRAPH_API_VERSION
    : 'v25.0';
  const response = await fetchImpl(`https://graph.facebook.com/${apiVersion}/${pid}/events`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      data: [{
        event_name: 'Purchase',
        event_id: order._id, // 5-digit note; browser pixel uses same eventID (dedup)
        event_time: eventTime,
        action_source: 'website',
        event_source_url: order.sourceUrl,
        user_data: order.userData || {},
        custom_data: { currency: 'INR', value: order.amount, order_id: order._id },
      }],
    }),
    signal: AbortSignal.timeout(5_000),
  });
  const result = await response.json().catch(() => null);
  if (response.ok && result && result.events_received === 1) return pid;
  if ((result && result.events_received === 0) || (definiteRejection(response.status) && result && result.error && result.events_received == null)) {
    throw new MetaPurchaseRejected(`Meta Purchase rejected (HTTP ${response.status}, code ${(result.error && result.error.code) ?? 'unknown'})`);
  }
  throw new Error('Meta response did not confirm delivery');
}

function storedAcceptance(purchase, fallback) {
  if (!purchase) return null;
  return purchase.lastAcceptedAt || purchase.sentAt || (purchase.state === 'sent' ? fallback : null);
}

// Backfill: SKMeesho orders already paid in last 7 days with no queue doc.
async function backfillPaidOrders(orders, now) {
  const db = await mongoDb();
  const paid = await db.collection('store_orders').find({
    site: SITE,
    status: 'paid',
    createdAt: { $gte: new Date(now.getTime() - retentionDays * day) },
  }).limit(50).toArray();
  let created = 0;
  for (const order of paid) {
    const existing = await orders.findOne({ _id: order.txnid }, { projection: { _id: 1 } });
    if (existing) continue;
    const phone = String((order.address && order.address.phone) || '').replace(/\D/g, '');
    const userData = {};
    if (phone.length === 10) userData.ph = [hash(`91${phone}`)];
    try {
      await orders.insertOne({
        _id: order.txnid,
        amount: order.amount,
        site: SITE,
        state: 'pending',
        attemptCount: 0,
        userData,
        sourceUrl: confirmationUrl({ headers: {} }),
        createdAt: order.createdAt,
        nextCheckAt: now,
        expiresAt: new Date(new Date(order.createdAt).getTime() + retentionDays * day),
        backfilled: true,
      });
      created++;
    } catch (error) {
      if (error.code !== 11000) throw error;
    }
  }
  return created;
}

async function reportPendingPurchases(token, options = {}) {
  const orders = await purchaseOrders();
  const transactions = await transactionsCollection();
  const db = await mongoDb();
  const deadline = Date.now() + (options.timeLimitMs ?? 20_000);
  const maxOrders = options.maxOrders ?? 50;
  const summary = { sent: 0, deduplicated: 0, pending: 0, failed: 0, deliveryUnknown: 0, expired: 0, backfilled: 0 };

  if (!options.onlyOrderId) {
    try { summary.backfilled = await backfillPaidOrders(orders, new Date()); } catch (e) {
      console.warn('SKMeesho purchase backfill skipped', e.name);
    }
  }

  async function verifyCheckout(order) {
    const checkout = await db.collection('store_orders').findOne({
      txnid: order._id, amount: order.amount, site: SITE, status: { $in: ['pending', 'paid'] },
    });
    if (!checkout) return { status: 'pending' };
    return settleCheckoutPayment(checkout, {
      check: (txnid, amount, _ignored, createdAt) => checkMongoPayment(txnid, amount, transactions, createdAt),
      loadOrders: () => db.collection('store_orders'),
    });
  }

  let processed = 0;
  while (Date.now() < deadline && processed < maxOrders) {
    const now = new Date();
    const leaseUntil = new Date(now.getTime() + dispatchLeaseMs);
    const filter = {
      state: { $nin: terminalStates },
      sentAt: null,
      expiresAt: { $gt: now },
      ...(options.onlyOrderId
        ? { _id: options.onlyOrderId }
        : { nextCheckAt: { $lte: now } }),
    };
    const order = await orders.findOneAndUpdate(
      filter,
      { $set: { nextCheckAt: leaseUntil, state: 'processing', lastAttemptAt: now }, $inc: { attemptCount: 1 } },
      { sort: { nextCheckAt: 1 }, returnDocument: 'after', includeResultMetadata: false }
    );
    if (!order) break;
    processed++;
    const lease = { _id: order._id, nextCheckAt: leaseUntil };
    let payment;
    let dispatchStarted = false;
    try {
      payment = await verifyCheckout(order);
      if (payment.status !== 'success') {
        await orders.updateOne(lease, { $set: { state: 'pending', lastCheckedAt: now } });
        summary.pending++;
        continue;
      }
      const eventTime = order.eventTime || payment.eventTime;
      const transactionId = payment.transactionId;
      await orders.updateOne(lease, { $set: { eventTime, transactionId, lastCheckedAt: now } });

      const received = storedAcceptance(payment.metaPurchase, now);
      if (received) {
        await orders.updateOne(lease, {
          $set: { state: 'sent', sentAt: received, deduplicatedAt: now },
          $unset: { nextCheckAt: '', userData: '', lastError: '', failedAt: '' },
        });
        summary.deduplicated++;
        continue;
      }
      const mp = payment.metaPurchase;
      if (mp && ['processing', 'delivery_unknown'].includes(mp.state)) {
        const active = mp.state === 'processing' && new Date(mp.lastAttemptAt).getTime() > now.getTime() - dispatchLeaseMs;
        if (active) {
          await orders.updateOne(lease, { $set: { state: 'pending' } });
          summary.pending++;
        } else {
          const error = 'Meta delivery could not be confirmed. Review before replaying.';
          await orders.updateOne(lease, { $set: { state: 'delivery_unknown', lastError: error, failedAt: now }, $unset: { nextCheckAt: '' } });
          await markMetaPurchaseDeliveryUnknown(transactionId, { eventId: order._id, error, failedAt: now }, transactions);
          summary.deliveryUnknown++;
        }
        continue;
      }
      if (!Number.isSafeInteger(eventTime) || eventTime <= 0 || eventTime * 1000 > now.getTime()) {
        throw new Error('Verified payment time is unavailable');
      }
      if (now.getTime() - eventTime * 1000 > retentionDays * day) {
        await orders.updateOne(lease, { $set: { state: 'expired' }, $unset: { nextCheckAt: '', userData: '' } });
        summary.expired++;
        continue;
      }
      const processing = await markMetaPurchaseProcessing(transactionId, { eventId: order._id, amount: order.amount, eventTime, now }, transactions);
      if (!processing) {
        await orders.updateOne(lease, { $set: { state: 'pending' } });
        summary.pending++;
        continue;
      }
      dispatchStarted = true;
      const pid = await sendPurchase(order, eventTime, token);
      const acceptedAt = new Date();
      const acks = await Promise.allSettled([
        markMetaPurchaseSent(transactionId, { eventId: order._id, amount: order.amount, eventTime, acceptedAt, pixelId: pid }, transactions),
        orders.updateOne(lease, {
          $set: { state: 'sent', sentAt: acceptedAt, sentToPixelId: pid },
          $unset: { nextCheckAt: '', userData: '', lastError: '', failedAt: '' },
        }),
      ]);
      const recorded = acks.filter((r) => r.status === 'fulfilled' && r.value && r.value.matchedCount).length;
      if (!recorded) throw new Error('Meta accepted Purchase but the acknowledgement could not be saved');
      summary.sent++;
    } catch (error) {
      if (dispatchStarted && !(error instanceof MetaPurchaseRejected) && payment && payment.transactionId) {
        const errText = 'Meta delivery could not be confirmed. Review before replaying.';
        await orders.updateOne(lease, { $set: { state: 'delivery_unknown', lastError: errText, failedAt: new Date() }, $unset: { nextCheckAt: '' } });
        await markMetaPurchaseDeliveryUnknown(payment.transactionId, { eventId: order._id, error: errText, failedAt: new Date() }, transactions).catch(() => {});
        summary.deliveryUnknown++;
        continue;
      }
      console.error('SKMeesho purchase reporting failed', { orderId: order._id, error: error.message });
      await orders.updateOne(lease, {
        $set: { state: 'failed', lastError: String(error.message).slice(0, 500), failedAt: new Date() },
      });
      if (dispatchStarted && payment && payment.transactionId) {
        await markMetaPurchaseFailed(payment.transactionId, {
          eventId: order._id, error: error.message, failedAt: new Date(), nextRetryAt: leaseUntil,
        }, transactions).catch(() => {});
      }
      summary.failed++;
    }
  }
  return summary;
}

// Piggyback: throttled reporter run from initiate/verify so Purchase fires
// even without cron, as long as the site gets traffic. Best-effort only.
let lastPiggybackAt = 0;
async function maybeReportPurchases(onlyOrderId) {
  const token = String(process.env.META_CAPI_ACCESS_TOKEN || '').trim();
  if (!token || !metaPurchaseConfigured()) return null;
  const now = Date.now();
  if (!onlyOrderId && now - lastPiggybackAt < 30_000) return null;
  lastPiggybackAt = now;
  try {
    return await reportPendingPurchases(token, { onlyOrderId, maxOrders: onlyOrderId ? 1 : 25, timeLimitMs: 8_000 });
  } catch (error) {
    console.warn('SKMeesho piggyback purchase report skipped', error.name);
    return null;
  }
}

module.exports = {
  QUEUE_COLLECTION,
  SITE,
  pixelId,
  metaPurchaseConfigured,
  confirmationUrl,
  recordPurchaseOrder,
  reportPendingPurchases,
  maybeReportPurchases,
};
