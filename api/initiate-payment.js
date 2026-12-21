const { randomBytes, createHash } = require('node:crypto');
const products = require('../products.json');
const { mongoDb } = require('../lib/mongo');
const { reservePaymentOrderId, ensurePaymentIndexes } = require('../lib/paymentDatabase');
const { buildUpiUrl, buildQrCodeUrl, buildPaytmIntent, buildPhonepeIntent } = require('../lib/paymentLinks');
const { recordPurchaseOrder, maybeReportPurchases, SITE } = require('../lib/metaPurchases');

const { captureGoogleAds } = require('../lib/googleAdsAttribution');

function sanitizeCustomer(raw) {
  const customer = {};
  if (raw && typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value === 'string' || typeof value === 'number') {
        customer[String(key).slice(0, 40)] = String(value).slice(0, 300);
      }
    }
  }
  const phone = String(customer.mobile || customer.phone || '').replace(/\D/g, '').slice(-10);
  customer.phone = phone;
  customer.mobile = phone;
  if (!customer.name) customer.name = customer.fullName || 'Customer';
  return customer;
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ success: false, error: 'Method not allowed' });
  // Fail closed until payment is explicitly enabled and configured.
  if (process.env.PAYMENT_ENABLED !== 'true') {
    return res.status(503).json({ success: false, code: 'PAYMENTS_DISABLED', error: 'Online payment is not enabled yet. Please contact store support.' });
  }
  const upiId = (process.env.PAYTM_UPI_ID || '').trim();
  if (!upiId || !/^[-\w.]+@[\w.-]+$/.test(upiId)) {
    return res.status(503).json({ success: false, code: 'UPI_NOT_CONFIGURED', error: 'Payment receiver is not configured. Please contact support.' });
  }
  if (!(process.env.MONGODB_URI || '').trim()) {
    return res.status(503).json({ success: false, code: 'PAYMENT_DB_NOT_CONFIGURED', error: 'Secure payment verification is not configured. Please contact support.' });
  }

  const cart = Array.isArray(req.body && req.body.items) ? req.body.items : [];
  if (!cart.length) return res.status(400).json({ success: false, error: 'Your cart is empty.' });
  const quantities = new Map();
  for (const item of cart) {
    const id = Number(item && item.id);
    const qty = Number(item && item.qty);
    if (!Number.isInteger(id) || !Number.isInteger(qty) || qty < 1 || qty > 10) {
      return res.status(400).json({ success: false, error: 'Invalid cart.' });
    }
    quantities.set(id, Math.min(10, (quantities.get(id) || 0) + qty));
  }
  // Server-side pricing only; browser amount is never trusted.
  let amount = 0;
  const lines = [];
  for (const [id, qty] of quantities) {
    const product = products.find((entry) => entry.id === id);
    if (!product) return res.status(400).json({ success: false, error: 'A cart item is unavailable.' });
    amount += product.price * qty;
    lines.push({ id: product.id, name: product.name, price: product.price, qty });
  }

  const customer = sanitizeCustomer((req.body && (req.body.customer || req.body.address)) || {});
  if (!/^\d{10}$/.test(customer.phone)) {
    return res.status(400).json({ success: false, error: 'Please enter a valid 10-digit mobile number.' });
  }

  try {
    const db = await mongoDb();
    await ensurePaymentIndexes(db);
    const recentOrders = await db.collection('store_orders').countDocuments(
      { site: SITE, 'address.phone': customer.phone, createdAt: { $gte: new Date(Date.now() - 60 * 60 * 1000) } },
      { limit: 6 }
    );
    if (recentOrders >= 6) return res.status(429).json({ success: false, error: 'Too many checkout attempts. Please contact support.' });

    const txnid = await reservePaymentOrderId(db);
    const paymentToken = randomBytes(32).toString('hex');
    const tokenHash = createHash('sha256').update(paymentToken).digest('hex');
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 24 * 60 * 60 * 1000);
    const googleAdsPurchase = captureGoogleAds(req);
    await db.collection('store_orders').insertOne({
      txnid,
      tokenHash,
      site: SITE,
      amount,
      subtotal: amount,
      cart: lines,
      address: customer,
      status: 'pending',
      ...(googleAdsPurchase ? { googleAdsPurchase } : {}),
      createdAt: now,
      expiresAt,
      updatedAt: now,
    });
    // Queue the Meta Purchase now; reporter sends it on verified SUCCESS.
    // A queue failure must not block a payable order.
    try {
      await recordPurchaseOrder(txnid, amount, req, customer);
    } catch (error) {
      console.error('SKMeesho purchase queue failed', error.name);
    }
    // Piggyback: report older pending purchases (throttled, best-effort).
    maybeReportPurchases().catch(() => {});

    const merchantName = (process.env.PAYTM_MERCHANT_NAME || '').trim() || 'SKMeesho';
    const phonepeName = (process.env.PHONEPE_MERCHANT_NAME || '').trim() || merchantName;
    const upiUrl = buildUpiUrl(amount, txnid, upiId, merchantName);
    return res.status(200).json({
      success: true,
      txnid,
      note: txnid,
      paymentToken,
      token: paymentToken,
      amount,
      initiatedAt: now.getTime(),
      expiresAt: expiresAt.getTime(),
      upiUrl,
      qrCodeUrl: buildQrCodeUrl(upiUrl),
      paytmIntent: buildPaytmIntent(amount, txnid, upiId, merchantName),
      phonepeIntent: buildPhonepeIntent(amount, txnid, upiId, phonepeName),
    });
  } catch (error) {
    console.error('initiate-payment', error.name, error.code || '');
    return res.status(503).json({ success: false, error: 'Payment could not be initialized. Please try again.' });
  }
};
