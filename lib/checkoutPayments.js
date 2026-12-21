const { mongoDb } = require('./mongo');
const { checkMongoPayment } = require('./paymentDatabase');

async function checkoutOrderCollection() {
  return (await mongoDb()).collection('store_orders');
}

async function settleCheckoutPayment(order, {
  check = checkMongoPayment,
  loadOrders = checkoutOrderCollection,
  now = () => new Date(),
} = {}) {
  const pending = { status: 'pending' };
  if (order?._id == null || typeof order.txnid !== 'string' || !/^\d{5}$/.test(order.txnid) ||
      !['pending', 'paid'].includes(order.status) || !(new Date(order.createdAt).getTime() > 0)) {
    return pending;
  }

  const payment = await check(order.txnid, order.amount, undefined, order.createdAt);
  if (payment?.status !== 'success' || payment.transactionId == null ||
      !Number.isSafeInteger(payment.eventTime) || payment.eventTime <= 0) return pending;

  const orders = await loadOrders();
  const identity = { _id: order._id, txnid: order.txnid, amount: order.amount };
  const updatedAt = now();
  const verified = {
    status: 'paid',
    verifiedReceiptId: payment.transactionId,
    paymentEventTime: payment.eventTime,
    paidAt: updatedAt,
    updatedAt,
    utr: payment.utr || '',
  };

  if (order.status === 'pending') {
    const settled = await orders.updateOne({ ...identity, status: 'pending' }, { $set: verified });
    if (settled.matchedCount === 1 || settled.modifiedCount === 1) return payment;
  }

  const paidOrder = await orders.findOne({ ...identity, status: 'paid' });
  if (paidOrder?.status !== 'paid') return pending;
  if (paidOrder.verifiedReceiptId != null) {
    if (String(paidOrder.verifiedReceiptId) !== String(payment.transactionId)) return pending;
    if (Number.isSafeInteger(paidOrder.paymentEventTime) && paidOrder.paymentEventTime > 0) return payment;
  }

  // Older checkouts were marked paid before storing the verified receipt reference.
  const bound = await orders.updateOne(
    {
      ...identity,
      status: 'paid',
      verifiedReceiptId: paidOrder.verifiedReceiptId ?? null,
      paymentEventTime: paidOrder.paymentEventTime ?? null,
    },
    { $set: { ...verified, paidAt: paidOrder.paidAt ?? updatedAt, utr: payment.utr || paidOrder.utr || '' } },
  );
  if (bound.matchedCount === 1 || bound.modifiedCount === 1) return payment;

  const current = await orders.findOne({ ...identity, status: 'paid' });
  return current?.status === 'paid' && current.verifiedReceiptId != null &&
    String(current.verifiedReceiptId) === String(payment.transactionId) &&
    Number.isSafeInteger(current.paymentEventTime) && current.paymentEventTime > 0 ? payment : pending;
}

module.exports = { checkoutOrderCollection, settleCheckoutPayment };
