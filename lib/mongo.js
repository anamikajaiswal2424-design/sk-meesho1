const { MongoClient } = require('mongodb');
let pending;
async function mongoDb() {
  const url = process.env.MONGODB_URI;
  if (!url || !url.trim()) throw Object.assign(new Error('MongoDB verification is not configured'), { code: 'MONGODB_NOT_CONFIGURED' });
  if (!pending) {
    const client = new MongoClient(url, { serverSelectionTimeoutMS: 5000, maxPoolSize: 5 });
    pending = client.connect().catch((err) => { pending = undefined; throw err; });
  }
  return (await pending).db('paytm_db');
}
module.exports = { mongoDb };
