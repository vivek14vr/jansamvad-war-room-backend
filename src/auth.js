import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { config } from './config.js';
import { Session } from './models/Session.js';
import { User } from './models/User.js';
import { ensureWorkspace, workspaceRole } from './workspace.js';
import { recordAuditEvent } from './audit.js';

const COOKIE_OPTIONS = {
  httpOnly: true,
  sameSite: config.isProduction ? 'none' : 'lax',
  secure: config.isProduction,
  path: '/',
};

const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');
const createOpaqueToken = () => crypto.randomBytes(48).toString('hex');

function issueAccessToken(user, sessionId) {
  return jwt.sign(
    { sub: user._id.toString(), sid: sessionId, email: user.email, role: user.role, type: 'access' },
    config.jwtAccessSecret,
    { expiresIn: config.accessTokenTtl },
  );
}

function setSessionCookies(response, accessToken, sessionToken, refreshToken) {
  response.cookie('access_token', accessToken, { ...COOKIE_OPTIONS, maxAge: config.accessTokenMaxAgeMs });
  response.cookie('session_token', sessionToken, {
    ...COOKIE_OPTIONS,
    maxAge: config.sessionTtlDays * 24 * 60 * 60 * 1000,
  });
  response.cookie('refresh_token', refreshToken, {
    ...COOKIE_OPTIONS,
    maxAge: config.sessionTtlDays * 24 * 60 * 60 * 1000,
  });
}

export function clearAuthCookies(response) {
  ['access_token', 'session_token', 'refresh_token'].forEach((name) => response.clearCookie(name, COOKIE_OPTIONS));
}

export async function createAuthenticatedSession({ user, request, response }) {
  const sessionToken = createOpaqueToken();
  const refreshToken = createOpaqueToken();
  const expiresAt = new Date(Date.now() + config.sessionTtlDays * 24 * 60 * 60 * 1000);

  const session = await Session.create({
    userId: user._id,
    sessionTokenHash: hashToken(sessionToken),
    refreshTokenHash: hashToken(refreshToken),
    expiresAt,
    userAgent: request.get('user-agent') || '',
    ipAddress: request.ip,
  });
  const activeSessions = await Session.find({ userId: user._id, revokedAt: null, expiresAt: { $gt: new Date() } })
    .sort({ createdAt: -1 })
    .select('_id')
    .lean();
  const excessSessions = activeSessions.slice(5).map((entry) => entry._id);
  if (excessSessions.length) await Session.updateMany({ _id: { $in: excessSessions } }, { $set: { revokedAt: new Date() } });

  const accessToken = issueAccessToken(user, session._id.toString());
  setSessionCookies(response, accessToken, sessionToken, refreshToken);
  return { expiresAt };
}

export async function requireAuth(request, response, next) {
  const token = request.cookies.access_token;
  const sessionToken = request.cookies.session_token;
  if (!token || !sessionToken) return response.status(401).json({ message: 'Authentication required.' });

  let payload;
  try {
    payload = jwt.verify(token, config.jwtAccessSecret);
    if (payload.type !== 'access') throw new Error('Invalid token type');
  } catch {
    return response.status(401).json({ message: 'Your access token expired. Refresh the session and try again.' });
  }

  try {
    const user = await User.findById(payload.sub);
    if (!user) return response.status(401).json({ message: 'User no longer exists.' });
    const session = await Session.findOne({
      _id: payload.sid,
      userId: payload.sub,
      sessionTokenHash: hashToken(sessionToken),
      revokedAt: null,
      expiresAt: { $gt: new Date() },
    });
    if (!session) return response.status(401).json({ message: 'Your session is no longer active.' });
    request.auth = { user, payload };
    return next();
  } catch (error) {
    return next(error);
  }
}

export async function requireAdmin(request, response, next) {
  return requireAuth(request, response, async () => {
    try {
      if (await workspaceRole(request.auth.user) !== 'admin') return response.status(403).json({ message: 'Admin access is required.' });
      return next();
    } catch (error) {
      return next(error);
    }
  });
}

export async function register(request, response) {
  const { name, email, password } = request.body || {};
  if (typeof name !== 'string' || typeof email !== 'string' || typeof password !== 'string' || !name.trim() || !email.trim() || password.length < 8) {
    return response.status(400).json({ message: 'Name, email, and a password of at least 8 characters are required.' });
  }
  const normalizedEmail = email.toLowerCase().trim();
  if (await User.exists({ email: normalizedEmail })) {
    return response.status(409).json({ message: 'An account with this email already exists.' });
  }
  const passwordHash = await bcrypt.hash(password, 12);
  let user;
  try {
    user = await User.create({ name: name.trim(), email: normalizedEmail, passwordHash });
  } catch (error) {
    if (error?.code === 11000) return response.status(409).json({ message: 'An account with this email already exists.' });
    throw error;
  }
  let session;
  try {
    await ensureWorkspace(user);
    session = await createAuthenticatedSession({ user, request, response });
  } catch (error) {
    await Session.deleteMany({ userId: user._id }).catch(() => {});
    await User.deleteOne({ _id: user._id }).catch(() => {});
    throw error;
  }
  void recordAuditEvent({ request, user, workspaceId: user.workspaceId, action: 'auth.register', entityType: 'User', entityId: user._id });
  return response.status(201).json({ user: { id: user._id, name: user.name, email: user.email, role: user.role }, ...session });
}

export async function login(request, response) {
  const { email, password } = request.body || {};
  if (typeof email !== 'string' || typeof password !== 'string' || !email.trim() || !password) {
    return response.status(400).json({ message: 'Email and password are required.' });
  }
  const normalizedEmail = typeof email === 'string' ? email.toLowerCase().trim() : '';
  const user = await User.findOne({ email: normalizedEmail }).select('+passwordHash');
  if (!user || !(await bcrypt.compare(password || '', user.passwordHash))) {
    return response.status(401).json({ message: 'Email or password is incorrect.' });
  }
  await ensureWorkspace(user);
  const session = await createAuthenticatedSession({ user, request, response });
  void recordAuditEvent({ request, user, workspaceId: user.workspaceId, action: 'auth.login', entityType: 'User', entityId: user._id });
  return response.json({ user: { id: user._id, name: user.name, email: user.email, role: user.role }, ...session });
}

export async function refresh(request, response) {
  const refreshToken = request.cookies.refresh_token;
  const sessionToken = request.cookies.session_token;
  if (!refreshToken || !sessionToken) return response.status(401).json({ message: 'Refresh session not found.' });

  const currentSession = await Session.findOne({
    refreshTokenHash: hashToken(refreshToken),
    sessionTokenHash: hashToken(sessionToken),
    revokedAt: null,
    expiresAt: { $gt: new Date() },
  }).select('+refreshTokenHistory');

  if (!currentSession) {
    const replayedSession = await Session.findOne({
      $or: [
        { previousRefreshTokenHash: hashToken(refreshToken) },
        { 'refreshTokenHistory.hash': hashToken(refreshToken) },
      ],
      revokedAt: null,
    }).select('+previousRefreshTokenHash +refreshTokenHistory').populate('userId');
    if (replayedSession) {
      await Session.updateOne({ _id: replayedSession._id, revokedAt: null }, { $set: { revokedAt: new Date() } });
      void recordAuditEvent({ request, user: replayedSession.userId, action: 'auth.refresh_reuse', entityType: 'Session', entityId: replayedSession._id });
      return response.status(401).json({ message: 'Refresh token reuse detected. Please sign in again.' });
    }
    return response.status(401).json({ message: 'Refresh session is no longer valid.' });
  }

  const nextSessionToken = createOpaqueToken();
  const nextRefreshToken = createOpaqueToken();
  const rotatedAt = new Date();
  const refreshTokenHistory = [
    ...(currentSession.refreshTokenHistory || []),
    { hash: hashToken(refreshToken), rotatedAt },
  ].slice(-10);
  // The old token hashes are part of the update filter. Only one concurrent
  // refresh can win; a second request sees no matching active session.
  const session = await Session.findOneAndUpdate(
    {
      _id: currentSession._id,
      refreshTokenHash: hashToken(refreshToken),
      sessionTokenHash: hashToken(sessionToken),
      revokedAt: null,
      expiresAt: { $gt: new Date() },
    },
    { $set: { sessionTokenHash: hashToken(nextSessionToken), previousRefreshTokenHash: hashToken(refreshToken), refreshTokenHistory, refreshTokenHash: hashToken(nextRefreshToken), lastUsedAt: rotatedAt } },
    { new: true },
  ).populate('userId');
  if (!session?.userId) return response.status(401).json({ message: 'Refresh session was already rotated.' });
  const accessToken = issueAccessToken(session.userId, session._id.toString());
  setSessionCookies(response, accessToken, nextSessionToken, nextRefreshToken);
  return response.json({ expiresAt: session.expiresAt });
}

export async function logout(request, response) {
  const sessionToken = request.cookies.session_token;
  if (sessionToken) {
    const session = await Session.findOne({ sessionTokenHash: hashToken(sessionToken) }).populate('userId');
    if (session) {
      await Session.updateOne({ _id: session._id, revokedAt: null }, { $set: { revokedAt: new Date() } });
      void recordAuditEvent({ request, user: session.userId, action: 'auth.logout', entityType: 'Session', entityId: session._id });
    }
  }
  clearAuthCookies(response);
  return response.status(204).send();
}
