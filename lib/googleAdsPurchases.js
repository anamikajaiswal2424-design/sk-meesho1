const { paymentVerificationQuery } = require('./paymentVerification');
const { providerPaymentTimeMilliseconds } = require('./paymentDatabase');
const { eventPayload, submit, checkStatus, GoogleHttpError } = require('./googleAdsClient');
const MINUTE = 60_000;
const SITE = 'SKMeesho';

async function verifiedReceipt(db, order) {
  // Read the already settled receipt. No changes to payment or Meta fields.
  const { query, claimId } = paymentVerificationQuery({ orderId: order.txnid, expectedAmount: order.amount });
  const receipt = await db.collection('transactions').findOne({ ...query, _id: order.verifiedReceiptId, verifiedOrderId: claimId });
  if (!receipt) return false;
  const paid = providerPaymentTimeMilliseconds(receipt);
  const created = new Date(order.createdAt).getTime();
  return Number.isFinite(paid) && Number.isFinite(created) && paid >= created && paid < created + 24 * 60 * MINUTE &&
    Math.floor(paid / 1000) === order.paymentEventTime;
}

async function reportGooglePurchases(db, config, options = {}) {
  const orders = db.collection('store_orders');
  const send = options.submit || submit, statusOf = options.checkStatus || checkStatus;
  const verify = options.verifiedReceipt || (order => verifiedReceipt(db, order));
  const deadline = Date.now() + (options.timeLimitMs || 14_000);
  const summary = { submitted: 0, processed: 0, pending: 0, retry: 0, failed: 0 };
  for (let i = 0; i < (options.maxOrders || 25) && Date.now() < deadline; i++) {
    const now = new Date();
    const leaseUntil = new Date(now.getTime() + 2 * MINUTE);
    const order = await orders.findOneAndUpdate({
      site: SITE, status: 'paid', verifiedReceiptId: { $exists: true, $ne: null },
      'googleAdsPurchase.state': { $in: ['queued', 'retry', 'submitted'] },
      'googleAdsPurchase.nextCheckAt': { $lte: now },
    }, { $set: { 'googleAdsPurchase.nextCheckAt': leaseUntil, 'googleAdsPurchase.lastAttemptAt': now }, $inc: { 'googleAdsPurchase.attempts': 1 } },
    { sort: { 'googleAdsPurchase.nextCheckAt': 1 }, returnDocument: 'after', includeResultMetadata: false });
    if (!order) break;
    const lease = { _id: order._id, 'googleAdsPurchase.nextCheckAt': leaseUntil };
    const a = order.googleAdsPurchase;
    const write = async (state, fields = {}, unset = []) => {
      const set = { 'googleAdsPurchase.state': state };
      for (const [key, value] of Object.entries(fields)) set['googleAdsPurchase.' + key] = value;
      const update = { $set: set };
      if (unset.length) update.$unset = Object.fromEntries(unset.map(key => ['googleAdsPurchase.' + key, '']));
      return orders.updateOne(lease, update);
    };
    const later = minutes => new Date(Date.now() + minutes * MINUTE);
    try {
      if (a.requestId) {
        const result = await statusOf(config, a.requestId);
        if (result.status === 'SUCCESS') {
          await write('processed', { processedAt: new Date() }, ['clickId', 'nextCheckAt', 'lastError']);
          summary.processed++;
        } else if (['FAILED', 'PARTIAL_SUCCESS'].includes(result.status)) {
          // Google may reject an identifier or unmatched click. Retry only
          // explicitly temporary processing errors; retain other diagnostics.
          const temporary = result.reasons.length && result.reasons.every(x => /TEMPORARY|INTERNAL|TOO_RECENT|UNAVAILABLE/.test(x));
          const error = result.reasons.join(',') || result.status;
          if (temporary) {
            await write('retry', { lastError: error, nextCheckAt: later(30) }, ['requestId']);
            summary.retry++;
          } else {
            await write('failed', { lastError: error, failedAt: new Date() }, ['nextCheckAt', 'clickId']);
            summary.failed++;
          }
        } else {
          await write('submitted', { nextCheckAt: later(30) });
          summary.pending++;
        }
        continue;
      }
      const payload = eventPayload(order, config);
      if (!payload) {
        await write('failed', { lastError: 'Missing or expired verified click/payment data', failedAt: now }, ['nextCheckAt', 'clickId']);
        summary.failed++;
        continue;
      }
      if (!(await verify(order))) {
        await write('retry', { lastError: 'Verified receipt unavailable', nextCheckAt: later(5) });
        summary.retry++;
        continue;
      }
      const requestId = await send(config, payload);
      await write('submitted', { requestId, submittedAt: new Date(), nextCheckAt: later(30) }, ['lastError']);
      summary.submitted++;
    } catch (error) {
      // No secret, click identifier or customer data in logs. Repeated uploads
      // use the exact same transaction ID and unchanged value for deduplication.
      const code = error instanceof GoogleHttpError ? 'HTTP ' + error.status : 'Request or database error';
      if (error instanceof GoogleHttpError && error.status === 400 && !a.requestId) {
        await write('failed', { lastError: code, failedAt: new Date() }, ['nextCheckAt']);
        summary.failed++;
      } else {
        await write(a.requestId ? 'submitted' : 'retry', { lastError: code, nextCheckAt: later(Math.min(60, 2 ** Math.min(a.attempts || 1, 6))) });
        summary.retry++;
      }
    }
  }
  return summary;
}

module.exports = { reportGooglePurchases, verifiedReceipt };
