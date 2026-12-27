import type { RequestHandler } from 'express';
import { authenticationError, forbidden } from '../errors/gateway-error';
import type { AuthService } from '../services/auth.service';
import { asyncHandler } from '../utils/asyncHandler';

/** Admin (control plane) authentication: `Authorization: Bearer <JWT>`. */
export function jwtAuth(auth: AuthService): RequestHandler {
  return asyncHandler(async (req, _res, next) => {
    const match = /^Bearer\s+(\S+)$/i.exec(req.header('authorization') ?? '');
    if (!match) throw authenticationError('Missing token. Send "Authorization: Bearer <token>".', 'missing_token');
    req.user = await auth.authenticateToken(match[1]!);
    req.log = req.log.child({ userId: req.user.id });
    next();
  });
}

/** Use after jwtAuth: only users with the "admin" role may pass. */
export const requireAdmin: RequestHandler = (req, _res, next) => {
  if (req.user?.role !== 'admin') return next(forbidden('This action requires the administrator role.', 'admin_required'));
  next();
};
