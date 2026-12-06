import mongoose from 'mongoose';
import { randomUUID } from 'crypto';

// REQ-420: two sessions (Mixed groups) of one party taken by the same participants
const pairSchema = new mongoose.Schema(
  {
    _id: { type: String, default: () => randomUUID() },
    name: { type: String, required: true },
    party: { type: String, enum: ['KMT', 'DPP'], required: true },
    groupIds: { type: [String], required: true }, // [same-party partner, cross-party partner]
    returnWindowDays: { type: Number, required: true, default: 14 }, // REQ-420.25
  },
  { timestamps: true, collection: 'pairs' }
);

// REQ-420.5: _id is the normalized code. No status here — it is derived from sessions and submissions.
const codeSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    pairId: { type: String, required: true, index: true },
  },
  { timestamps: { createdAt: true, updatedAt: false }, collection: 'codes' }
);

// REQ-420.19–21: refused entries, no IP, deleted 90 days after `at`
const codeAttemptSchema = new mongoose.Schema(
  {
    at: { type: Date, default: Date.now, expires: 90 * 24 * 60 * 60 },
    codeEntered: { type: String, default: '' },
    participantId: { type: String, default: null },
    groupId: { type: String, required: true, index: true },
    reason: { type: String, required: true },
  },
  { collection: 'codeattempts' }
);

export const PairModel = mongoose.models.Pair || mongoose.model('Pair', pairSchema);
export const CodeModel = mongoose.models.Code || mongoose.model('Code', codeSchema);
export const CodeAttemptModel = mongoose.models.CodeAttempt || mongoose.model('CodeAttempt', codeAttemptSchema);
