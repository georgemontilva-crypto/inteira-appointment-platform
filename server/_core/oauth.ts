import { randomBytes } from "node:crypto";
import { parse as parseCookieHeader } from "cookie";
import { COOKIE_NAME, SESSION_MS } from "@shared/const";
import type { Express, Request, Response } from "express";
import * as db from "../db";
import { getSessionCookieOptions } from "./cookies";
import { sdk } from "./sdk";

const OAUTH_STATE_COOKIE = "oauth_state";
const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_USERINFO_URL = "https://www.googleapis.com/oauth2/v3/userinfo";

function getGoogleRedirectUri(req: Request): string {
  const proto = req.headers["x-forwarded-proto"] ?? req.protocol;
  const host = req.headers["x-forwarded-host"] ?? req.headers.host;
  return `${proto}://${host}/api/auth/google/callback`;
}

export function registerOAuthRoutes(app: Express) {
  // ── Google OAuth: iniciar flujo ──────────────────────────────────────────────
  app.get("/api/auth/google", (req: Request, res: Response) => {
    const clientId = process.env.GOOGLE_CLIENT_ID;
    if (!clientId) {
      return res.status(500).json({ error: "Google OAuth not configured. Set GOOGLE_CLIENT_ID." });
    }

    const redirectUri = getGoogleRedirectUri(req);
    const returnTo = (req.query.returnTo as string) ?? "/dashboard";
    // Valor aleatorio ligado a este navegador: el regreso de Google solo se
    // acepta si trae el mismo. Sin esto, alguien podía hacer que otra persona
    // terminara con la sesión iniciada en una cuenta ajena (CSRF de login).
    const nonce = randomBytes(24).toString("base64url");
    res.cookie(OAUTH_STATE_COOKIE, nonce, {
      httpOnly: true, sameSite: "lax", secure: getSessionCookieOptions(req).secure, path: "/", maxAge: 10 * 60 * 1000,
    });
    const state = Buffer.from(JSON.stringify({ returnTo, nonce })).toString("base64url");

    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "openid email profile",
      state,
      access_type: "offline",
      prompt: "select_account",
    });

    return res.redirect(`${GOOGLE_AUTH_URL}?${params.toString()}`);
  });

  // ── Google OAuth: callback ───────────────────────────────────────────────────
  app.get("/api/auth/google/callback", async (req: Request, res: Response) => {
    const { code, state, error } = req.query as Record<string, string>;

    if (error || !code) {
      console.error("[Google OAuth] Error or missing code:", error);
      return res.redirect("/?error=auth_failed");
    }

    let returnTo = "/dashboard";
    let nonce = "";
    try {
      if (state) {
        const decoded = JSON.parse(Buffer.from(state, "base64url").toString());
        if (decoded.returnTo) returnTo = decoded.returnTo;
        if (typeof decoded.nonce === "string") nonce = decoded.nonce;
      }
    } catch {
      // ignore malformed state
    }
    const esperado = parseCookieHeader(req.headers.cookie ?? "")[OAUTH_STATE_COOKIE] ?? "";
    res.clearCookie(OAUTH_STATE_COOKIE, { path: "/" });
    if (!nonce || !esperado || nonce !== esperado) {
      console.warn("[Google OAuth] state no coincide; se rechaza el inicio de sesión");
      return res.redirect("/login?error=auth_failed");
    }

    try {
      const clientId = process.env.GOOGLE_CLIENT_ID!;
      const clientSecret = process.env.GOOGLE_CLIENT_SECRET!;
      const redirectUri = getGoogleRedirectUri(req);

      // 1. Intercambiar code por tokens
      const tokenRes = await fetch(GOOGLE_TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code,
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: redirectUri,
          grant_type: "authorization_code",
        }),
      });

      const tokenData = (await tokenRes.json()) as {
        access_token?: string;
        error?: string;
      };

      if (!tokenData.access_token) {
        console.error("[Google OAuth] Token exchange failed:", tokenData?.error ?? "unknown error");
        return res.redirect("/?error=token_exchange_failed");
      }

      // 2. Obtener información del usuario
      const userInfoRes = await fetch(GOOGLE_USERINFO_URL, {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
      });

      const userInfo = (await userInfoRes.json()) as {
        sub: string;       // Google user ID (openId)
        email: string;
        name?: string;
        picture?: string;
        email_verified?: boolean;
      };

      // Solo correos que Google da por verificados: la cuenta se enlaza por
      // correo, y uno sin verificar permitiría entrar a la cuenta de otro.
      if (userInfo.email_verified === false) {
        console.warn("[Google OAuth] correo sin verificar; se rechaza");
        return res.redirect("/login?error=auth_failed");
      }

      if (!userInfo.sub || !userInfo.email) {
        console.error("[Google OAuth] Missing user info:", userInfo);
        return res.redirect("/?error=missing_user_info");
      }

      // Google acaba de probar quién es el dueño del correo: una contraseña
      // puesta antes sin verificar el correo deja de valer.
      {
        const inst = await db.getDb();
        await new Promise<void>((resolve) => {
          (inst as any).$client.execute(
            "UPDATE users SET password = NULL, emailUnverified = 0, sessionsValidAfter = ? WHERE email = ? AND emailUnverified = 1",
            [Math.floor(Date.now() / 1000), userInfo.email],
            () => resolve()
          );
        });
      }

      // 3. Upsert usuario en la base de datos
      const existingUser = await db.getUserByOpenId(`google:${userInfo.sub}`).catch(() => null);
      const isNewUser = !existingUser;

      await db.upsertUser({
        openId: `google:${userInfo.sub}`,
        email: userInfo.email,
        name: userInfo.name ?? null,
        loginMethod: "google",
        lastSignedIn: new Date(),
        profileImage: userInfo.picture ?? null,
      });

      // 3b. Verificar que el usuario quedó persistido antes de emitir cookie
      const dbInstance = await db.getDb();
      const client = (dbInstance as any).$client;
      const selectUser = () => new Promise<any>((resolve) => {
        client.execute(
          "SELECT id, role, name, email FROM users WHERE openId = ? LIMIT 1",
          [`google:${userInfo.sub}`],
          (err: any, results: any) => resolve(Array.isArray(results) ? results[0] ?? null : null)
        );
      });

      let dbUser = await selectUser();
      if (!dbUser) {
        await new Promise(r => setTimeout(r, 1500));
        dbUser = await selectUser();
      }
      if (!dbUser) {
        // Último intento: buscar por email (el usuario puede tener openId diferente)
        dbUser = await new Promise<any>((resolve) => {
          client.execute(
            "SELECT id, role, name, email FROM users WHERE email = ? LIMIT 1",
            [userInfo.email],
            (err: any, results: any) => resolve(Array.isArray(results) ? results[0] ?? null : null)
          );
        });
        if (dbUser) {
          console.log("[Google OAuth] Found user by email fallback, id:", dbUser.id);
          // Actualizar openId para futuros logins con Google
          await new Promise<void>((resolve) => {
            client.execute(
              "UPDATE users SET openId = ? WHERE id = ?",
              [`google:${userInfo.sub}`, dbUser.id],
              () => resolve()
            );
          });
        }
      }
      if (!dbUser) {
        console.error("[Google OAuth] Usuario no encontrado ni por openId ni por email");
        console.error("[OAuth] auth_failed: la cuenta no quedó guardada");
        return res.redirect("/?error=auth_failed");
      }

      // Destino siempre determinado por el rol — ignorar cualquier returnTo externo
      let destination = "/dashboard";
      if (dbUser.role === "professional") destination = "/panel-profesional";
      else if (dbUser.role === "admin") destination = "/admin";

      // 3c. Emails para usuarios nuevos (fire-and-forget)
      if (isNewUser && userInfo.email) {
        const { sendWelcomeEmail, sendAdminNewUserRegistration } = await import("../email");
        sendWelcomeEmail({
          userEmail: userInfo.email,
          userName: userInfo.name ?? userInfo.email,
        }).catch(() => {});
        const adminEmail = process.env.ADMIN_EMAIL ?? "marketingdedsm@gmail.com";
        sendAdminNewUserRegistration({
          userName: userInfo.name ?? userInfo.email,
          userEmail: userInfo.email,
          adminEmails: [adminEmail],
        }).catch(() => {});
      }

      // 4. Crear sesión JWT
      const sessionToken = await sdk.createSessionToken(`google:${userInfo.sub}`, {
        name: userInfo.name ?? userInfo.email,
        expiresInMs: SESSION_MS,
      });

      const cookieOptions = getSessionCookieOptions(req);
      res.cookie(COOKIE_NAME, sessionToken, { ...cookieOptions, maxAge: SESSION_MS });
      console.log("[Google OAuth] Cookie set, redirecting to:", destination);
      // (No se registran las cabeceras de respuesta: llevan la cookie de sesión.)

      // Delay redirect by 300ms so the browser has time to persist the Set-Cookie
      // header before navigating. A 302 or instant meta-refresh can race against
      // cookie processing in Safari/Chrome on cross-origin OAuth flows.
      const safeReturnTo = destination;
      // Esta página lleva un script en línea: se autoriza solo ese script con
      // un nonce de un solo uso, sin relajar la política del resto del sitio.
      const nonce = randomBytes(16).toString("base64");
      res.setHeader(
        "Content-Security-Policy",
        `default-src 'self'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src 'self' https: data:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'`
      );
      // JSON.stringify no escapa "<": así "</script>" no puede cerrar el bloque.
      const destinoJs = JSON.stringify(safeReturnTo).replace(/</g, "\\u003c");
      return res.send(`<!DOCTYPE html>
<html>
<head><meta charset="UTF-8"><title>Iniciando sesión...</title></head>
<body style="font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;background:#f9fafb;">
  <div style="text-align:center;">
    <img src="/media/imagenes%20carrusel/Inteira-Verde-1.webp" style="height:40px;margin-bottom:16px;" />
    <p style="color:#6b7280;font-size:14px;">Iniciando sesión...</p>
  </div>
  <script nonce="${nonce}">
    setTimeout(function() {
      window.location.replace(${destinoJs});
    }, 800);
  </script>
</body>
</html>`);
    } catch (err) {
      console.error("[Google OAuth] Callback failed:", err);
      return res.redirect("/?error=auth_failed");
    }
  });

  // ── Mantener compatibilidad con ruta antigua (redirige a Google) ─────────────
  app.get("/api/oauth/callback", (_req: Request, res: Response) => {
    res.redirect("/api/auth/google");
  });
}
