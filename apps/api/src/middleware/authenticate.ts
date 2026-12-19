import { createHash } from "node:crypto";
import type { Request, Response, NextFunction } from "express";
import { config } from "../lib/config";
import { redis } from "../lib/redis";
import { extractApiKey, authenticateApiKey } from "./api-key-auth";
import { verifyAccessToken } from "../lib/tokens";
import { logger } from "../lib/logger";
import type { GameSession } from "../db/queries/sessions";

export interface AuthPayload {
  sub: string; // user ID
  email: string;
  role: string;
  iss: string;
  aud: string;
  iat: number;
  exp: number;
  isImpersonated?: boolean;
  impersonatedBy?: string;
  isApiKey?: boolean;
  apiKeyId?: string;
}

// Hash the JWT so the raw bearer token (which carries user id, email and role)
// never appears in Redis keys, MONITOR output, slowlogs or RDB dumps.
export function tokenRevocationKey(token: string): string {
  return `auth:revoked:${createHash("sha256").update(token).digest("hex")}`;
}

// Fails open on Redis errors (same policy as anti-cheat.ts) so an outage does not lock out valid tokens.
async function isTokenRevoked(token: string): Promise<boolean> {
  try {
    return Boolean(await redis.get(tokenRevocationKey(token)));
  } catch (err) {
    logger.warn("Redis unavailable during token revocation check; failing open", {
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

export function tokenTtlSeconds(payload: { exp: number }): number {
  return Math.max(1, payload.exp - Math.floor(Date.now() / 1000));
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthPayload;
      session?: GameSession;
      sessionId?: string;
      rawBody?: Buffer;
    }
  }
}

declare module "http" {
  interface IncomingMessage {
    rawBody?: Buffer;
  }
}

export async function authenticate(req: Request, res: Response, next: NextFunction): Promise<void> {
  // Check for personal API key first
  const apiKey = extractApiKey(req);
  if (apiKey) {
    const handled = await authenticateApiKey(apiKey, req, res, next);
    if (handled) return;
  }

  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;

  if (!token) {
    res.status(401).json({ error: "No token provided" });
    return;
  }

  try {
    // verifyAccessToken enforces HS256 algorithm validation; algorithm confusion attacks are impossible
    const payload = verifyAccessToken(token) as unknown as AuthPayload & {
      iss?: string;
      aud?: string;
    };

    if (payload.iss !== config.JWT_ISSUER || payload.aud !== config.JWT_AUDIENCE) {
      res.status(401).json({ error: "Invalid or expired token" });
      return;
    }

    if (await isTokenRevoked(token)) {
      res.status(401).json({ error: "Invalid or expired token" });
      return;
    }

    // Server-side enforcement: Impersonated sessions cannot perform mutating actions
    if (payload.isImpersonated) {
      const isExit = req.path.endsWith("/impersonate-exit");
      if (!["GET", "HEAD", "OPTIONS"].includes(req.method) && !isExit) {
        res.status(403).json({
          error: "Impersonated sessions cannot perform mutating actions (read-only mode)",
          code: "IMPERSONATION_READ_ONLY",
        });
        return;
      }
    }

    req.user = payload;
    next();
  } catch (err) {
    logger.warn("JWT verification failed in authenticate()", {
      error: err instanceof Error ? err.message : String(err),
    });
    res.status(401).json({ error: "Invalid or expired token" });
  }
}

export async function optionalAuth(
  req: Request,
  _res: Response,
  next: NextFunction
): Promise<void> {
  const apiKey = extractApiKey(req);
  if (apiKey) {
    try {
      const handled = await authenticateApiKey(apiKey, req, _res, next, { optional: true });
      if (handled) return;
    } catch (err) {
      logger.debug("API key authentication failed in optionalAuth() — continuing without user context", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;

  if (token) {
    try {
      // verifyAccessToken enforces HS256 algorithm validation; algorithm confusion attacks are impossible
      const payload = verifyAccessToken(token) as unknown as AuthPayload & {
        iss?: string;
        aud?: string;
      };

      if (payload.iss !== config.JWT_ISSUER || payload.aud !== config.JWT_AUDIENCE) {
        next();
        return;
      }

      const revoked = await redis.get(tokenRevocationKey(token));
      if (!revoked) {
        req.user = payload;
      }
    } catch (err) {
      logger.debug("JWT verification failed in optionalAuth() — continuing without user context", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  next();
}

export const authenticateOptional = optionalAuth;
