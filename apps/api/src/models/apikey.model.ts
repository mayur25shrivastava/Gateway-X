import { Schema, Types, model } from 'mongoose';

export interface ApiKeyDoc {
  userId: Types.ObjectId;
  name: string;
  prefix: string;
  keyHash: string;
  status: 'active' | 'revoked';
  allowedModels: string[];
  monthlyBudgetUsd: number | null;
  cacheMode: 'off' | 'exact' | 'semantic';
  guardrails: { pii: 'off' | 'redact' | 'block' | null; injection: 'off' | 'flag' | 'block' | null; maxOutputTokens: number | null };
  rateLimit: { rpm: number | null; tpm: number | null };
  lastUsedAt: Date | null;
  expiresAt: Date | null;
  rotatedFromId: Types.ObjectId | null;
  createdAt: Date;
  revokedAt: Date | null;
}

const apiKeySchema = new Schema<ApiKeyDoc>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    prefix: { type: String, required: true },
    // The only thing stored about the secret. Unique: this is the authentication lookup key.
    keyHash: { type: String, required: true, unique: true },
    status: { type: String, enum: ['active', 'revoked'], default: 'active' },
    allowedModels: { type: [String], default: ['*'] },
    monthlyBudgetUsd: { type: Number, default: null },
    cacheMode: { type: String, enum: ['off', 'exact', 'semantic'], default: 'exact' },
    guardrails: {
      pii: { type: String, enum: ['off', 'redact', 'block', null], default: null },
      injection: { type: String, enum: ['off', 'flag', 'block', null], default: null },
      maxOutputTokens: { type: Number, default: null },
    },
    rateLimit: {
      rpm: { type: Number, default: null },
      tpm: { type: Number, default: null },
    },
    lastUsedAt: { type: Date, default: null },
    expiresAt: { type: Date, default: null },
    rotatedFromId: { type: Schema.Types.ObjectId, default: null },
    createdAt: { type: Date, default: Date.now },
    revokedAt: { type: Date, default: null },
  },
  { versionKey: false },
);

// "list my keys, newest first"
apiKeySchema.index({ userId: 1, createdAt: -1 });

export const ApiKeyModel = model<ApiKeyDoc>('ApiKey', apiKeySchema);
