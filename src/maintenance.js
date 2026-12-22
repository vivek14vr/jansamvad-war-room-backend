import mongoose from 'mongoose';
import { config } from './config.js';
import { User } from './models/User.js';
import { Workspace } from './models/Workspace.js';
import { Survey } from './models/Survey.js';
import { Submission } from './models/Submission.js';
import { Session } from './models/Session.js';
import { Report } from './models/Report.js';

const apply = process.argv.includes('--apply-sessions');
const backfillSearch = process.argv.includes('--backfill-search');

await mongoose.connect(config.mongoUri, { serverSelectionTimeoutMS: 5000 });
const userIds = await User.distinct('_id');
const workspaceIds = await Workspace.distinct('_id');
const surveyIds = await Survey.distinct('_id');

const orphanSessions = await Session.countDocuments({ userId: { $nin: userIds } });
const orphanSurveys = await Survey.countDocuments({ workspaceId: null });
const orphanSubmissions = await Submission.countDocuments({ surveyId: { $nin: surveyIds } });
const orphanReports = await Report.countDocuments({ workspaceId: { $nin: workspaceIds } });

const report = { orphanSessions, orphanSurveys, orphanSubmissions, orphanReports, applied: false };
if (apply && orphanSessions) {
  const result = await Session.deleteMany({ userId: { $nin: userIds } });
  report.deletedSessions = result.deletedCount;
  report.applied = true;
}
if (backfillSearch) {
  let backfilledSubmissions = 0;
  const cursor = Submission.find({}).select('+idempotencyKey').lean().cursor();
  for await (const submission of cursor) {
    const searchText = [
      submission.referenceCode,
      ...Object.values(submission.answers || {}).flatMap((value) => Array.isArray(value) ? value : [value]),
      submission.respondent?.name,
      submission.respondent?.phone,
      submission.respondent?.email,
    ].filter((value) => value !== undefined && value !== null).join(' ').toLowerCase().slice(0, 5000);
    await Submission.updateOne({ _id: submission._id }, { $set: { searchText } });
    backfilledSubmissions += 1;
  }
  report.backfilledSubmissions = backfilledSubmissions;
}

console.log(JSON.stringify(report, null, 2));
await mongoose.disconnect();
