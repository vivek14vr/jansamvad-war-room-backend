import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSurveyFields, validateAnswers } from '../src/survey.js';

const survey = {
  fields: [
    { key: 'kind', label: 'Issue type', type: 'single_choice', required: true, options: ['Roads', 'Water'] },
    { key: 'description', label: 'Description', type: 'long_text', required: true, options: [] },
    { key: 'location', label: 'Location', type: 'short_text', required: true, options: [] },
    { key: 'topics', label: 'Topics', type: 'multi_choice', required: false, options: ['Drainage', 'Lights'] },
  ],
};

test('rejects a non-object answer payload', () => {
  assert.deepEqual(validateAnswers(survey, null), { error: 'Answers must be an object.' });
});

test('rejects arrays for text answers', () => {
  const result = validateAnswers(survey, { kind: 'Roads', description: 'Blocked', location: ['Sector 1'] });
  assert.equal(result.error, 'Location must be text.');
});

test('enforces choice answer shapes and allowed values', () => {
  assert.equal(validateAnswers(survey, { kind: ['Roads'], description: 'Blocked', location: 'Sector 1' }).error, 'Issue type accepts one choice.');
  assert.equal(validateAnswers(survey, { kind: 'Roads', description: 'Blocked', location: 'Sector 1', topics: 'Lights' }).error, 'Topics accepts multiple choices.');
  assert.equal(validateAnswers(survey, { kind: 'Other', description: 'Blocked', location: 'Sector 1' }).error, 'Choose a valid option for Issue type.');
});

test('normalizes and rejects duplicate survey keys', () => {
  const result = normalizeSurveyFields([
    { key: 'Issue Type', label: 'Issue type', type: 'short_text' },
    { key: 'issue_type', label: 'Another issue type', type: 'short_text' },
  ]);
  assert.equal(result.error, 'Question key "issue_type" is duplicated.');
});
