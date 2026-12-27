import { Schema, model } from 'mongoose';

export interface UserDoc {
  email: string;
  passwordHash: string;
  role: 'admin' | 'member';
  createdAt: Date;
}

const userSchema = new Schema<UserDoc>(
  {
    // Emails are normalised to lowercase by the API; `lowercase` here is a second line of defence.
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    passwordHash: { type: String, required: true },
    role: { type: String, enum: ['admin', 'member'], required: true },
    createdAt: { type: Date, default: Date.now },
  },
  { versionKey: false },
);

export const UserModel = model<UserDoc>('User', userSchema);
