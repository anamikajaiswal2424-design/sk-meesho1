const { createHash, timingSafeEqual } = require('node:crypto');
const { mongoDb } = require('../lib/mongo');
const { settleCheckoutPayment } = require('../lib/checkoutPayments');
const { maybeReportPurchases, SITE } = require('../lib/metaPurchases');

async function validateOrder(db, txnid, paymentToken) {
  if (typeof txnid !== 'string' || !/^\d{5}$/.test(txnid)) return null;
  if (typeof paymentToken !== 'string' || !/^[0-9a-f]{64}$/.test(paymentToken)) return null;
  const order = await db.collection('store_orders').findOne({ txnid, site: SITE });
  if (!order || typeof order.tokenHash !== 'string' || order.tokenHash.length !== 64) return null;
  const supplied = createHash('sha256').update(paymentToken).digest();
  const expected = Buffer.from(order.tokenHash, 'hex');
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return null;
  return order;
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ success: false, error: 'Method not allowed' });
  if (!(process.env.MONGODB_URI || '').trim()) {
    return res.status(503).json({ success: false, status: 'pending', code: 'PAYMENT_DB_NOT_CONFIGURED', error: 'Payment verification is not configured. Do not pay again; contact support.' });
  }
  try {
    const db = await mongoDb();
    const body = req.body || {};
    const order = await validateOrder(db, body.txnid, body.paymentToken || body.token);
    if (!order) return res.status(403).json({ success: false, error: 'Payment reference not recognized' });
    if (order.status === 'paid') {
      maybeReportPurchases(order.txnid).catch(() => {});
      return res.status(200).json({ success: true, status: 'paid', txnid: order.txnid, amount: order.amount, eventId: order.txnid, utr: order.utr || '' });
    }
    if (Date.now() > new Date(order.expiresAt).getTime()) {
      return res.status(200).json({ success: true, status: 'pending', code: 'ORDER_EXPIRED', error: 'Payment reference has expired. Contact support if you have already paid.' });
    }
    // Paid only on listener SUCCESS + exact 5-digit note + exact amount.
    const result = await settleCheckoutPayment(order, { loadOrders: () => db.collection('store_orders') });
    if (result.status === 'success') {
      // Fire Meta Purchase server-side right away; do not wait for done page.
      await maybeReportPurchases(order.txnid).catch(() => {});
      return res.status(200).json({ success: true, status: 'paid', txnid: order.txnid, amount: order.amount, eventId: order.txnid, utr: result.utr || '' });
    }
    maybeReportPurchases().catch(() => {});
    return res.status(200).json({ success: true, status: 'pending', txnid: order.txnid, amount: order.amount });
  } catch (error) {
    console.error('verify-payment', error.name, error.code || '');
    return res.status(503).json({ success: false, status: 'pending', error: 'Payment verification is temporarily unavailable. Do not pay again.' });
  }
};
