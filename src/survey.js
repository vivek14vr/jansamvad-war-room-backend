import crypto from 'node:crypto';
import { Survey } from './models/Survey.js';
import { Submission } from './models/Submission.js';
import { Workspace } from './models/Workspace.js';

export async function findPublicSurvey(slug) {
  const survey = await Survey.findOne({ slug: String(slug || '').toLowerCase(), status: 'active', workspaceId: { $ne: null } });
  if (!survey) return null;
  const workspace = await Workspace.exists({ _id: survey.workspaceId, status: 'active' });
  return workspace ? survey : null;
}

export function normalizeSurveyFields(fields = []) {
  if (!Array.isArray(fields) || fields.length < 1 || fields.length > 50) return { error: 'A survey must have between 1 and 50 questions.' };
  const keys = new Set();
  const normalized = [];
  for (const [index, field] of fields.entries()) {
    const key = String(field?.key || '').toLowerCase().trim().replace(/[^a-z0-9_]+/g, '_').replace(/^_|_$/g, '').slice(0, 50);
    const label = String(field?.label || '').trim().slice(0, 180);
    const type = field?.type;
    if (!key || !label || !['short_text', 'long_text', 'single_choice', 'multi_choice'].includes(type)) return { error: `Question ${index + 1} is incomplete.` };
    if (keys.has(key)) return { error: `Question key "${key}" is duplicated.` };
    keys.add(key);
    const options = Array.isArray(field.options) ? field.options.map((option) => String(option).trim().slice(0, 120)).filter(Boolean).slice(0, 20) : [];
    if (['single_choice', 'multi_choice'].includes(type) && options.length < 2) return { error: `${label} needs at least two choices.` };
    normalized.push({ key, label, type, required: Boolean(field.required), options, order: index + 1 });
  }
  return { fields: normalized };
}

export function publicSurvey(survey, responseCount = null) {
  return {
    id: survey._id,
    title: survey.title,
    slug: survey.slug,
    description: survey.description,
    location: survey.location,
    status: survey.status,
    fields: [...survey.fields].sort((a, b) => a.order - b.order).map((field) => ({
      key: field.key,
      label: field.label,
      type: field.type,
      required: field.required,
      options: field.options,
    })),
    ...(responseCount === null ? {} : { responseCount }),
  };
}

function cleanAnswer(value) {
  if (Array.isArray(value)) return value.slice(0, 20).map((entry) => String(entry).trim().slice(0, 500));
  return String(value ?? '').trim().slice(0, 2000);
}

export function validateAnswers(survey, answers = {}) {
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) return { error: 'Answers must be an object.' };
  const cleaned = {};
  for (const field of survey.fields) {
    const answer = answers[field.key];
    const empty = answer === undefined || answer === null || answer === '' || (Array.isArray(answer) && answer.length === 0);
    if (field.required && empty) return { error: `${field.label} is required.` };
    if (empty) continue;
    if (['single_choice', 'multi_choice'].includes(field.type)) {
      if (field.type === 'single_choice' && Array.isArray(answer)) return { error: `${field.label} accepts one choice.` };
      if (field.type === 'multi_choice' && !Array.isArray(answer)) return { error: `${field.label} accepts multiple choices.` };
      const value = cleanAnswer(answer);
      const values = Array.isArray(value) ? value : [value];
      if (field.options?.length && values.some((entry) => !field.options.includes(entry))) return { error: `Choose a valid option for ${field.label}.` };
      cleaned[field.key] = field.type === 'multi_choice' ? values : values[0];
    } else {
      if (typeof answer === 'object') return { error: `${field.label} must be text.` };
      cleaned[field.key] = cleanAnswer(answer);
    }
  }
  return { answers: cleaned };
}

export function createReferenceCode() {
  return `JS-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
}

export async function createSubmission({ survey, answers, respondent = {}, idempotencyKey = '' }) {
  const safeRespondent = respondent && typeof respondent === 'object' && !Array.isArray(respondent) ? respondent : {};
  const normalizedIdempotencyKey = String(idempotencyKey || '').trim().slice(0, 160);
  if (normalizedIdempotencyKey) {
    const existing = await Submission.findOne({ surveyId: survey._id, idempotencyKey: normalizedIdempotencyKey }).select('+idempotencyKey');
    if (existing) return { submission: existing, deduplicated: true };
  }
  const referenceCode = createReferenceCode();
  const searchText = [
    referenceCode,
    ...Object.values(answers || {}).flatMap((value) => Array.isArray(value) ? value : [value]),
    safeRespondent.name,
    safeRespondent.phone,
    safeRespondent.email,
  ].join(' ').toLowerCase().slice(0, 5000);
  const payload = {
    surveyId: survey._id,
    surveyRevision: survey.revision || 1,
    questionSnapshot: survey.fields.map(({ key, label, type, required, options, order }) => ({ key, label, type, required, options, order })),
    answers,
    respondent: {
      name: String(safeRespondent.name || answers.name || '').trim().slice(0, 100),
      phone: String(safeRespondent.phone || answers.phone || '').trim().slice(0, 30),
      email: String(safeRespondent.email || '').trim().slice(0, 160),
    },
    referenceCode,
    searchText,
    ...(normalizedIdempotencyKey ? { idempotencyKey: normalizedIdempotencyKey } : {}),
  };
  try {
    return { submission: await Submission.create(payload), deduplicated: false };
  } catch (error) {
    if (error?.code === 11000 && normalizedIdempotencyKey) {
      const existing = await Submission.findOne({ surveyId: survey._id, idempotencyKey: normalizedIdempotencyKey }).select('+idempotencyKey');
      if (existing) return { submission: existing, deduplicated: true };
    }
    if (error?.code === 11000 && error?.keyPattern?.referenceCode) {
      return { submission: await Submission.create({ ...payload, referenceCode: createReferenceCode() }), deduplicated: false };
    }
    throw error;
  }
}
