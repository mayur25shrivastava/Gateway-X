import jwt from 'jsonwebtoken';
import type { AuthResponse, LoginInput, SignupInput, UserDto } from '@gatewayx/shared';
import type { Config } from '../config/env';
import { GatewayError, authenticationError, conflict, forbidden } from '../errors/gateway-error';
import { DuplicateError, type UserRecord, type UserRepository } from '../repositories/types';
import { dummyHash, hashPassword, verifyPassword } from '../utils/password';

export const toUserDto = (u: UserRecord): UserDto => ({
  id: u.id,
  email: u.email,
  role: u.role,
  createdAt: u.createdAt.toISOString(),
});

/** Dashboard-user authentication (JWT). Gateway clients use API keys instead (apikey.service). */
export class AuthService {
  constructor(
    private readonly users: UserRepository,
    private readonly auth: Config['auth'],
  ) {}

  async signup(input: SignupInput): Promise<AuthResponse> {
    // The first account bootstraps the system and becomes admin; after that, signup is opt-in.
    const isFirst = (await this.users.count()) === 0;
    if (!isFirst && !this.auth.allowSignup) {
      throw forbidden('Signup is disabled on this gateway. Ask an administrator for an account.', 'signup_disabled');
    }
    const passwordHash = await hashPassword(input.password);
    try {
      const user = await this.users.create({
        email: input.email,
        passwordHash,
        role: isFirst ? 'admin' : 'member',
      });
      return this.issue(user);
    } catch (err) {
      if (err instanceof DuplicateError) throw conflict('An account with this email already exists.', 'email_taken');
      throw err;
    }
  }

  async login(input: LoginInput): Promise<AuthResponse> {
    const user = await this.users.findByEmail(input.email);
    // Always run one scrypt verification, so response time does not reveal whether the email exists.
    const ok = await verifyPassword(input.password, user?.passwordHash ?? (await dummyHash()));
    if (!user || !ok) throw authenticationError('Invalid email or password.', 'invalid_credentials');
    return this.issue(user);
  }

  /** Verify a dashboard JWT and load the (still existing) user it names. */
  async authenticateToken(token: string): Promise<UserRecord> {
    let payload: jwt.JwtPayload;
    try {
      // Pin the algorithm: never let the token header choose it (blocks alg=none / key-confusion).
      const decoded = jwt.verify(token, this.auth.jwtSecret, { algorithms: ['HS256'], issuer: 'gatewayx' });
      if (typeof decoded === 'string') throw new Error('unexpected payload');
      payload = decoded;
    } catch (err) {
      const expired = err instanceof jwt.TokenExpiredError;
      throw authenticationError(expired ? 'Session expired. Please log in again.' : 'Invalid token.', expired ? 'token_expired' : 'invalid_token');
    }
    const user = typeof payload.sub === 'string' ? await this.users.findById(payload.sub) : null;
    if (!user) throw authenticationError('Invalid token.', 'invalid_token');
    return user;
  }

  async me(user: UserRecord): Promise<UserDto> {
    return toUserDto(user);
  }

  private issue(user: UserRecord): AuthResponse {
    const token = jwt.sign({ role: user.role }, this.auth.jwtSecret, {
      algorithm: 'HS256',
      issuer: 'gatewayx',
      subject: user.id,
      expiresIn: this.auth.jwtTtlSeconds,
    });
    return { token, tokenType: 'Bearer', expiresInSeconds: this.auth.jwtTtlSeconds, user: toUserDto(user) };
  }
}

export { GatewayError };
