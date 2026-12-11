import { randomInt } from "node:crypto";
import type { Request, Response } from "express";
import { Router } from "express";
import { COOKIE_NAME, SESSION_MS } from "@shared/const";
import { ageFromBirthDate, MIN_AGE_YEARS } from "@shared/policies";
import { getSessionCookieOptions } from "./cookies";
import { sdk } from "./sdk";
import * as db from "../db";
import { getDb } from "../db";
import bcrypt from "bcryptjs";
import { logSecurityEvent } from "./security";

export const emailAuthRouter = Router();

// ── POST /api/auth/email/login-password — LOGIN con contraseña (profesionales) ─
/**
 * Bloqueo por cuenta: el límite por conexión no frena a quien prueba
 * contraseñas desde muchas IP. Tras 5 fallos en 15 minutos la cuenta no acepta
 * contraseña durante 15 minutos (el acceso con código sigue disponible).
 */
const MAX_PASSWORD_FAILURES = 5;
const passwordFailures = new Map<string, { count: number; until: number; resetAt: number }>();

emailAuthRouter.post("/login-password", async (req: Request, res: Response) => {
  const { email, password } = (req.body ?? {}) as { email?: unknown; password?: unknown };

  if (typeof email !== "string" || typeof password !== "string" || !email.trim() || !password) {
    return res.status(400).json({ error: "Email y contraseña son requeridos" });
  }
  if (email.length > 320 || password.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: "Email inválido" });
  }

  const correo = email.toLowerCase().trim();
  const ahora = Date.now();
  const estado = passwordFailures.get(correo);
  if (estado && ahora < estado.until) {
    logSecurityEvent("login_locked", { req, email: correo });
    return res.status(429).json({ error: "Demasiados intentos con esta cuenta. Espera 15 minutos o entra con un código por correo." });
  }

  const user = await db.getUserByEmail(correo);

  // Timing-safe: always run compare to prevent user enumeration
  const hash = user?.password ?? "$2b$10$invalidhashpaddingtomatchtime00000000000000000000";
  const valid = await bcrypt.compare(password, hash);

  if (!user || !user.password || !valid) {
    const vigente = estado && ahora < estado.resetAt ? estado : { count: 0, until: 0, resetAt: ahora + 15 * 60 * 1000 };
    vigente.count += 1;
    if (vigente.count >= MAX_PASSWORD_FAILURES) vigente.until = ahora + 15 * 60 * 1000;
    passwordFailures.set(correo, vigente);
    logSecurityEvent(vigente.count >= MAX_PASSWORD_FAILURES ? "login_locked" : "login_failed", { req, email: correo, detail: `fallo ${vigente.count}` });
    return res.status(401).json({ error: "Credenciales incorrectas" });
  }
  passwordFailures.delete(correo);

  const openId = user.openId as string;
  const fullName = (user.name as string) ?? "";

  const sessionToken = await sdk.createSessionToken(openId, {
    name: fullName,
    expiresInMs: SESSION_MS,
  });

  const cookieOptions = getSessionCookieOptions(req);
  res.cookie(COOKIE_NAME, sessionToken, { ...cookieOptions, maxAge: SESSION_MS });

  let destination = "/dashboard";
  if (user.role === "professional") destination = "/panel-profesional";
  else if (user.role === "admin") destination = "/admin";

  return res.json({ success: true, redirectTo: destination });
});

// ── POST /api/auth/email/request-otp — LOGIN (el usuario debe existir) ────────
emailAuthRouter.post("/request-otp", async (req: Request, res: Response) => {
  const { email } = req.body as { email?: string };

  if (!email?.trim()) {
    return res.status(400).json({ error: "El email es requerido" });
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: "Email inválido" });
  }

  const dbConn = await getDb();
  if (!dbConn) return res.status(500).json({ error: "DB no disponible" });
  const client = (dbConn as any).$client;

  // Verificar que el usuario exista
  const existingUser = await new Promise<any>((resolve) => {
    client.execute(
      "SELECT id, name FROM users WHERE email = ? LIMIT 1",
      [email],
      (err: any, results: any) => resolve(Array.isArray(results) ? results[0] : null)
    );
  });

  if (!existingUser) {
    return res.status(400).json({ error: "Este correo no está registrado", notRegistered: true });
  }

  // Rate limit: max 3 OTPs por email en la última hora
  const recentRows = await new Promise<any[]>((resolve) => {
    client.execute(
      "SELECT COUNT(*) as cnt FROM emailOtps WHERE email = ? AND createdAt > DATE_SUB(NOW(), INTERVAL 1 HOUR)",
      [email],
      (err: any, results: any) => resolve(Array.isArray(results) ? results : [])
    );
  });
  if (Number(recentRows[0]?.cnt) >= 3) {
    return res.status(429).json({ error: "Demasiados intentos. Espera una hora." });
  }

  // Invalidar OTPs anteriores no usados para este email
  await new Promise<void>((resolve) => {
    client.execute(
      "UPDATE emailOtps SET used = TRUE WHERE email = ? AND used = FALSE",
      [email],
      () => resolve()
    );
  });

  // Derivar nombre del usuario almacenado en BD
  const parts = (existingUser.name ?? "").split(" ");
  const firstName = parts[0] ?? "Usuario";
  const lastName = parts.slice(1).join(" ") ?? "";

  // Generar código de 6 dígitos
  const code = randomInt(100000, 1000000).toString(); // generador criptográfico, no Math.random
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
  const expiresStr = expiresAt.toISOString().slice(0, 19).replace("T", " ");

  await new Promise<void>((resolve, reject) => {
    client.execute(
      "INSERT INTO emailOtps (email, code, firstName, lastName, expiresAt) VALUES (?, ?, ?, ?, ?)",
      [email, code, firstName, lastName, expiresStr],
      (err: any) => { if (err) reject(err); else resolve(); }
    );
  });

  const { sendOtpEmail } = await import("../email");
  await sendOtpEmail({ email, firstName, code });

  return res.json({ success: true });
});

// ── POST /api/auth/email/register-otp — REGISTRO (crea nuevos usuarios) ───────
emailAuthRouter.post("/register-otp", async (req: Request, res: Response) => {
  const { firstName, lastName, email, birthDate, acceptedTerms } = req.body as {
    firstName?: string;
    lastName?: string;
    email?: string;
    birthDate?: string;
    acceptedTerms?: boolean;
  };

  if (!firstName?.trim() || !lastName?.trim() || !email?.trim()) {
    return res.status(400).json({ error: "Datos incompletos" });
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: "Email inválido" });
  }
  // Mayoría de edad y aceptación de términos: se validan aquí, no solo en el
  // formulario, para que no se puedan saltar llamando al servidor directo.
  const edad = typeof birthDate === "string" ? ageFromBirthDate(birthDate) : null;
  if (edad === null || edad > 120) {
    return res.status(400).json({ error: "Indica tu fecha de nacimiento." });
  }
  if (edad < MIN_AGE_YEARS) {
    return res.status(400).json({ error: `Debes tener al menos ${MIN_AGE_YEARS} años para crear una cuenta.` });
  }
  if (acceptedTerms !== true) {
    return res.status(400).json({ error: "Debes aceptar los Términos y Condiciones para crear tu cuenta." });
  }

  const dbConn = await getDb();
  if (!dbConn) return res.status(500).json({ error: "DB no disponible" });
  const client = (dbConn as any).$client;

  // Rate limit: max 3 OTPs por email en la última hora
  const recentRows = await new Promise<any[]>((resolve) => {
    client.execute(
      "SELECT COUNT(*) as cnt FROM emailOtps WHERE email = ? AND createdAt > DATE_SUB(NOW(), INTERVAL 1 HOUR)",
      [email],
      (err: any, results: any) => resolve(Array.isArray(results) ? results : [])
    );
  });
  if (Number(recentRows[0]?.cnt) >= 3) {
    return res.status(429).json({ error: "Demasiados intentos. Espera una hora." });
  }

  // Invalidar OTPs anteriores no usados para este email
  await new Promise<void>((resolve) => {
    client.execute(
      "UPDATE emailOtps SET used = TRUE WHERE email = ? AND used = FALSE",
      [email],
      () => resolve()
    );
  });

  // Generar código de 6 dígitos
  const code = randomInt(100000, 1000000).toString(); // generador criptográfico, no Math.random
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
  const expiresStr = expiresAt.toISOString().slice(0, 19).replace("T", " ");

  await new Promise<void>((resolve, reject) => {
    client.execute(
      "INSERT INTO emailOtps (email, code, firstName, lastName, expiresAt, birthDate, acceptedTerms) VALUES (?, ?, ?, ?, ?, ?, 1)",
      [email, code, firstName.trim(), lastName.trim(), expiresStr, birthDate],
      (err: any) => { if (err) reject(err); else resolve(); }
    );
  });

  const { sendOtpEmail } = await import("../email");
  await sendOtpEmail({ email, firstName: firstName.trim(), code });

  return res.json({ success: true });
});

// ── POST /api/auth/email/verify-otp ──────────────────────────────────────────
const MAX_OTP_FAILURES = 5;
const otpFailures = new Map<string, { count: number; resetAt: number }>();

emailAuthRouter.post("/verify-otp", async (req: Request, res: Response) => {
  const { email, code } = req.body as { email?: string; code?: string };

  if (!email?.trim() || !code?.trim()) {
    return res.status(400).json({ error: "Datos incompletos" });
  }

  const dbConn = await getDb();
  if (!dbConn) return res.status(500).json({ error: "DB no disponible" });
  const client = (dbConn as any).$client;

  // Verificar OTP válido y no expirado
  const otpRows = await new Promise<any[]>((resolve) => {
    client.execute(
      "SELECT * FROM emailOtps WHERE email = ? AND code = ? AND used = FALSE AND expiresAt > NOW() LIMIT 1",
      [email, code],
      (err: any, results: any) => resolve(Array.isArray(results) ? results : [])
    );
  });

  if (otpRows.length === 0) {
    // Un código de 6 dígitos se adivina probando. El límite por IP no basta
    // (se reparte entre muchas conexiones): al quinto fallo para un mismo
    // correo se anulan sus códigos vigentes y hay que pedir uno nuevo.
    const ahora = Date.now();
    const intento = otpFailures.get(email.toLowerCase().trim());
    const fallos = intento && ahora < intento.resetAt ? intento.count + 1 : 1;
    otpFailures.set(email.toLowerCase().trim(), { count: fallos, resetAt: intento && ahora < intento.resetAt ? intento.resetAt : ahora + 10 * 60 * 1000 });
    logSecurityEvent(fallos >= MAX_OTP_FAILURES ? "otp_locked" : "otp_failed", { req, email: email.toLowerCase().trim(), detail: `fallo ${fallos}` });
    if (fallos >= MAX_OTP_FAILURES) {
      otpFailures.delete(email.toLowerCase().trim());
      await new Promise<void>((resolve) => {
        client.execute("UPDATE emailOtps SET used = TRUE WHERE email = ? AND used = FALSE", [email], () => resolve());
      });
      return res.status(429).json({ error: "Demasiados intentos. Solicita un código nuevo." });
    }
    return res.status(400).json({ error: "Código inválido o expirado" });
  }
  otpFailures.delete(email.toLowerCase().trim());

  const otp = otpRows[0];

  // Marcar OTP como usado
  await new Promise<void>((resolve) => {
    client.execute("UPDATE emailOtps SET used = TRUE WHERE id = ?", [otp.id], () => resolve());
  });

  // El código prueba que quien entra es el dueño del correo. Si la cuenta se
  // creó con contraseña sin comprobar el correo (alta de asesores), esa
  // contraseña pudo ponerla otra persona: se anula.
  await new Promise<void>((resolve) => {
    client.execute(
      // También se anulan las sesiones abiertas con esa contraseña.
      "UPDATE users SET password = NULL, emailUnverified = 0, sessionsValidAfter = ? WHERE email = ? AND emailUnverified = 1",
      [Math.floor(Date.now() / 1000), email],
      () => resolve()
    );
  });

  // Detectar si es usuario nuevo antes del upsert
  const openId = `email:${email}`;
  const existingUser = await db.getUserByOpenId(openId).catch(() => null);
  const isNewUser = !existingUser;

  // Upsert usuario — mismo patrón que oauth.ts
  const fullName = `${otp.firstName} ${otp.lastName}`.trim();
  await db.upsertUser({
    openId,
    email,
    name: fullName,
    loginMethod: "email",
    lastSignedIn: new Date(),
  });

  // Datos del registro (solo vienen en el alta): se guardan una vez.
  if (otp.birthDate || otp.acceptedTerms) {
    const nacimiento = otp.birthDate
      ? (otp.birthDate instanceof Date ? otp.birthDate.toISOString().slice(0, 10) : String(otp.birthDate).slice(0, 10))
      : null;
    await new Promise<void>((resolve) => {
      client.execute(
        `UPDATE users
            SET birthDate = COALESCE(birthDate, ?),
                acceptedTermsAt = COALESCE(acceptedTermsAt, IF(?, NOW(), NULL))
          WHERE email = ?`,
        [nacimiento, otp.acceptedTerms ? 1 : 0, email],
        (err: any) => { if (err) console.error("[Email OTP] datos de registro:", err?.message); resolve(); }
      );
    });
  }

  // Debug: buscar también por email para ver si el problema es el openId
  const userByEmail = await new Promise<any>((resolve) => {
    client.execute(
      "SELECT id, openId, email FROM users WHERE email = ? LIMIT 1",
      [email],
      (err: any, results: any) => resolve(Array.isArray(results) ? results[0] ?? null : null)
    );
  });

  const dbClient = (dbConn as any).$client;
  const selectUser = () => new Promise<any>((resolve) => {
    dbClient.execute(
      "SELECT id, role, name, email FROM users WHERE openId = ? LIMIT 1",
      [openId],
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
        [email],
        (err: any, results: any) => resolve(Array.isArray(results) ? results[0] ?? null : null)
      );
    });
    if (dbUser) {
      // Actualizar openId para futuros logins por email
      await new Promise<void>((resolve) => {
        client.execute(
          "UPDATE users SET openId = ? WHERE id = ?",
          [openId, dbUser.id],
          () => resolve()
        );
      });
    }
  }
  if (!dbUser) {
    console.error("[Email OTP] Usuario no encontrado ni por openId ni por email");
    return res.status(500).json({ error: "Error al crear la sesión. Por favor intenta de nuevo." });
  }

  // Crear sesión JWT — mismo patrón que oauth.ts
  const sessionToken = await sdk.createSessionToken(openId, {
    name: fullName,
    expiresInMs: SESSION_MS,
  });

  // Setear cookie — mismo patrón que oauth.ts
  const cookieOptions = getSessionCookieOptions(req);
  res.cookie(COOKIE_NAME, sessionToken, { ...cookieOptions, maxAge: SESSION_MS });

  // Destino siempre determinado por el rol
  let destination = "/dashboard";
  if (dbUser.role === "professional") destination = "/panel-profesional";
  else if (dbUser.role === "admin") destination = "/admin";

  // Emails de bienvenida solo para usuarios nuevos (fire-and-forget)
  if (isNewUser) {
    const { sendWelcomeEmail, sendAdminNewUserRegistration } = await import("../email");
    sendWelcomeEmail({ userEmail: email, userName: otp.firstName }).catch(() => {});
    const adminEmail = process.env.ADMIN_EMAIL ?? "marketingdedsm@gmail.com";
    sendAdminNewUserRegistration({
      userName: fullName,
      userEmail: email,
      adminEmails: [adminEmail],
    }).catch(() => {});
  }

  return res.json({ success: true, redirectTo: destination });
});
