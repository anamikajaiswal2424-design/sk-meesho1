const { timingSafeEqual } = require('node:crypto');
const { mongoDb } = require('../lib/mongo');
const { configuration } = require('../lib/googleAdsClient');
const { reportGooglePurchases } = require('../lib/googleAdsPurchases');

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  const expected = Buffer.from(String(process.env.CRON_SECRET || ''));
  const supplied = Buffer.from(String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
  if (!expected.length || expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return res.status(401).json({ error: 'Unauthorized' });
  if (process.env.VERCEL_ENV !== 'production') return res.status(403).json({ error: 'Production job only' });
  try {
    const config = configuration();
    if (!config) return res.status(200).json({ skipped: true, reason: 'Google Ads reporting disabled' });
    const result = await reportGooglePurchases(await mongoDb(), config);
    console.info('SKMeesho Google Ads Purchase reporting', result);
    return res.status(200).json(result);
  } catch (error) {
    console.error('Google Ads reporting skipped', error.name);
    return res.status(503).json({ error: 'Google Ads reporting unavailable' });
  }
};
