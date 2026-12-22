import mongoose from 'mongoose';

const refreshTokenHistorySchema = new mongoose.Schema(
  {
    hash: { type: String, required: true },
    rotatedAt: { type: Date, required: true, default: Date.now },
  },
  { _id: false },
);

const sessionSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    sessionTokenHash: { type: String, required: true, unique: true, index: true },
    refreshTokenHash: { type: String, required: true, unique: true, index: true },
    previousRefreshTokenHash: { type: String, default: null, select: false, index: true },
    refreshTokenHistory: { type: [refreshTokenHistorySchema], default: [], select: false },
    expiresAt: { type: Date, required: true },
    lastUsedAt: { type: Date, default: Date.now },
    revokedAt: { type: Date, default: null },
    userAgent: { type: String, default: '' },
    ipAddress: { type: String, default: '' },
  },
  { timestamps: true },
);

sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
sessionSchema.index({ userId: 1, revokedAt: 1, expiresAt: 1 });
sessionSchema.index({ 'refreshTokenHistory.hash': 1 });

export const Session = mongoose.model('Session', sessionSchema);
