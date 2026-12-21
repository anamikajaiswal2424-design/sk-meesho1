function paymentVerificationQuery(body = {}) {
  const orderId = typeof body.orderId === 'string' ? body.orderId.trim() : '';
  const comment = String(body.comment || body.remark || orderId).trim();
  const amount = Number(body.expectedAmount);
  if (!orderId || orderId.length > 160 || comment.toLowerCase() !== orderId.toLowerCase()) throw new Error('The payment comment must match this website order ID.');
  if (!Number.isFinite(amount) || amount <= 0 || !Number.isSafeInteger(Math.round(amount * 100)) || Math.abs(amount * 100 - Math.round(amount * 100)) > 0.00001) throw new Error('A valid expected payment amount is required.');
  const literal = [...comment].map(char => '. * + ? ^ $ { } ( ) | [ ] \\'.split(' ').includes(char) ? '\\' + char : char).join('');
  const exact = new RegExp('^' + literal + '$', 'i');
  const claimId = orderId.toLowerCase();
  return {
    orderId, claimId, queryKey: comment,
    query: {
      status: { $regex: /^SUCCESS$/i },
      $and: [
        // Comment is authoritative; remark is only a fallback for older imports without comment.
        { $or: [ { comment: exact }, { $and: [{ $or: [{ comment: { $exists: false } }, { comment: null }, { comment: '' }] }, { remark: exact }] } ] },
        { $or: [{ verifiedOrderId: { $exists: false } }, { verifiedOrderId: null }, { verifiedOrderId: new RegExp('^' + literal + '$', 'i') }] },
      ],
      $expr: { $eq: [
        { $round: [{ $multiply: [{ $convert: { input: { $ifNull: ['$amount', { $ifNull: ['$totalAmount', '$value'] }] }, to: 'double', onError: -1, onNull: -1 } }, 100] }, 0] },
        Math.round(amount * 100),
      ] },
    },
  };
}

module.exports = { paymentVerificationQuery };
