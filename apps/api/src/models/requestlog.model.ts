import { Schema, Types, model } from 'mongoose';

export interface RequestLogDoc {
  requestId: string;
  apiKeyId: Types.ObjectId;
  userId: Types.ObjectId;
  provider: string | null;
  model: string;
  upstreamModel: string | null;
  attempts: number;
  cacheStatus: 'HIT_EXACT' | 'HIT_SEMANTIC' | 'MISS' | 'BYPASS' | null;
  stream: boolean;
  status: number;
  outcome: 'ok' | 'error' | 'aborted' | 'rate_limited' | 'over_budget';
  errorCode: string | null;
  latencyMs: number;
  ttfbMs: number | null;
  inputTokens: number;
  outputTokens: number;
  usageSource: 'provider' | 'estimated' | 'cache' | 'none';
  costMicros: number | null;
  createdAt: Date;
}

// Prompt and response bodies are deliberately NOT stored (privacy). Only metadata.
const requestLogSchema = new Schema<RequestLogDoc>(
  {
    requestId: { type: String, required: true },
    apiKeyId: { type: Schema.Types.ObjectId, required: true },
    userId: { type: Schema.Types.ObjectId, required: true },
    provider: { type: String, default: null },
    model: { type: String, required: true },
    upstreamModel: { type: String, default: null },
    attempts: { type: Number, default: 0 },
    cacheStatus: { type: String, enum: ['HIT_EXACT', 'HIT_SEMANTIC', 'MISS', 'BYPASS', null], default: null },
    stream: { type: Boolean, required: true },
    status: { type: Number, required: true },
    outcome: { type: String, enum: ['ok', 'error', 'aborted', 'rate_limited', 'over_budget'], required: true },
    errorCode: { type: String, default: null },
    latencyMs: { type: Number, required: true },
    ttfbMs: { type: Number, default: null },
    inputTokens: { type: Number, default: 0 },
    outputTokens: { type: Number, default: 0 },
    usageSource: { type: String, enum: ['provider', 'estimated', 'cache', 'none'], default: 'none' },
    costMicros: { type: Number, default: null },
    createdAt: { type: Date, required: true },
  },
  { versionKey: false },
);

// Log explorer: newest first, scoped to a user (and optionally a key). _id is time-ordered, so it
// doubles as the pagination cursor.
requestLogSchema.index({ userId: 1, _id: -1 });
requestLogSchema.index({ apiKeyId: 1, _id: -1 });
// The TTL index on createdAt is created in ensureIndexes() because its lifetime comes from config.

export const RequestLogModel = model<RequestLogDoc>('RequestLog', requestLogSchema);
