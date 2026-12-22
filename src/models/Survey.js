import mongoose from 'mongoose';

const questionSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, trim: true, match: /^[a-z0-9_]+$/ },
    label: { type: String, required: true, trim: true, maxlength: 180 },
    type: { type: String, enum: ['short_text', 'long_text', 'single_choice', 'multi_choice'], required: true },
    required: { type: Boolean, default: false },
    options: [{ type: String, trim: true, maxlength: 120 }],
    order: { type: Number, default: 0 },
  },
  { _id: false },
);

const surveySchema = new mongoose.Schema(
  {
    ownerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Workspace', default: null, index: true },
    title: { type: String, required: true, trim: true, maxlength: 140 },
    // Slugs are public identifiers, so they remain globally unique for now.
    // Workspace scoping is enforced on every admin query.
    slug: { type: String, required: true, unique: true, trim: true, lowercase: true, index: true },
    description: { type: String, default: '', trim: true, maxlength: 500 },
    location: { type: String, default: 'Community area', trim: true, maxlength: 120 },
    status: { type: String, enum: ['draft', 'active', 'paused', 'closed'], default: 'draft', index: true },
    revision: { type: Number, default: 1, min: 1 },
    fields: { type: [questionSchema], default: [] },
  },
  { timestamps: true },
);

surveySchema.index({ workspaceId: 1, status: 1, updatedAt: -1 });

export const Survey = mongoose.model('Survey', surveySchema);
