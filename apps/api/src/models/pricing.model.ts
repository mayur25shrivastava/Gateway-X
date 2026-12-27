import { Schema, model } from 'mongoose';

export interface PricingDoc {
  provider: string;
  model: string;
  inputPer1MTokensUsd: number;
  outputPer1MTokensUsd: number;
  effectiveFrom: Date;
  createdAt: Date;
}

const pricingSchema = new Schema<PricingDoc>(
  {
    provider: { type: String, required: true },
    model: { type: String, required: true },
    inputPer1MTokensUsd: { type: Number, required: true, min: 0 },
    outputPer1MTokensUsd: { type: Number, required: true, min: 0 },
    effectiveFrom: { type: Date, required: true },
    createdAt: { type: Date, default: Date.now },
  },
  { versionKey: false },
);

// "price of this model at time T" = newest effectiveFrom <= T
pricingSchema.index({ provider: 1, model: 1, effectiveFrom: -1 });

export const PricingModel = model<PricingDoc>('Pricing', pricingSchema);
