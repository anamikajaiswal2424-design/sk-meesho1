const { timingSafeEqual } = require('node:crypto');
const { reportPendingPurchases, metaPurchaseConfigured } = require('../lib/metaPurchases');

function authorized(req) {
  const secret = String(process.env.CRON_SECRET || '');
  if (!secret) return false;
  const candidates = [
    String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''),
    String(req.headers['x-cron-secret'] || ''),
    String((req.query && req.query.key) || ''),
  ];
  const expected = Buffer.from(secret);
  return candidates.some((candidate) => {
    const supplied = Buffer.from(candidate);
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  });
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  if (!authorized(req)) return res.status(401).json({ error: 'Unauthorized' });
  if (process.env.VERCEL_ENV === 'preview') return res.status(403).json({ error: 'Production job only' });
  const token = String(process.env.META_CAPI_ACCESS_TOKEN || '').trim();
  if (!token || !metaPurchaseConfigured()) {
    return res.status(200).json({ skipped: true, reason: 'Meta Purchase reporting is not configured' });
  }
  try {
    const result = await reportPendingPurchases(token, { timeLimitMs: 10_000 });
    console.info('SKMeesho Purchase processing completed', result);
    return res.status(result.failed ? 503 : 200).json(result);
  } catch (error) {
    console.error('report-purchases', (error && error.name) || 'Error');
    return res.status(503).json({ error: 'Purchase reporting is temporarily unavailable' });
  }
};
