import { Schema, Types, model } from 'mongoose';

export interface UsageDailyDoc {
  apiKeyId: Types.ObjectId;
  userId: Types.ObjectId;
  model: string;
  day: string; // UTC, YYYY-MM-DD
  requests: number;
  errorCount: number;
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
  unpricedRequests: number;
  cacheHits: number;
  cacheMisses: number;
}

const usageDailySchema = new Schema<UsageDailyDoc>(
  {
    apiKeyId: { type: Schema.Types.ObjectId, required: true },
    userId: { type: Schema.Types.ObjectId, required: true },
    model: { type: String, required: true },
    day: { type: String, required: true },
    requests: { type: Number, default: 0 },
    errorCount: { type: Number, default: 0 },
    inputTokens: { type: Number, default: 0 },
    outputTokens: { type: Number, default: 0 },
    costMicros: { type: Number, default: 0 },
    unpricedRequests: { type: Number, default: 0 },
    cacheHits: { type: Number, default: 0 },
    cacheMisses: { type: Number, default: 0 },
  },
  { versionKey: false },
);

// One row per (key, model, day): the upsert target for $inc.
usageDailySchema.index({ apiKeyId: 1, model: 1, day: 1 }, { unique: true });
// Dashboard queries: one user's rows in a date range; budget queries: one key's rows in a month.
usageDailySchema.index({ userId: 1, day: 1 });

export const UsageDailyModel = model<UsageDailyDoc>('UsageDaily', usageDailySchema);
