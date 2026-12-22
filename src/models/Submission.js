import mongoose from 'mongoose';

const submissionSchema = new mongoose.Schema(
  {
    surveyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Survey', required: true, index: true },
    surveyRevision: { type: Number, required: true, default: 1 },
    questionSnapshot: { type: [mongoose.Schema.Types.Mixed], default: [] },
    answers: { type: mongoose.Schema.Types.Mixed, required: true },
    status: { type: String, enum: ['new', 'reviewed', 'resolved'], default: 'new', index: true },
    referenceCode: { type: String, required: true, unique: true, index: true },
    searchText: { type: String, default: '', index: true },
    assignedTo: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    internalNotes: { type: String, default: '', trim: true, maxlength: 2000 },
    reviewedAt: { type: Date, default: null },
    resolvedAt: { type: Date, default: null },
    submittedAt: { type: Date, default: Date.now, index: true },
    respondent: {
      name: { type: String, default: '', trim: true, maxlength: 100 },
      phone: { type: String, default: '', trim: true, maxlength: 30 },
      email: { type: String, default: '', trim: true, maxlength: 160 },
    },
    source: { type: String, default: 'public_link', enum: ['public_link', 'admin_entry'] },
    idempotencyKey: { type: String, select: false },
  },
  { timestamps: true },
);

submissionSchema.index({ surveyId: 1, submittedAt: -1, _id: -1 });
submissionSchema.index({ surveyId: 1, status: 1, submittedAt: -1 });
submissionSchema.index({ surveyId: 1, assignedTo: 1, submittedAt: -1 });
submissionSchema.index({ surveyId: 1, idempotencyKey: 1 }, { unique: true, sparse: true });
submissionSchema.index({ searchText: 'text' });

export const Submission = mongoose.model('Submission', submissionSchema);
