import { COOKIE_NAME, SESSION_MS, SESSION_RENEW_AFTER_MS } from "@shared/const";
import { ForbiddenError } from "@shared/_core/errors";
import { parse as parseCookieHeader } from "cookie";
import type { Request, Response } from "express";
import { getSessionCookieOptions } from "./cookies";
import { SignJWT, jwtVerify } from "jose";
import type { User } from "../../drizzle/schema";
import * as db from "../db";
import { ENV } from "./env";

/**
 * Las sesiones anteriores a este cambio duraban un año y no llevaban fecha de
 * emisión, así que no se podían revocar. Se siguen aceptando hasta esta fecha
 * (y se cambian por una nueva en cuanto se usan); después dejan de valer.
 */
const LEGACY_SESSION_CUTOFF_MS = Date.UTC(2027, 0, 15);

// Utility function
const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;

export type SessionPayload = {
  openId: string;
  appId: string;
  name: string;
};

class SDKServer {
  private parseCookies(cookieHeader: string | undefined) {
    if (!cookieHeader) {
      return new Map<string, string>();
    }
    const parsed = parseCookieHeader(cookieHeader);
    return new Map(Object.entries(parsed));
  }

  private getSessionSecret() {
    const secret = ENV.cookieSecret;
    if (!secret) {
      throw new Error("JWT_SECRET is not configured");
    }
    return new TextEncoder().encode(secret);
  }

  /**
   * Create a session token for a user openId
   */
  async createSessionToken(
    openId: string,
    options: { expiresInMs?: number; name?: string } = {}
  ): Promise<string> {
    return this.signSession(
      {
        openId,
        appId: ENV.appId || "inteira",
        name: options.name || "",
      },
      options
    );
  }

  async signSession(
    payload: SessionPayload,
    options: { expiresInMs?: number } = {}
  ): Promise<string> {
    const issuedAt = Date.now();
    const expiresInMs = options.expiresInMs ?? SESSION_MS;
    const expirationSeconds = Math.floor((issuedAt + expiresInMs) / 1000);
    const secretKey = this.getSessionSecret();

    return new SignJWT({
      openId: payload.openId,
      appId: payload.appId,
      name: payload.name,
    })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setIssuedAt(Math.floor(issuedAt / 1000))
      .setExpirationTime(expirationSeconds)
      .sign(secretKey);
  }

  async verifySession(
    cookieValue: string | undefined | null
  ): Promise<{ openId: string; appId: string; name: string; issuedAt: number | null } | null> {
    if (!cookieValue) {
      console.warn("[Auth] Missing session cookie");
      return null;
    }

    try {
      const secretKey = this.getSessionSecret();
      const { payload } = await jwtVerify(cookieValue, secretKey, {
        algorithms: ["HS256"],
      });
      const { openId, appId, name } = payload as Record<string, unknown>;

      if (
        !isNonEmptyString(openId) ||
        !isNonEmptyString(appId) ||
        !isNonEmptyString(name)
      ) {
        console.warn("[Auth] Session payload missing required fields");
        return null;
      }

      const iat = typeof payload.iat === "number" ? payload.iat : null;
      return { openId, appId, name, issuedAt: iat };
    } catch (error) {
      console.warn("[Auth] Session verification failed", String(error));
      return null;
    }
  }

  async authenticateRequest(req: Request): Promise<User> {
    const cookies = this.parseCookies(req.headers.cookie);
    const sessionCookie = cookies.get(COOKIE_NAME);
    const session = await this.verifySession(sessionCookie);

    if (!session) {
      throw ForbiddenError("Invalid session cookie");
    }

    const signedInAt = new Date();
    let user = await db.getUserByOpenId(session.openId);

    if (!user) {
      throw ForbiddenError("User not found. Please sign in again.");
    }

    // Revocación: "cerrar sesión en todos los dispositivos" guarda el momento
    // en la cuenta, y toda sesión emitida antes deja de valer.
    const validAfter = Number((user as any).sessionsValidAfter ?? 0);
    if (session.issuedAt === null) {
      if (validAfter > 0 || Date.now() > LEGACY_SESSION_CUTOFF_MS) {
        throw ForbiddenError("Session expired. Please sign in again.");
      }
    } else if (session.issuedAt < validAfter) {
      throw ForbiddenError("Session revoked. Please sign in again.");
    }
    (req as any).__session = { openId: session.openId, name: session.name, issuedAt: session.issuedAt };

    await db.upsertUser({
      openId: user.openId,
      email: user.email,
      lastSignedIn: signedInAt,
    });

    return user;
  }
}

/**
 * Sesión deslizante: si la cookie tiene más de un día (o es de las antiguas,
 * sin fecha de emisión) se cambia por una nueva de 30 días. Quien usa la app
 * no vuelve a iniciar sesión; una sesión abandonada caduca sola.
 */
export async function renewSessionIfStale(req: Request, res: Response): Promise<void> {
  const s = (req as any).__session as { openId: string; name: string; issuedAt: number | null } | undefined;
  if (!s || res.headersSent) return;
  const edadMs = s.issuedAt === null ? Infinity : Date.now() - s.issuedAt * 1000;
  if (edadMs < SESSION_RENEW_AFTER_MS) return;
  const token = await sdk.createSessionToken(s.openId, { name: s.name, expiresInMs: SESSION_MS });
  res.cookie(COOKIE_NAME, token, { ...getSessionCookieOptions(req), maxAge: SESSION_MS });
}

/** Invalida todas las sesiones emitidas hasta este momento para una cuenta. */
export async function revokeAllSessions(userId: number): Promise<void> {
  const inst = await db.getDb();
  if (!inst) throw new Error("DB no disponible");
  await new Promise<void>((resolve, reject) => {
    (inst as any).$client.execute(
      "UPDATE users SET sessionsValidAfter = ? WHERE id = ?",
      [Math.floor(Date.now() / 1000), userId],
      (err: any) => (err ? reject(err) : resolve())
    );
  });
}

export const sdk = new SDKServer();
