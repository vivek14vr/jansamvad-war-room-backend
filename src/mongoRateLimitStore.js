import mongoose from 'mongoose';

export class MongoRateLimitStore {
  constructor(prefix) {
    this.prefix = prefix;
    this.windowMs = 15 * 60 * 1000;
    this.collection = null;
    this.ready = null;
    this.memory = new Map();
  }

  async init(options) {
    this.windowMs = options.windowMs;
    if (mongoose.connection.readyState !== 1) {
      this.ready = Promise.resolve();
      return;
    }
    this.ready = mongoose.connection.asPromise().then(async () => {
      this.collection = mongoose.connection.collection('rate_limit_buckets');
      await Promise.all([
        this.collection.createIndex({ key: 1 }, { unique: true }),
        this.collection.createIndex({ resetAt: 1 }, { expireAfterSeconds: 0 }),
      ]);
    });
    await this.ready;
  }

  async increment(key) {
    await this.ready;
    const scopedKey = this.prefix + ':' + key;
    if (!this.collection) {
      const now = Date.now();
      const current = this.memory.get(scopedKey);
      const bucket = current && current.resetAt > now
        ? { hits: current.hits + 1, resetAt: current.resetAt }
        : { hits: 1, resetAt: now + this.windowMs };
      this.memory.set(scopedKey, bucket);
      return { totalHits: bucket.hits, resetTime: new Date(bucket.resetAt) };
    }
    const now = new Date();
    const resetAt = new Date(Date.now() + this.windowMs);
    try {
      const result = await this.collection.findOneAndUpdate(
        { key: scopedKey },
        [{
          $set: {
            key: scopedKey,
            resetAt: { $cond: [{ $gt: ['$resetAt', now] }, '$resetAt', resetAt] },
            hits: { $cond: [{ $gt: ['$resetAt', now] }, { $add: [{ $ifNull: ['$hits', 0] }, 1] }, 1] },
          },
        }],
        { upsert: true, returnDocument: 'after' },
      );
      const bucket = result?.value || result;
      return { totalHits: bucket.hits, resetTime: bucket.resetAt };
    } catch (error) {
      if (error?.code !== 11000) throw error;
      const result = await this.collection.findOneAndUpdate(
        { key: scopedKey },
        { $inc: { hits: 1 } },
        { returnDocument: 'after' },
      );
      const bucket = result?.value || result;
      return { totalHits: bucket.hits, resetTime: bucket.resetAt };
    }
  }

  async decrement(key) {
    await this.ready;
    if (!this.collection) {
      const scopedKey = this.prefix + ':' + key;
      const bucket = this.memory.get(scopedKey);
      if (bucket && bucket.hits > 0) bucket.hits -= 1;
      return;
    }
    await this.collection.updateOne({ key: this.prefix + ':' + key, hits: { $gt: 0 } }, { $inc: { hits: -1 } });
  }

  async resetKey(key) {
    await this.ready;
    if (!this.collection) {
      this.memory.delete(this.prefix + ':' + key);
      return;
    }
    await this.collection.deleteOne({ key: this.prefix + ':' + key });
  }

  async resetAll() {
    await this.ready;
    if (!this.collection) {
      for (const key of this.memory.keys()) if (key.startsWith(this.prefix + ':')) this.memory.delete(key);
      return;
    }
    await this.collection.deleteMany({ key: { $regex: '^' + this.prefix + ':' } });
  }
}
