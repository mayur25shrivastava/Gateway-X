import { Schema, model } from 'mongoose';

export interface RouteDoc {
  alias: string;
  description: string | null;
  targets: Array<{ provider: string; model: string }>;
  createdAt: Date;
  updatedAt: Date;
}

const routeSchema = new Schema<RouteDoc>(
  {
    alias: { type: String, required: true, unique: true },
    description: { type: String, default: null },
    targets: {
      type: [new Schema({ provider: { type: String, required: true }, model: { type: String, required: true } }, { _id: false })],
      required: true,
    },
    createdAt: { type: Date, required: true },
    updatedAt: { type: Date, required: true },
  },
  { versionKey: false },
);

export const RouteModel = model<RouteDoc>('Route', routeSchema);
