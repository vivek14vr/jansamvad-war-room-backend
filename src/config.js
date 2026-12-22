import dotenv from 'dotenv';

dotenv.config();

const required = ['JWT_ACCESS_SECRET'];
if (process.env.NODE_ENV === 'production') required.push('MONGO_URI', 'ADMIN_EMAIL', 'ADMIN_PASSWORD');
const missing = required.filter((key) => !process.env[key]);

if (missing.length) {
  console.warn(`Missing environment variables: ${missing.join(', ')}. Copy .env.example to .env before using auth.`);
  if (process.env.NODE_ENV === 'production') {
    throw new Error(`Missing production environment variables: ${missing.join(', ')}`);
  }
}

if (!process.env.MONGO_URI) {
  console.warn('MONGO_URI is not configured. The server will start, but database-backed routes will remain unavailable.');
}

function durationToMs(value, fallback) {
  const match = String(value || '').trim().match(/^(\d+)\s*(s|m|h|d)?$/i);
  if (!match) return fallback;
  const amount = Number(match[1]);
  const multiplier = { s: 1000, m: 60 * 1000, h: 60 * 60 * 1000, d: 24 * 60 * 60 * 1000 }[match[2]?.toLowerCase() || 's'];
  return amount * multiplier;
}

export const config = {
  port: Number(process.env.PORT || 4000),
  mongoUri: process.env.MONGO_URI || null,
  frontendUrl: process.env.FRONTEND_URL || 'http://localhost:5173',
  jwtAccessSecret: process.env.JWT_ACCESS_SECRET || 'dev-only-change-me',
  accessTokenTtl: process.env.ACCESS_TOKEN_TTL || '15m',
  accessTokenMaxAgeMs: durationToMs(process.env.ACCESS_TOKEN_TTL || '15m', 15 * 60 * 1000),
  sessionTtlDays: Number(process.env.SESSION_TTL_DAYS || 30),
  isProduction: process.env.NODE_ENV === 'production',
};
