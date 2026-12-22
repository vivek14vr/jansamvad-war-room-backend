import mongoose from 'mongoose';
import { config } from './config.js';
import { connectDatabase } from './db.js';
import { seedAdminFromEnvironment } from './adminSeed.js';

if (!config.mongoUri) throw new Error('MONGO_URI is required to seed an admin user.');

try {
  await connectDatabase();
  const result = await seedAdminFromEnvironment();
  console.log(`${result.created ? 'Created' : 'Verified'} admin user: ${result.email}`);
  console.log(`Workspace: ${result.workspace}`);
  if (!result.created && !result.passwordReset) console.log('Existing password was preserved. Set ADMIN_RESET_PASSWORD=true to replace it.');
} finally {
  await mongoose.disconnect();
}
