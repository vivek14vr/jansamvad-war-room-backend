import mongoose from 'mongoose';

const reportSchema = new mongoose.Schema(
  {
    issue: { type: String, required: true, trim: true, maxlength: 120 },
    description: { type: String, required: true, trim: true, maxlength: 1000 },
    location: { type: String, required: true, trim: true, maxlength: 180 },
    status: { type: String, enum: ['new', 'verified', 'in-progress', 'resolved'], default: 'new' },
    evidenceUrl: { type: String, default: '', trim: true, maxlength: 500 },
    submittedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Workspace', default: null, index: true },
  },
  { timestamps: true },
);

reportSchema.index({ workspaceId: 1, createdAt: -1 });
reportSchema.index({ workspaceId: 1, status: 1, createdAt: -1 });

export const Report = mongoose.model('Report', reportSchema);
