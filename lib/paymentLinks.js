// Replicates the PhonePe native COLLECT, Paytm cash_wallet and UPI QR links from the supplied ZIP.
// All links carry the same unique 5-digit payment comment/order note.
// The Paytm link signature below was supplied by the original payment script.
const PAYTM_SIGN = 'AAuN7izDWN5cb8A5scnUiNME+LkZqI2DWgkXlN1McoP6WZABa/KkFTiLvuPRP6/nWK8BPg/rPhb+u4QMrUEX10UsANTDbJaALcSM9b8Wk218X+55T/zOzb7xoiB+BcX8yYuYayELImXJHIgL/c7nkAnHrwUCmbM97nRbCVVRvU0ku3Tr';
function buildUpiUrl(amount, orderId, upiId, merchantName) {
  const q=new URLSearchParams({pa:upiId,am:String(amount),pn:merchantName,tn:orderId,tr:orderId,cu:'INR'});
  return 'upi://pay?'+q.toString();
}
function buildQrCodeUrl(upiUrl, size=260) {
  return `https://api.qrserver.com/v1/create-qr-code/?data=${encodeURIComponent(upiUrl)}&size=${size}x${size}`;
}
function buildPaytmIntent(amount, orderId, upiId, merchantName) {
  const query=new URLSearchParams({pa:upiId,pn:merchantName,am:String(amount),cu:'INR',tn:orderId,tr:orderId,mc:'4722',sign:PAYTM_SIGN,featuretype:'money_transfer'});
  return 'paytmmp://cash_wallet?'+query.toString();
}
function buildPhonepeIntent(amount, orderId, upiId, merchantName) {
  const payload={contact:{type:'EXTERNAL_MERCHANT',name:merchantName,vpa:upiId},p2pPaymentCheckoutParams:{checkoutType:'COLLECT',initialAmount:Math.round(Number(amount)*100),note:{type:'text',message:orderId},supportedInstruments:-1}};
  return 'phonepe://native?data='+encodeURIComponent(Buffer.from(JSON.stringify(payload)).toString('base64'))+'&id=p2ppayment';
}

module.exports = { buildUpiUrl, buildQrCodeUrl, buildPaytmIntent, buildPhonepeIntent };
