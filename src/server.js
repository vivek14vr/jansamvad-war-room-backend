import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { config } from './config.js';
import { connectDatabase, isDatabaseReady } from './db.js';
import { User } from './models/User.js';
import { Report } from './models/Report.js';
import { Submission } from './models/Submission.js';
import { Survey } from './models/Survey.js';
import { login, logout, refresh, requireAdmin, requireAuth } from './auth.js';
import { seedAdminFromEnvironment } from './adminSeed.js';
import { createSubmission, findPublicSurvey, normalizeSurveyFields, publicSurvey, validateAnswers } from './survey.js';
import { ensureWorkspace, workspaceMembers } from './workspace.js';
import { MongoRateLimitStore } from './mongoRateLimitStore.js';
import { AuditEvent } from './models/AuditEvent.js';
import { recordAuditEvent } from './audit.js';
import mongoose from 'mongoose';
import crypto from 'node:crypto';

const app = express();
const asyncHandler = (handler) => (request, response, next) => Promise.resolve(handler(request, response, next)).catch(next);
app.use((request, response, next) => {
  const supplied = request.get('x-request-id');
  const requestId = supplied && /^[a-zA-Z0-9._:-]{1,100}$/.test(supplied) ? supplied : crypto.randomUUID();
  request.requestId = requestId;
  response.setHeader('x-request-id', requestId);
  next();
});
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { message: 'Too many authentication attempts. Try again in a few minutes.' },
  store: new MongoRateLimitStore('auth'),
});
const publicSubmissionLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { message: 'Too many submissions from this network. Please try again later.' },
  store: new MongoRateLimitStore('public-submissions'),
});
function invalidObjectId(value, label) {
  return !mongoose.isValidObjectId(value) ? `${label} is invalid.` : null;
}
function encodeSubmissionCursor(submission) {
  return Buffer.from(JSON.stringify({ submittedAt: submission.submittedAt.toISOString(), id: String(submission._id) })).toString('base64url');
}
function decodeSubmissionCursor(value) {
  try {
    const parsed = JSON.parse(Buffer.from(String(value), 'base64url').toString('utf8'));
    if (!mongoose.isValidObjectId(parsed.id) || Number.isNaN(new Date(parsed.submittedAt).getTime())) return null;
    return { submittedAt: new Date(parsed.submittedAt), id: new mongoose.Types.ObjectId(parsed.id) };
  } catch {
    return null;
  }
}
app.use(helmet({ crossOriginResourcePolicy: false }));
if (process.env.TRUST_PROXY === 'true') app.set('trust proxy', 1);
app.use(cors({ origin: config.frontendUrl, credentials: true }));
app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());

// Cookie-authenticated mutations must originate from the configured frontend.
// Requests without an Origin header remain usable for server-to-server tooling.
app.use('/api', (request, response, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(request.method) || !request.cookies.session_token) return next();
  const origin = request.get('origin');
  if (origin && origin !== config.frontendUrl) return response.status(403).json({ message: 'Request origin is not allowed.' });
  return next();
});
app.use('/api', (_request, response, next) => {
  if (!isDatabaseReady()) return response.status(503).json({ message: 'Database is not ready.' });
  return next();
});

app.get('/health', (_request, response) => {
  response.json({ ok: true, database: isDatabaseReady() ? 'connected' : 'disconnected' });
});
app.get('/readyz', (_request, response) => {
  const ready = isDatabaseReady();
  response.status(ready ? 200 : 503).json({ ok: ready, database: ready ? 'connected' : 'disconnected' });
});

app.post('/api/auth/register', (_request, response) => response.status(403).json({ message: 'Admin registration is disabled. Use the seeded administrator account.' }));
app.post('/api/auth/login', authLimiter, asyncHandler(login));
app.post('/api/auth/refresh', authLimiter, asyncHandler(refresh));
app.post('/api/auth/logout', asyncHandler(logout));
app.get('/api/auth/me', requireAuth, (request, response) => {
  const { user } = request.auth;
  response.json({ user: { id: user._id, name: user.name, email: user.email, role: user.role } });
});

app.get('/api/public/surveys/:slug', asyncHandler(async (request, response) => {
  const survey = await findPublicSurvey(request.params.slug);
  if (!survey) return response.status(404).json({ message: 'This survey is not available.' });
  response.json({ survey: publicSurvey(survey) });
}));

app.post('/api/public/surveys/:slug/submissions', publicSubmissionLimiter, asyncHandler(async (request, response) => {
  const survey = await findPublicSurvey(request.params.slug);
  if (!survey) return response.status(404).json({ message: 'This survey is not available.' });
  const validation = validateAnswers(survey, request.body?.answers);
  if (validation.error) return response.status(400).json({ message: validation.error });
  const result = await createSubmission({
    survey,
    answers: validation.answers,
    respondent: request.body?.respondent,
    idempotencyKey: request.get('idempotency-key'),
  });
  response.status(result.deduplicated ? 200 : 201).json({ submission: { referenceCode: result.submission.referenceCode, submittedAt: result.submission.submittedAt }, deduplicated: result.deduplicated });
}));

app.get('/api/admin/surveys', requireAdmin, asyncHandler(async (request, response) => {
  const workspace = await ensureWorkspace(request.auth.user);
  const surveys = await Survey.find({ workspaceId: workspace._id }).sort({ updatedAt: -1 }).lean();
  const counts = await Submission.aggregate([
    { $match: { surveyId: { $in: surveys.map((survey) => survey._id) } } },
    { $group: { _id: '$surveyId', count: { $sum: 1 } } },
  ]);
  const countBySurvey = new Map(counts.map((entry) => [String(entry._id), entry.count]));
  const withCounts = surveys.map((survey) => ({
    ...publicSurvey(survey, countBySurvey.get(String(survey._id)) || 0),
    createdAt: survey.createdAt,
    updatedAt: survey.updatedAt,
  }));
  response.json({ surveys: withCounts });
}));

app.post('/api/admin/surveys', requireAdmin, asyncHandler(async (request, response) => {
  const { title, description = '', location = '', slug, fields = [], status = 'draft' } = request.body || {};
  if (typeof title !== 'string' || typeof description !== 'string' || typeof location !== 'string' || (slug !== undefined && typeof slug !== 'string')) {
    return response.status(400).json({ message: 'Title, description, location, and slug must be text values.' });
  }
  const normalizedTitle = title.trim();
  const normalizedDescription = description.trim();
  const normalizedLocation = location.trim();
  const normalizedSlug = String(slug || normalizedTitle || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
  if (!normalizedTitle || !normalizedSlug || !Array.isArray(fields) || !fields.length) return response.status(400).json({ message: 'Title, slug, and at least one question are required.' });
  if (!['draft', 'active'].includes(status)) return response.status(400).json({ message: 'Invalid survey status.' });
  if (await Survey.exists({ slug: normalizedSlug })) return response.status(409).json({ message: 'That survey link is already in use.' });
  const fieldValidation = normalizeSurveyFields(fields);
  if (fieldValidation.error) return response.status(400).json({ message: fieldValidation.error });
  const workspace = await ensureWorkspace(request.auth.user);
  let survey;
  try {
    survey = await Survey.create({ ownerId: request.auth.user._id, workspaceId: workspace._id, title: normalizedTitle, slug: normalizedSlug, description: normalizedDescription, location: normalizedLocation, fields: fieldValidation.fields, status });
  } catch (error) {
    if (error?.code === 11000) return response.status(409).json({ message: 'That survey link is already in use.' });
    throw error;
  }
  void recordAuditEvent({ request, user: request.auth.user, workspaceId: workspace._id, action: 'survey.created', entityType: 'Survey', entityId: survey._id, metadata: { slug: survey.slug, fieldCount: survey.fields.length } });
  response.status(201).json({ survey: publicSurvey(survey, 0) });
}));

app.patch('/api/admin/surveys/:id', requireAdmin, asyncHandler(async (request, response) => {
  const idError = invalidObjectId(request.params.id, 'Survey ID');
  if (idError) return response.status(400).json({ message: idError });
  const workspace = await ensureWorkspace(request.auth.user);
  const survey = await Survey.findOne({ _id: request.params.id, workspaceId: workspace._id });
  if (!survey) return response.status(404).json({ message: 'Survey not found.' });
  const changes = request.body || {};
  for (const key of ['title', 'description', 'location']) {
    if (changes[key] !== undefined && typeof changes[key] !== 'string') return response.status(400).json({ message: `${key} must be a text value.` });
  }
  const allowed = ['title', 'description', 'location', 'status'];
  allowed.forEach((key) => { if (changes[key] !== undefined) survey[key] = key === 'title' || key === 'description' || key === 'location' ? changes[key].trim() : changes[key]; });
  if (changes.status !== undefined && !['draft', 'active', 'paused', 'closed'].includes(changes.status)) return response.status(400).json({ message: 'Invalid survey status.' });
  if (changes.fields !== undefined) {
    const fieldValidation = normalizeSurveyFields(changes.fields);
    if (fieldValidation.error) return response.status(400).json({ message: fieldValidation.error });
    survey.fields = fieldValidation.fields;
    survey.revision = (survey.revision || 1) + 1;
  }
  await survey.save();
  void recordAuditEvent({ request, user: request.auth.user, workspaceId: workspace._id, action: 'survey.updated', entityType: 'Survey', entityId: survey._id, metadata: { status: survey.status, revision: survey.revision } });
  response.json({ survey: publicSurvey(survey, await Submission.countDocuments({ surveyId: survey._id })) });
}));

app.get('/api/admin/surveys/:id/submissions', requireAdmin, asyncHandler(async (request, response) => {
  const idError = invalidObjectId(request.params.id, 'Survey ID');
  if (idError) return response.status(400).json({ message: idError });
  const workspace = await ensureWorkspace(request.auth.user);
  const survey = await Survey.findOne({ _id: request.params.id, workspaceId: workspace._id });
  if (!survey) return response.status(404).json({ message: 'Survey not found.' });
  const page = Math.max(Number(request.query.page) || 1, 1);
  const limit = Math.min(Math.max(Number(request.query.limit) || 25, 1), 100);
  const query = { surveyId: survey._id };
  const cursor = request.query.cursor ? decodeSubmissionCursor(request.query.cursor) : null;
  if (request.query.cursor && !cursor) return response.status(400).json({ message: 'Invalid response cursor.' });
  if (['new', 'reviewed', 'resolved'].includes(request.query.status)) query.status = request.query.status;
  if (request.query.assignedTo === 'unassigned') query.assignedTo = null;
  else if (request.query.assignedTo) {
    if (!mongoose.isValidObjectId(request.query.assignedTo)) return response.status(400).json({ message: 'Invalid assignee filter.' });
    query.assignedTo = request.query.assignedTo;
  }
  if (request.query.q?.trim()) {
    const search = request.query.q.trim().slice(0, 100).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    query.$text = { $search: search.replaceAll('\\', '') };
  }
  const totalQuery = { ...query };
  if (cursor) {
    const cursorCondition = { $or: [{ submittedAt: { $lt: cursor.submittedAt } }, { submittedAt: cursor.submittedAt, _id: { $lt: cursor.id } }] };
    if (query.$or) {
      query.$and = [{ $or: query.$or }, cursorCondition];
      delete query.$or;
    } else query.$or = cursorCondition.$or;
  }
  if (cursor) {
    const submissions = await Submission.find(query).populate('assignedTo', 'name email').sort({ submittedAt: -1, _id: -1 }).limit(limit + 1).lean();
    const hasMore = submissions.length > limit;
    const visible = hasMore ? submissions.slice(0, limit) : submissions;
    const total = await Submission.countDocuments(totalQuery);
    return response.json({ submissions: visible, total, page, pages: Math.max(Math.ceil(total / limit), 1), limit, nextCursor: hasMore ? encodeSubmissionCursor(visible[visible.length - 1]) : null });
  }
  const [submissions, total] = await Promise.all([
    Submission.find(query).populate('assignedTo', 'name email').sort({ submittedAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit + 1).lean(),
    Submission.countDocuments(totalQuery),
  ]);
  const hasMore = submissions.length > limit;
  const visible = hasMore ? submissions.slice(0, limit) : submissions;
  response.json({ submissions: visible, total, page, pages: Math.max(Math.ceil(total / limit), 1), limit, nextCursor: hasMore ? encodeSubmissionCursor(visible[visible.length - 1]) : null });
}));

app.get('/api/admin/surveys/:id/submissions/export.csv', requireAdmin, asyncHandler(async (request, response) => {
  const idError = invalidObjectId(request.params.id, 'Survey ID');
  if (idError) return response.status(400).json({ message: idError });
  const workspace = await ensureWorkspace(request.auth.user);
  const survey = await Survey.findOne({ _id: request.params.id, workspaceId: workspace._id }).lean();
  if (!survey) return response.status(404).json({ message: 'Survey not found.' });
  const headers = ['referenceCode', 'status', 'submittedAt', 'assignedTo', ...survey.fields.map((field) => field.key), 'internalNotes'];
  const escapeCsv = (value) => `"${String(value ?? '').replaceAll('"', '""')}"`;
  response.setHeader('Content-Type', 'text/csv; charset=utf-8');
  response.setHeader('Content-Disposition', `attachment; filename="${survey.slug}-responses.csv"`);
  response.write(`${headers.map(escapeCsv).join(',')}\n`);
  const cursor = Submission.find({ surveyId: survey._id }).sort({ submittedAt: -1, _id: -1 }).lean().cursor();
  for await (const submission of cursor) {
    const row = [
      submission.referenceCode,
      submission.status,
      submission.submittedAt?.toISOString(),
      submission.assignedTo || '',
      ...survey.fields.map((field) => Array.isArray(submission.answers?.[field.key]) ? submission.answers[field.key].join(', ') : submission.answers?.[field.key] || ''),
      submission.internalNotes,
    ];
    response.write(`${row.map(escapeCsv).join(',')}\n`);
  }
  response.end();
}));

app.get('/api/admin/members', requireAdmin, asyncHandler(async (request, response) => {
  const workspace = await workspaceMembers(request.auth.user);
  response.json({ members: workspace.members.filter((member) => member.userId).map((member) => ({ id: member.userId._id, name: member.userId.name, email: member.userId.email, role: member.role })) });
}));

app.patch('/api/admin/submissions/:id', requireAdmin, asyncHandler(async (request, response) => {
  const idError = invalidObjectId(request.params.id, 'Submission ID');
  if (idError) return response.status(400).json({ message: idError });
  const submission = await Submission.findById(request.params.id).populate('surveyId');
  const workspace = await ensureWorkspace(request.auth.user);
  if (!submission || !submission.surveyId || String(submission.surveyId.workspaceId) !== String(workspace._id)) return response.status(404).json({ message: 'Submission not found.' });
  const changes = request.body || {};
  if (changes.status !== undefined && !['new', 'reviewed', 'resolved'].includes(changes.status)) return response.status(400).json({ message: 'Invalid submission status.' });
  if (changes.status !== undefined) submission.status = changes.status;
  if (changes.assignedTo !== undefined) {
    if (changes.assignedTo) {
      if (!mongoose.isValidObjectId(changes.assignedTo)) return response.status(400).json({ message: 'Invalid assignee.' });
      const members = await workspaceMembers(request.auth.user);
      if (!members.members.some((entry) => String(entry.userId?._id) === String(changes.assignedTo))) return response.status(400).json({ message: 'Assignee is not part of this workspace.' });
      submission.assignedTo = changes.assignedTo;
    } else submission.assignedTo = null;
  }
  if (changes.internalNotes !== undefined && typeof changes.internalNotes !== 'string') return response.status(400).json({ message: 'Internal notes must be a text value.' });
  if (changes.internalNotes !== undefined) submission.internalNotes = changes.internalNotes.slice(0, 2000);
  if (changes.status === 'reviewed' && !submission.reviewedAt) submission.reviewedAt = new Date();
  if (changes.status === 'resolved') submission.resolvedAt = new Date();
  await submission.save();
  void recordAuditEvent({ request, user: request.auth.user, workspaceId: workspace._id, action: 'submission.updated', entityType: 'Submission', entityId: submission._id, metadata: { status: submission.status, assignedTo: submission.assignedTo || null, hasInternalNotes: Boolean(submission.internalNotes) } });
  response.json({ submission });
}));

app.get('/api/reports', requireAuth, asyncHandler(async (_request, response) => {
  const workspace = await ensureWorkspace(_request.auth.user);
  const reports = await Report.find({ workspaceId: workspace._id }).sort({ createdAt: -1 }).limit(100).lean();
  response.json({ reports });
}));

app.get('/api/dashboard/summary', requireAuth, asyncHandler(async (request, response) => {
  const workspace = await ensureWorkspace(request.auth.user);
  const monthStart = new Date();
  monthStart.setDate(1);
  monthStart.setHours(0, 0, 0, 0);
  const surveys = await Survey.find({ workspaceId: workspace._id }).select('_id slug status updatedAt').sort({ updatedAt: -1 }).lean();
  const surveyIds = surveys.map((survey) => survey._id);
  const publicSurveySlug = surveys.find((survey) => survey.status === 'active')?.slug || null;
  const [reportCount, verifiedReports, resolvedThisMonth, reportIssues, latestReports, responseCount] = await Promise.all([
    Report.countDocuments({ workspaceId: workspace._id }),
    Report.countDocuments({ workspaceId: workspace._id, status: 'verified' }),
    Report.countDocuments({ workspaceId: workspace._id, status: 'resolved', createdAt: { $gte: monthStart } }),
    Report.distinct('issue', { workspaceId: workspace._id }),
    Report.find({ workspaceId: workspace._id }).sort({ createdAt: -1 }).limit(20).lean(),
    surveyIds.length ? Submission.countDocuments({ surveyId: { $in: surveyIds } }) : 0,
  ]);
  const topIssues = surveyIds.length ? await Submission.aggregate([
    { $match: { surveyId: { $in: surveyIds } } },
    { $project: { answersArray: { $cond: [{ $eq: [{ $type: '$answers' }, 'object'] }, { $objectToArray: '$answers' }, []] } } },
    { $unwind: '$answersArray' },
    { $match: { 'answersArray.k': { $in: ['issue_type', 'issue'] } } },
    { $project: { issue: { $cond: [{ $isArray: '$answersArray.v' }, { $arrayElemAt: ['$answersArray.v', 0] }, '$answersArray.v'] } } },
    { $match: { issue: { $nin: ['', null] } } },
    { $group: { _id: '$issue', count: { $sum: 1 } } },
    { $sort: { count: -1, _id: 1 } },
    { $limit: 10 },
    { $project: { _id: 0, name: '$_id', count: 1 } },
  ]) : [];
  const topLocation = await Report.aggregate([
    { $match: { workspaceId: workspace._id, location: { $nin: ['', null] } } },
    { $group: { _id: '$location', count: { $sum: 1 } } },
    { $sort: { count: -1 } },
    { $limit: 1 },
  ]);
  response.json({
    reportCount,
    verifiedReports,
    resolvedThisMonth,
    activeIssueCount: new Set([...reportIssues, ...topIssues.map((issue) => issue.name)]).size,
    responseCount,
    publicSurveySlug,
    topIssues,
    topLocation: topLocation[0]?._id || null,
    topLocationCount: topLocation[0]?.count || 0,
    latestReports,
  });
}));

app.get('/api/admin/audit-events', requireAdmin, asyncHandler(async (request, response) => {
  const workspace = await ensureWorkspace(request.auth.user);
  const page = Math.max(Number(request.query.page) || 1, 1);
  const limit = Math.min(Math.max(Number(request.query.limit) || 50, 1), 100);
  const [events, total] = await Promise.all([
    AuditEvent.find({ workspaceId: workspace._id }).populate('actorId', 'name email').sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    AuditEvent.countDocuments({ workspaceId: workspace._id }),
  ]);
  response.json({ events, total, page, pages: Math.max(Math.ceil(total / limit), 1), limit });
}));

app.post('/api/reports', requireAuth, asyncHandler(async (request, response) => {
  const { issue, description, location, evidenceUrl = '' } = request.body || {};
  if (typeof issue !== 'string' || typeof description !== 'string' || typeof location !== 'string' || typeof evidenceUrl !== 'string' || !issue.trim() || !description.trim() || !location.trim()) return response.status(400).json({ message: 'Issue, description, and location must be text values.' });
  if (description.trim().length > 1000 || issue.trim().length > 120 || location.trim().length > 180 || evidenceUrl.trim().length > 500) return response.status(400).json({ message: 'One or more report fields are too long.' });
  const workspace = await ensureWorkspace(request.auth.user);
  const report = await Report.create({ issue: issue.trim(), description: description.trim(), location: location.trim(), evidenceUrl: evidenceUrl.trim(), submittedBy: request.auth.user._id, workspaceId: workspace._id });
  void recordAuditEvent({ request, user: request.auth.user, workspaceId: workspace._id, action: 'report.created', entityType: 'Report', entityId: report._id, metadata: { issue, location } });
  response.status(201).json({ report });
}));

app.use('/api', (_request, response) => response.status(404).json({ message: 'API route not found.' }));

app.use((error, request, response, next) => {
  console.error('Unhandled request error:', request.requestId, request.method, request.originalUrl, error.message);
  if (response.headersSent) return next(error);
  if (error?.type === 'entity.parse.failed' || (error instanceof SyntaxError && error?.status === 400)) {
    return response.status(400).json({ message: 'Request body must contain valid JSON.', requestId: request.requestId });
  }
  response.status(500).json({ message: 'Something went wrong on the server.', requestId: request.requestId });
});

async function startServer() {
  if (config.mongoUri) {
    try {
      await connectDatabase();
      const adminSeed = await seedAdminFromEnvironment();
      if (!adminSeed.configured && config.isProduction) throw new Error('ADMIN_EMAIL and ADMIN_PASSWORD are required in production.');
      if (adminSeed.configured) console.log(`${adminSeed.created ? 'Created' : 'Verified'} seeded admin: ${adminSeed.email}`);
    } catch (error) {
      console.error('MongoDB connection failed; starting without database:', error.message);
      if (config.isProduction) throw error;
    }
  } else {
    console.warn('MongoDB connection skipped because MONGO_URI is not configured.');
    if (config.isProduction) throw new Error('MONGO_URI is required in production.');
  }
  const server = app.listen(config.port, () => console.log(`Backend listening on http://localhost:${config.port}`));
  const shutdown = async (signal) => {
    console.log(`${signal} received. Closing server.`);
    server.close(async () => {
      await mongoose.connection.close();
      process.exit(0);
    });
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

startServer().catch((error) => {
  console.error('Backend failed to start:', error.message);
  process.exitCode = 1;
});
