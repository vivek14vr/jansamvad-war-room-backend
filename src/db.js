import mongoose from 'mongoose';
import { config } from './config.js';

export async function connectDatabase() {
  mongoose.connection.on('connected', () => console.log('MongoDB connected'));
  mongoose.connection.on('error', (error) => console.error('MongoDB error:', error.message));
  await mongoose.connect(config.mongoUri, {
    serverSelectionTimeoutMS: Number(process.env.MONGO_SERVER_SELECTION_TIMEOUT_MS || 5000),
    maxPoolSize: Number(process.env.MONGO_MAX_POOL_SIZE || 20),
    minPoolSize: Number(process.env.MONGO_MIN_POOL_SIZE || 0),
  });
}

export function isDatabaseReady() {
  return mongoose.connection.readyState === 1;
}
