/**
 * Protecciones de la capa HTTP y registro de actividad sospechosa.
 *
 * - HTTPS obligatorio en producción (redirige lo que llegue por http).
 * - Cabeceras de seguridad, con política de contenido (CSP) en producción.
 * - CSRF: las peticiones que cambian datos solo se aceptan desde el propio sitio.
 * - Límites de peticiones por IP, con registro cuando alguien los alcanza.
 * - Registro de eventos de seguridad en la tabla securityEvents y aviso a los
 *   administradores cuando una misma IP acumula eventos en poco tiempo.
 */
import type { Express, NextFunction, Request, Response } from "express";
import { rateLimit } from "express-rate-limit";
import * as db from "../db";

const PRODUCCION = process.env.NODE_ENV === "production";

// ─── Registro de eventos ─────────────────────────────────────────────────────

export type SecurityEventType =
  | "login_failed"
  | "login_locked"
  | "otp_failed"
  | "otp_locked"
  | "rate_limited"
  | "csrf_blocked"
  | "admin_forbidden"
  | "upload_rejected"
  | "webhook_bad_signature"
  | "file_access_denied"
  | "config_warning";

async function q<T = any>(sql: string, params: any[] = []): Promise<T> {
  const inst = await db.getDb();
  if (!inst) throw new Error("DB no disponible");
  return new Promise<T>((resolve, reject) => {
    (inst as any).$client.execute(sql, params, (err: any, r: any) => (err ? reject(err) : resolve(r as T)));
  });
}

export async function ensureSecurityEventsTable(): Promise<void> {
  await q(
    `CREATE TABLE IF NOT EXISTS securityEvents (
       id INT AUTO_INCREMENT PRIMARY KEY,
       type VARCHAR(40) NOT NULL,
       ip VARCHAR(64) NULL,
       userId INT NULL,
       email VARCHAR(320) NULL,
       path VARCHAR(255) NULL,
       detail VARCHAR(500) NULL,
       createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
       KEY securityEvents_created (createdAt),
       KEY securityEvents_ip (ip, createdAt)
     )`
  );
}

/** Umbral de alerta: eventos de una misma IP en 15 minutos. */
const UMBRAL_ALERTA = 10;
const alertasEnviadas = new Map<string, number>();

export function logSecurityEvent(
  type: SecurityEventType,
  info: { req?: Request; ip?: string | null; userId?: number | null; email?: string | null; path?: string | null; detail?: string | null }
): void {
  const ip = (info.ip ?? info.req?.ip ?? null)?.slice(0, 64) ?? null;
  const path = (info.path ?? info.req?.originalUrl?.split("?")[0] ?? null)?.slice(0, 255) ?? null;
  const email = info.email ? String(info.email).toLowerCase().slice(0, 320) : null;
  const detail = info.detail ? String(info.detail).slice(0, 500) : null;
  // Una línea por evento en los registros del servidor, sin datos personales.
  console.warn(`[Seguridad] ${type} ip=${ip ?? "-"} ruta=${path ?? "-"}${detail ? ` · ${detail}` : ""}`);
  q("INSERT INTO securityEvents (type, ip, userId, email, path, detail) VALUES (?, ?, ?, ?, ?, ?)", [
    type, ip, info.userId ?? null, email, path, detail,
  ])
    .then(() => (ip ? revisarAlerta(ip) : undefined))
    .catch(() => {
      // Si la tabla no está disponible, el aviso en los registros ya quedó.
    });
}

/** Si una IP acumula muchos eventos, se avisa a los administradores (una vez por hora y IP). */
async function revisarAlerta(ip: string): Promise<void> {
  const ultima = alertasEnviadas.get(ip) ?? 0;
  if (Date.now() - ultima < 60 * 60 * 1000) return;
  const rows = await q<any[]>(
    "SELECT COUNT(*) AS n FROM securityEvents WHERE ip = ? AND createdAt > DATE_SUB(NOW(), INTERVAL 15 MINUTE)",
    [ip]
  );
  const n = Number(rows?.[0]?.n ?? 0);
  if (n < UMBRAL_ALERTA) return;
  alertasEnviadas.set(ip, Date.now());
  const { createNotification } = await import("../notifications");
  const admins = await db.getAdminUsers();
  for (const admin of admins) {
    createNotification({
      userId: admin.id,
      type: "security_alert",
      title: "Actividad sospechosa",
      message: `Una misma conexión acumuló ${n} eventos de seguridad en 15 minutos. Revisa Admin → Seguridad.`,
      link: "/admin#seguridad",
      audience: "user",
    } as any).catch(() => {});
  }
}

export async function listSecurityEvents(limit = 200) {
  const eventos = await q<any[]>(
    `SELECT id, type, ip, userId, email, path, detail, createdAt
       FROM securityEvents ORDER BY id DESC LIMIT ${Math.min(500, Math.max(1, Math.trunc(limit)))}`
  ).catch(() => []);
  const resumen = await q<any[]>(
    "SELECT type, COUNT(*) AS n FROM securityEvents WHERE createdAt > DATE_SUB(NOW(), INTERVAL 24 HOUR) GROUP BY type ORDER BY n DESC"
  ).catch(() => []);
  const ips = await q<any[]>(
    `SELECT ip, COUNT(*) AS n FROM securityEvents
      WHERE createdAt > DATE_SUB(NOW(), INTERVAL 24 HOUR) AND ip IS NOT NULL
      GROUP BY ip ORDER BY n DESC LIMIT 5`
  ).catch(() => []);
  return {
    eventos: (Array.isArray(eventos) ? eventos : []).map((e) => ({ ...e, createdAt: new Date(e.createdAt).toISOString() })),
    resumen24h: (Array.isArray(resumen) ? resumen : []).map((r) => ({ type: String(r.type), n: Number(r.n) })),
    ipsFrecuentes: (Array.isArray(ips) ? ips : []).map((r) => ({ ip: String(r.ip), n: Number(r.n) })),
  };
}

// ─── HTTPS, cabeceras y CSP ──────────────────────────────────────────────────

/**
 * Política de contenido: solo se ejecuta código del propio sitio. Lo externo
 * que la app usa de verdad: fuentes de Google, la sala de video de Daily
 * (iframe) y las imágenes del almacenamiento (cualquier https).
 */
export const CSP_PRODUCCION = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' data: blob: https:",
  "media-src 'self' blob: https:",
  "connect-src 'self' https://*.daily.co wss://*.daily.co",
  "frame-src 'self' https://*.daily.co",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "frame-ancestors 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "form-action 'self'",
  "upgrade-insecure-requests",
].join("; ");

export function applyHttpProtections(app: Express): void {
  app.set("trust proxy", 1);
  app.disable("x-powered-by");

  // HTTPS obligatorio: Railway termina el TLS y avisa del protocolo original.
  app.use((req, res, next) => {
    if (PRODUCCION && req.headers["x-forwarded-proto"] === "http") {
      const host = String(req.headers.host ?? "").replace(/[^a-zA-Z0-9.:-]/g, "");
      if (host) return res.redirect(301, `https://${host}${req.originalUrl}`);
    }
    next();
  });

  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "SAMEORIGIN");
    res.setHeader(
      "Content-Security-Policy",
      // En desarrollo Vite necesita scripts en línea para recargar en caliente.
      PRODUCCION ? CSP_PRODUCCION : "frame-ancestors 'self'; base-uri 'self'; object-src 'none'"
    );
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin-allow-popups");
    res.setHeader(
      "Permissions-Policy",
      'camera=(self "https://*.daily.co"), microphone=(self "https://*.daily.co"), display-capture=(self "https://*.daily.co"), geolocation=(), payment=(self), usb=(), interest-cohort=()'
    );
    if (PRODUCCION) res.setHeader("Strict-Transport-Security", "max-age=31536000");
    // Las respuestas de la API llevan datos personales: que no se guarden en cachés.
    if (req.path.startsWith("/api/")) res.setHeader("Cache-Control", "no-store");
    next();
  });
}

// ─── CSRF ────────────────────────────────────────────────────────────────────

/** Rutas que reciben llamadas de otros servicios (firmadas), no del navegador. */
const SIN_CSRF = ["/api/stripe/webhook", "/api/webhook/stripe", "/api/webhooks/daily", "/api/daily/webhook"];

/**
 * La cookie de sesión ya es SameSite=Lax, que impide que otro sitio la envíe en
 * un POST. Esto es una segunda capa: cualquier petición que cambia datos y que
 * el navegador marca como de otro sitio se rechaza.
 */
export function csrfGuard(req: Request, res: Response, next: NextFunction) {
  const metodo = req.method.toUpperCase();
  if (metodo === "GET" || metodo === "HEAD" || metodo === "OPTIONS") return next();
  if (!req.path.startsWith("/api/") || SIN_CSRF.some((r) => req.path.startsWith(r))) return next();

  const sitio = String(req.headers["sec-fetch-site"] ?? "");
  const origin = String(req.headers.origin ?? "");
  const host = String(req.headers["x-forwarded-host"] ?? req.headers.host ?? "");
  let ajeno = sitio === "cross-site";
  if (!ajeno && origin && origin !== "null") {
    try {
      ajeno = new URL(origin).host !== host;
    } catch {
      ajeno = true;
    }
  } else if (!ajeno && origin === "null") {
    ajeno = true;
  }
  if (ajeno) {
    logSecurityEvent("csrf_blocked", { req, detail: `origen=${origin || sitio || "?"}` });
    return res.status(403).json({ error: "Solicitud rechazada: no proviene de este sitio." });
  }
  next();
}

// ─── Límites de peticiones ───────────────────────────────────────────────────

function limitador(nombre: string, windowMs: number, max: number, mensaje: string) {
  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res) => {
      logSecurityEvent("rate_limited", { req, detail: nombre });
      res.status(429).json({ error: mensaje });
    },
  });
}

export function applyRateLimits(app: Express): void {
  // Inicio de sesión y códigos: pocos intentos por conexión.
  app.use("/api/auth", limitador("auth", 15 * 60 * 1000, 30, "Demasiados intentos. Espera unos minutos y vuelve a intentarlo."));
  // Pagos y subidas: acciones costosas.
  app.use("/api/stripe/create-checkout", limitador("checkout", 15 * 60 * 1000, 20, "Demasiados intentos de pago. Espera unos minutos."));
  app.use("/api/upload", limitador("upload", 15 * 60 * 1000, 60, "Demasiadas subidas. Espera unos minutos."));
  // Documentos privados: lectura razonable, nada de barridos.
  app.use("/api/files", limitador("files", 60 * 1000, 60, "Demasiadas solicitudes. Espera un momento."));
  // API general: holgado para la app (que agrupa peticiones), corta abusos.
  app.use("/api/trpc", limitador("api", 60 * 1000, 240, "Demasiadas solicitudes. Espera un momento."));
}

// ─── Variables de entorno ────────────────────────────────────────────────────

/**
 * Revisa al arrancar que la configuración no deje huecos. No detiene el
 * servidor (para no tumbar el sitio por un aviso), pero lo deja registrado.
 */
export function checkEnvironment(): string[] {
  const avisos: string[] = [];
  const env = process.env;
  if (!env.JWT_SECRET) avisos.push("JWT_SECRET no está definida: nadie podrá iniciar sesión.");
  else if (env.JWT_SECRET.length < 32) avisos.push("JWT_SECRET es corta (menos de 32 caracteres): usa una aleatoria y larga.");
  if (PRODUCCION) {
    for (const v of ["DATABASE_URL", "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "DAILY_API_KEY", "DAILY_WEBHOOK_SECRET", "RESEND_API_KEY"]) {
      if (!env[v]) avisos.push(`${v} no está definida.`);
    }
    if (env.STRIPE_SECRET_KEY?.startsWith("sk_test_")) avisos.push("STRIPE_SECRET_KEY es de pruebas en producción.");
    const url = env.DATABASE_URL ?? "";
    const local = /@(localhost|127\.0\.0\.1|[^/:@]*\.internal)[:/]/.test(url);
    if (url && !local && !/ssl/i.test(url)) {
      avisos.push("DATABASE_URL no pide conexión cifrada (ssl). Si la base está fuera de Railway, agrégalo.");
    }
  }
  for (const v of ["STRIPE_RECOVERY_TOKEN", "OWNER_OPEN_ID", "OAUTH_SERVER_URL", "VITE_APP_ID", "BUILT_IN_FORGE_API_KEY", "BUILT_IN_FORGE_API_URL", "VITE_FRONTEND_FORGE_API_KEY", "VITE_FRONTEND_FORGE_API_URL", "GOOGLE_REFRESH_TOKEN"]) {
    if (env[v]) avisos.push(`${v} ya no se usa: bórrala de las variables.`);
  }
  for (const a of avisos) console.warn(`[Configuración] ${a}`);
  return avisos;
}
