import test from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { config } from '../src/config.js';
import { User } from '../src/models/User.js';
import { Workspace } from '../src/models/Workspace.js';
import { WorkspaceMember } from '../src/models/WorkspaceMember.js';
import { Session } from '../src/models/Session.js';
import { AuditEvent } from '../src/models/AuditEvent.js';

const integrationEnabled = process.env.RUN_INTEGRATION === '1';
const baseUrl = process.env.TEST_API_URL || 'http://127.0.0.1:4000';

function cookieHeader(response) {
  const cookies = response.headers.getSetCookie?.() || response.headers.get('set-cookie')?.split(/,(?=[^;]+=)/) || [];
  return cookies.map((cookie) => cookie.split(';', 1)[0]).join('; ');
}

test('auth lifecycle rotates and revokes refresh sessions', { skip: !integrationEnabled }, async () => {
  const email = 'integration-' + Date.now() + '-' + Math.random().toString(16).slice(2) + '@example.test';
  const password = 'integration-password-123';
  let userId;
  let workspaceId;

  try {
    const user = await User.create({ name: 'Integration Test', email, passwordHash: await bcrypt.hash(password, 4), role: 'admin' });
    userId = user._id;
    const loginResponse = await fetch(baseUrl + '/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    assert.equal(loginResponse.status, 200);

    const initialCookies = cookieHeader(loginResponse);
    assert.ok(initialCookies.includes('refresh_token='));

    const meResponse = await fetch(baseUrl + '/api/auth/me', { headers: { cookie: initialCookies } });
    assert.equal(meResponse.status, 200);

    const refreshResponse = await fetch(baseUrl + '/api/auth/refresh', {
      method: 'POST',
      headers: { cookie: initialCookies },
    });
    assert.equal(refreshResponse.status, 200);
    const rotatedCookies = cookieHeader(refreshResponse);
    assert.ok(rotatedCookies.includes('refresh_token='));

    const replayResponse = await fetch(baseUrl + '/api/auth/refresh', {
      method: 'POST',
      headers: { cookie: initialCookies },
    });
    assert.equal(replayResponse.status, 401);
    assert.match(await replayResponse.text(), /reuse detected/i);

    const revokedMeResponse = await fetch(baseUrl + '/api/auth/me', { headers: { cookie: rotatedCookies } });
    assert.equal(revokedMeResponse.status, 401);

    await mongoose.connect(config.mongoUri, { serverSelectionTimeoutMS: 5000 });
    const persistedUser = await User.findById(userId).lean();
    workspaceId = persistedUser?.workspaceId;
    assert.ok(persistedUser);
  } finally {
    if (mongoose.connection.readyState !== 1) await mongoose.connect(config.mongoUri, { serverSelectionTimeoutMS: 5000 });
    if (!userId) {
      const partialUser = await User.findOne({ email }).lean();
      userId = partialUser?._id;
      workspaceId = partialUser?.workspaceId;
    } else if (!workspaceId) {
      workspaceId = (await User.findById(userId).lean())?.workspaceId;
    }
    if (userId) {
      await Promise.all([
        Session.deleteMany({ userId }),
        AuditEvent.deleteMany({ actorId: userId }),
        WorkspaceMember.deleteMany({ userId }),
        User.deleteOne({ _id: userId }),
      ]);
    }
    if (workspaceId) await Workspace.deleteOne({ _id: workspaceId });
    await mongoose.disconnect();
  }
});
