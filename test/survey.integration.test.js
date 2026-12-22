import test from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { config } from '../src/config.js';
import { User } from '../src/models/User.js';
import { Workspace } from '../src/models/Workspace.js';
import { WorkspaceMember } from '../src/models/WorkspaceMember.js';
import { Survey } from '../src/models/Survey.js';
import { Submission } from '../src/models/Submission.js';
import { Session } from '../src/models/Session.js';
import { AuditEvent } from '../src/models/AuditEvent.js';

const integrationEnabled = process.env.RUN_INTEGRATION === '1';
const baseUrl = process.env.TEST_API_URL || 'http://127.0.0.1:4000';

function cookieHeader(response) {
  const cookies = response.headers.getSetCookie?.() || response.headers.get('set-cookie')?.split(/,(?=[^;]+=)/) || [];
  return cookies.map((cookie) => cookie.split(';', 1)[0]).join('; ');
}

async function jsonRequest(path, options = {}) {
  const response = await fetch(baseUrl + path, {
    ...options,
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
  });
  const data = await response.json().catch(() => ({}));
  return { response, data };
}

test('survey collection flow works from admin creation to public response queue', { skip: !integrationEnabled }, async () => {
  const email = 'survey-integration-' + Date.now() + '@example.test';
  const password = 'survey-integration-password-123';
  const slug = 'integration-survey-' + Date.now();
  let userId;
  let workspaceId;
  let surveyId;

  try {
    const user = await User.create({ name: 'Survey Integration', email, passwordHash: await bcrypt.hash(password, 4), role: 'admin' });
    userId = user._id;
    const loginResponse = await fetch(baseUrl + '/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    assert.equal(loginResponse.status, 200);
    const cookies = cookieHeader(loginResponse);
    assert.ok(cookies.includes('access_token='));

    const created = await jsonRequest('/api/admin/surveys', {
      method: 'POST',
      headers: { cookie: cookies },
      body: JSON.stringify({
        title: 'Integration survey',
        slug,
        description: 'Integration test survey',
        location: 'Community area',
        fields: [
          { key: 'issue_type', label: 'Issue type', type: 'single_choice', required: true, options: ['Roads', 'Water'] },
          { key: 'description', label: 'Description', type: 'long_text', required: true, options: [] },
        ],
      }),
    });
    assert.equal(created.response.status, 201);
    surveyId = created.data.survey.id;

    const activated = await jsonRequest('/api/admin/surveys/' + surveyId, {
      method: 'PATCH',
      headers: { cookie: cookies },
      body: JSON.stringify({ status: 'active' }),
    });
    assert.equal(activated.response.status, 200);

    const publicSurvey = await jsonRequest('/api/public/surveys/' + slug);
    assert.equal(publicSurvey.response.status, 200);
    assert.equal(publicSurvey.data.survey.status, 'active');

    const idempotencyKey = 'survey-integration-' + Date.now();
    const submissionPayload = {
      answers: { issue_type: 'Roads', description: 'A test road issue' },
      respondent: null,
    };
    const submitted = await jsonRequest('/api/public/surveys/' + slug + '/submissions', {
      method: 'POST',
      headers: { 'Idempotency-Key': idempotencyKey },
      body: JSON.stringify(submissionPayload),
    });
    assert.equal(submitted.response.status, 201);

    const duplicate = await jsonRequest('/api/public/surveys/' + slug + '/submissions', {
      method: 'POST',
      headers: { 'Idempotency-Key': idempotencyKey },
      body: JSON.stringify(submissionPayload),
    });
    assert.equal(duplicate.response.status, 200);
    assert.equal(duplicate.data.deduplicated, true);
    assert.equal(duplicate.data.submission.referenceCode, submitted.data.submission.referenceCode);

    const queue = await jsonRequest('/api/admin/surveys/' + surveyId + '/submissions?limit=1', { headers: { cookie: cookies } });
    assert.equal(queue.response.status, 200);
    assert.equal(queue.data.total, 1);
    assert.equal(queue.data.submissions.length, 1);
    assert.equal(queue.data.nextCursor, null);

    const updated = await jsonRequest('/api/admin/submissions/' + queue.data.submissions[0]._id, {
      method: 'PATCH',
      headers: { cookie: cookies },
      body: JSON.stringify({ internalNotes: 'Reviewed by integration test' }),
    });
    assert.equal(updated.response.status, 200);
    assert.equal(updated.data.submission.internalNotes, 'Reviewed by integration test');

    const summary = await jsonRequest('/api/dashboard/summary', { headers: { cookie: cookies } });
    assert.equal(summary.response.status, 200);
    assert.equal(summary.data.responseCount, 1);
    assert.equal(summary.data.publicSurveySlug, slug);
    assert.equal(summary.data.topIssues[0].name, 'Roads');

    await new Promise((resolve) => setTimeout(resolve, 50));
    const audit = await jsonRequest('/api/admin/audit-events?limit=100', { headers: { cookie: cookies } });
    assert.equal(audit.response.status, 200);
    assert.ok(audit.data.events.length >= 4);
  } finally {
    if (mongoose.connection.readyState !== 1) await mongoose.connect(config.mongoUri, { serverSelectionTimeoutMS: 5000 });
    if (!userId) {
      const partialUser = await User.findOne({ email }).lean();
      userId = partialUser?._id;
      workspaceId = partialUser?.workspaceId;
    } else if (!workspaceId) {
      workspaceId = (await User.findById(userId).lean())?.workspaceId;
    }
    if (surveyId) await Submission.deleteMany({ surveyId });
    if (workspaceId) await AuditEvent.deleteMany({ workspaceId });
    if (userId) {
      await Promise.all([
        Session.deleteMany({ userId }),
        WorkspaceMember.deleteMany({ userId }),
        User.deleteOne({ _id: userId }),
      ]);
    }
    if (surveyId) await Survey.deleteOne({ _id: surveyId });
    if (workspaceId) await Workspace.deleteOne({ _id: workspaceId });
    await mongoose.disconnect();
  }
});
