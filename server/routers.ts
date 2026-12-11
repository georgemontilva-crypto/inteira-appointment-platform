import { modalidadesEfectivas, etiquetaModalidad } from "./modalidad";
import { randomBytes } from "crypto";
import bcrypt from "bcryptjs";
import { COOKIE_NAME, SESSION_MS } from "@shared/const";
import { sdk, revokeAllSessions } from "./_core/sdk";
import { checkEnvironment, listSecurityEvents, logSecurityEvent } from "./_core/security";
import { getStorageMigrationStatus, startStorageCopy, startStorageSwitch } from "./storageMigration";
import { claimPrivateFiles, countLegacyPublicCopies, isPrivateFileRef, purgeLegacyPublicCopies } from "./privateFiles";

/** Solo direcciones web (http/https). z.string().url() aceptaba "javascript:…". */
const esWeb = (v: string) => /^https?:\/\/[^\s]+$/i.test(v) && z.string().url().safeParse(v).success;
const webUrl = (mensaje = "Dirección inválida") => z.string().max(1000).refine(esWeb, { message: mensaje });
/** Enlace interno ("/ruta") o dirección web. */
const enlace = (mensaje = "Enlace inválido") =>
  z.string().max(1000).refine((v) => v === "" || /^\/(?!\/)[^\s]*$/.test(v) || esWeb(v), { message: mensaje });

/** Documento: una referencia privada (/api/files/…) o, en registros antiguos, una URL web. */
const docRef = (mensaje = "Documento inválido") =>
  z.string().max(500).refine((v) => isPrivateFileRef(v) || esWeb(v), { message: mensaje });
import { ageFromBirthDate, MIN_AGE_YEARS } from "@shared/policies";
import { getSessionCookieOptions } from "./_core/cookies";
import { systemRouter } from "./_core/systemRouter";
import { publicProcedure, protectedProcedure, router } from "./_core/trpc";
import * as db from "./db";
import { eq } from "drizzle-orm";
import { users } from "../drizzle/schema";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { appointmentRouter } from "./routers-appointments";
import { locationRouter } from "./routers-locations";
import { sendProfessionalApproval, sendAdminNewProfessionalRequest, sendProfessionalApplicationReceived } from "./email";
import {
  createNotification,
  getUnreadNotifications,
  getUnreadCount,
  markAllRead,
  markOneRead,
} from "./notifications";
import {
  getUserCreditBalance,
  getAllBatches,
  getActiveBatches,
  getNextExpirationDate,
  getCreditTransactions,
  addCreditBatch,
  expireTimedOutBatches,
  CREDIT_COSTS,
  type CreditSource,
} from "./credits";

// Validation schemas
const specialtySchema = z.object({
  name: z.string().min(1).max(100),
  description: z.string().max(1000).optional(),
  icon: z.string().max(100).optional(),
});

const subscriptionPlanSchema = z.object({
  name: z.string().min(1).max(100),
  description: z.string().max(1000).optional(),
  price: z.string().max(20),
  currency: z.string().max(10).default("MXN"),
  billingPeriod: z.enum(["monthly", "yearly"]),
  maxAppointmentsPerMonth: z.number().optional(),
  maxMinutesPerAppointment: z.number().optional(),
  features: z.record(z.string(), z.any()).optional(),
});

const professionalRegistrationSchema = z.object({
  specialtyId: z.number(),
  licenseNumber: z.string().max(100).optional(),      // not all specialties require it
  licenseDocument: z.string().max(500).optional(),    // identity doc URL
  yearsOfExperience: z.number().optional(),
  education: z.string().max(1000).optional(),
  certifications: z.string().max(1000).optional(),
  bio: z.string().max(1000).optional(),
  hourlyRate: z.string().max(20).optional(),
  profilePhoto: webUrl().max(500).optional(),
  fullName: z.string().max(100).optional(),           // nombre completo del profesional
  identityDocUrl: docRef().optional(),
  documentNationality: z.string().max(100).optional(),

  // ── Ubicación de residencia ──
  country: z.string().max(2).optional(),
  state: z.string().max(120).optional(),
  city: z.string().max(120).optional(),

  // ── Experiencia y modalidad ──
  practiceStatus: z.enum(["active", "past", "not_yet"]).optional(),
  hasAdvisoryExperience: z.boolean().optional(),
  advisoryExperienceDetail: z.string().max(2000).optional(),
  sessionModality: z.enum(["online", "in_person", "both"]).optional(),
  inPersonArea: z.string().max(255).optional(),
  /** Consultorio: obligatorio si la modalidad incluye presencial. */
  clinic: z
    .object({
      name: z.string().max(255).optional(),
      address: z.string().min(8).max(500),
      city: z.string().max(120).optional(),
      state: z.string().max(120).optional(),
      country: z.string().length(2).optional(),
      photos: z.array(webUrl()).min(3).max(10),
      addressProofUrl: docRef(),
      sanitaryLicenseUrl: docRef().optional().nullable(),
      noLicenseRequired: z.boolean().default(false),
    })
    .optional(),

  // ── Propósito y objetivos ──
  motivation: z.string().max(2000).optional(),
  personalPurpose: z.string().max(2000).optional(),
  personalGoals: z.string().max(2000).optional(),
  platformObjectives: z.string().max(2000).optional(),

  /** El formulario exige las tres confirmaciones antes de enviar. */
  acceptedTerms: z.boolean().optional(),

  // ── Creencias y comunidad (opcional, privado) ──
  /** Sin este consentimiento el bloque entero se descarta. */
  beliefsConsent: z.boolean().optional(),
  religion: z.string().max(60).optional(),
  readsBible: z.string().max(30).optional(),
  bibleVersion: z.string().max(120).optional(),
  church: z.string().max(255).optional(),
  churchStatus: z.enum(["member", "none", "prefer_not"]).optional(),
});

/**
 * Campos del registro que se guardan tal cual en `professionals`.
 * Compartido por register (usuario con sesión) y registerNew (cuenta nueva)
 * para que ninguno de los dos se quede atrás cuando se agregue un campo.
 */
function professionalRegistrationFields(input: z.infer<typeof professionalRegistrationSchema>) {
  return {
    yearsOfExperience: input.yearsOfExperience,
    education: input.education,
    certifications: input.certifications,
    bio: input.bio,
    hourlyRate: input.hourlyRate ? input.hourlyRate : undefined,
    profilePhoto: input.profilePhoto ?? null,
    licenseDocument: input.licenseDocument ?? null,
    identityDocUrl: input.identityDocUrl ?? null,
    documentNationality: input.documentNationality ?? null,
    country: input.country ?? null,
    state: input.state ?? null,
    city: input.city ?? null,
    practiceStatus: input.practiceStatus ?? null,
    hasAdvisoryExperience: input.hasAdvisoryExperience ?? null,
    // Solo tiene sentido guardar el detalle si dijo que sí tiene experiencia
    advisoryExperienceDetail: input.hasAdvisoryExperience ? (input.advisoryExperienceDetail ?? null) : null,
    sessionModality: input.sessionModality ?? null,
    // Igual con la zona presencial: solo si la modalidad la incluye
    inPersonArea: (input.sessionModality === "in_person" || input.sessionModality === "both")
      ? (input.inPersonArea ?? null)
      : null,
    motivation: input.motivation ?? null,
    personalPurpose: input.personalPurpose ?? null,
    personalGoals: input.personalGoals ?? null,
    platformObjectives: input.platformObjectives ?? null,
    acceptedTerms: input.acceptedTerms ?? false,

    // Sin consentimiento explícito no se guarda NADA de este bloque, aunque
    // el cliente mande valores.
    beliefsConsent: input.beliefsConsent ?? false,
    religion: input.beliefsConsent ? (input.religion ?? null) : null,
    readsBible: input.beliefsConsent ? (input.readsBible ?? null) : null,
    // La versión solo tiene sentido si declara que lee la Biblia
    bibleVersion:
      input.beliefsConsent && input.readsBible?.startsWith("si")
        ? (input.bibleVersion ?? null)
        : null,
    // El nombre de la iglesia solo si no eligió omitir
    church:
      input.beliefsConsent && input.churchStatus === "member"
        ? (input.church ?? null)
        : null,
    churchStatus: input.beliefsConsent ? (input.churchStatus ?? null) : null,
  };
}

const userProfileUpdateSchema = z.object({
  name: z.string().max(100).optional(),
  phone: z.string().max(20).optional(),
  bio: z.string().max(1000).optional(),
  profileImage: z.string().max(500).optional(),
});

// In-memory rate limit store for discount code validation (5 req/min per IP)
const discountRateLimit = new Map<string, { count: number; resetAt: number }>();

/**
 * Presencial solo con consultorio: si la modalidad lo incluye, el registro
 * tiene que traer dirección, fotos, comprobante y licencia (o "no aplica").
 */
function validarConsultorioDeRegistro(input: z.infer<typeof professionalRegistrationSchema>) {
  const incluyePresencial = input.sessionModality === "in_person" || input.sessionModality === "both";
  if (!incluyePresencial) return;
  if (!input.clinic) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Para atender presencial registra tu consultorio: dirección, fotos y documentos.",
    });
  }
  if (!input.clinic.noLicenseRequired && !input.clinic.sanitaryLicenseUrl) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Sube la licencia o aviso sanitario del consultorio, o marca que tu especialidad no lo requiere.",
    });
  }
}

/** Guarda el consultorio del registro, pendiente de revisión. */
async function guardarConsultorioDeRegistro(
  userId: number,
  input: z.infer<typeof professionalRegistrationSchema>
) {
  const incluyePresencial = input.sessionModality === "in_person" || input.sessionModality === "both";
  if (!incluyePresencial || !input.clinic) return;
  const professional = await db.getProfessionalByUserId(userId);
  if (!professional) return;
  await db.upsertClinic(professional.id, {
    name: input.clinic.name?.trim() || null,
    address: input.clinic.address.trim(),
    city: input.clinic.city?.trim() || input.city || null,
    state: input.clinic.state?.trim() || input.state || null,
    country: input.clinic.country ?? input.country ?? null,
    photos: input.clinic.photos,
    addressProofUrl: input.clinic.addressProofUrl,
    sanitaryLicenseUrl: input.clinic.noLicenseRequired ? null : input.clinic.sanitaryLicenseUrl ?? null,
    noLicenseRequired: input.clinic.noLicenseRequired,
  });
}

/**
 * Cualquier admin (full o colaboradora con adminScope='no_finance').
 */
/**
 * Candado de las operaciones de administración: exige sesión de admin antes
 * de leer los datos de entrada, y registra cada intento sin permiso. Las
 * comprobaciones dentro de cada operación se mantienen como segunda capa.
 */
const adminOnly = protectedProcedure.use(({ ctx, next, path }) => {
  if (ctx.user.role !== "admin") {
    logSecurityEvent("admin_forbidden", { req: ctx.req as any, userId: ctx.user.id, path: `/api/trpc/${path}` });
    throw new TRPCError({ code: "FORBIDDEN", message: "User is not an admin" });
  }
  return next();
});

function requireAdmin(ctx: any) {
  if (!ctx.user || ctx.user.role !== "admin") {
    throw new TRPCError({ code: "FORBIDDEN", message: "User is not an admin" });
  }
}

/**
 * Solo admin con alcance total. Protege lo que una colaboradora NO debe tocar:
 * planes y precios de suscripción, y la gestión de roles/borrado de usuarios
 * (sin este segundo candado podría promoverse a sí misma a admin full).
 */
function requireFullAdmin(ctx: any) {
  requireAdmin(ctx);
  if (ctx.user.adminScope === "no_finance") {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Tu cuenta de colaboradora no tiene acceso a esta sección.",
    });
  }
}

async function setModalidadAsesor(professionalId: number, modalidad: "online" | "in_person" | "both") {
  const dbInstance = await db.getDb();
  if (!dbInstance) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
  await new Promise<void>((resolve, reject) => {
    (dbInstance as any).$client.execute(
      "UPDATE professionals SET sessionModality = ? WHERE id = ?",
      [modalidad, professionalId],
      (err: any) => (err ? reject(err) : resolve())
    );
  });
}

/**
 * Acepta solo enlaces de Google Maps (incluidos los cortos maps.app.goo.gl).
 * Cualquier otra cosa se rechaza: el enlace se muestra como botón "Cómo
 * llegar" y no debe poder llevar a otro sitio.
 */
function normalizarEnlaceMaps(raw: string | null): string | null {
  if (!raw || !raw.trim()) return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Pega el enlace completo de Google Maps." });
  }
  const host = url.hostname.toLowerCase();
  const esMaps =
    url.protocol === "https:" &&
    (host === "maps.app.goo.gl" ||
      host === "goo.gl" ||
      host === "maps.google.com" ||
      ((host === "www.google.com" || host === "google.com" || /^www\.google\.[a-z.]+$/.test(host)) &&
        url.pathname.startsWith("/maps")));
  if (!esMaps) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Ese no es un enlace de Google Maps. En Maps toca Compartir → Copiar enlace.",
    });
  }
  return url.toString();
}

/** Aviso a los admins de que hay un consultorio por revisar. */
async function avisarAdminsConsultorio(professionalId: number) {
  const dbInstance = await db.getDb();
  if (!dbInstance) return;
  const admins = await new Promise<any[]>((resolve) => {
    (dbInstance as any).$client.execute(
      "SELECT id FROM users WHERE role = 'admin'",
      [],
      (err: any, r: any) => resolve(err || !Array.isArray(r) ? [] : r)
    );
  });
  const { createNotification } = await import("./notifications");
  for (const a of admins) {
    createNotification({
      userId: a.id,
      type: "info",
      title: "🏥 Consultorio por revisar",
      message: `Un asesor (#${professionalId}) envió su consultorio para atención presencial.`,
      link: "/admin#consultorios",
      audience: "all",
    }).catch(() => {});
  }
}

/**
 * Lo que el perfil público de un asesor puede mostrar.
 *
 * Antes se devolvía la fila completa: eso incluía el enlace al documento de
 * identidad, el bloque de creencias (que es privado por definición del
 * formulario), el correo y el teléfono. Ahora solo sale lo que la página usa.
 */
async function perfilPublicoAsesor(professional: any) {
  const [user, reviews, consultorio] = await Promise.all([
    db.getUserById(professional.userId),
    db.getProfessionalReviews(professional.id),
    db.getClinicByProfessionalId(professional.id),
  ]);
  const aprobado = consultorio?.status === "approved";
  const ofrece = modalidadesEfectivas(professional.sessionModality, aprobado);

  return {
    id: professional.id,
    slug: professional.slug ?? null,
    specialtyId: professional.specialtyId,
    licenseNumber: professional.licenseNumber ?? null,
    yearsOfExperience: professional.yearsOfExperience ?? null,
    education: professional.education ?? null,
    certifications: professional.certifications ?? null,
    bio: professional.bio ?? null,
    profilePhoto: professional.profilePhoto ?? null,
    languages: professional.languages ?? null,
    status: professional.status,
    averageRating: professional.averageRating ?? null,
    totalReviews: professional.totalReviews ?? 0,
    isAvailable: professional.isAvailable,
    tier: professional.tier,
    country: professional.country ?? null,
    state: professional.state ?? null,
    city: professional.city ?? null,
    offersOnline: ofrece.online,
    offersInPerson: ofrece.presencial,
    modalityLabel: etiquetaModalidad(ofrece),
    // El consultorio solo se muestra cuando está aprobado y el asesor
    // declaró que atiende presencial.
    clinic: ofrece.presencial && consultorio
      ? {
          name: consultorio.name,
          address: consultorio.address,
          city: consultorio.city,
          state: consultorio.state,
          country: consultorio.country,
          photos: consultorio.photos,
          mapsUrl: consultorio.mapsUrl,
        }
      : null,
    user: {
      name: user?.name,
      profileImage: user?.profileImage,
    },
    reviews,
  };
}

export const appRouter = router({
  system: systemRouter,

  // Auth routes
  auth: router({
    me: publicProcedure.query((opts) => {
      return opts.ctx.user;
    }),
    logout: publicProcedure.mutation(({ ctx }) => {
      // Mismas opciones con las que se creó la cookie: así el navegador la
      // reconoce como la misma y la borra siempre.
      ctx.res.clearCookie(COOKIE_NAME, { ...getSessionCookieOptions(ctx.req), maxAge: -1 });
      return {
        success: true,
      } as const;
    }),

    /**
     * Cierra la sesión en todos los demás dispositivos: anula toda sesión
     * emitida hasta ahora y deja una nueva solo en este navegador. Es la
     * salida si alguien perdió un teléfono o sospecha que usan su cuenta.
     */
    logoutOtherDevices: protectedProcedure.mutation(async ({ ctx }) => {
      await revokeAllSessions(ctx.user.id);
      const token = await sdk.createSessionToken(ctx.user.openId, {
        name: ctx.user.name || ctx.user.email || "Usuario",
        expiresInMs: SESSION_MS,
      });
      ctx.res.cookie(COOKIE_NAME, token, { ...getSessionCookieOptions(ctx.req), maxAge: SESSION_MS });
      return { success: true } as const;
    }),
  }),

  // User routes
  user: router({
    getProfile: protectedProcedure.query(async ({ ctx }) => {
      const user = await db.getUserById(ctx.user.id);
      return user;
    }),

    updateProfile: protectedProcedure
      .input(userProfileUpdateSchema)
      .mutation(async ({ ctx, input }) => {
        const dbConn = await db.getDb();
        if (!dbConn) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const client = (dbConn as any).$client;

        // Build dynamic SET clause with ? placeholders — no string escaping
        const setParts: string[] = [];
        const params: any[] = [];

        if (input.name !== undefined) { setParts.push("`name` = ?"); params.push(input.name); }
        if (input.phone !== undefined) { setParts.push("`phone` = ?"); params.push(input.phone); }
        if (input.bio !== undefined) { setParts.push("`bio` = ?"); params.push(input.bio); }
        if (input.profileImage !== undefined) { setParts.push("`profileImage` = ?"); params.push(input.profileImage); }
        setParts.push("`updatedAt` = NOW()");

        if (setParts.length > 1) {
          params.push(ctx.user.id);
          await new Promise<void>((resolve, reject) => {
            client.execute(
              `UPDATE \`users\` SET ${setParts.join(", ")} WHERE \`id\` = ?`,
              params,
              (err: any) => { if (err) reject(err); else resolve(); }
            );
          });
        }

        return await db.getUserById(ctx.user.id);
      }),

    /**
     * Cancelar la membresía. Es una compra única y no reembolsable, así que
     * cancelar no devuelve dinero: la persona conserva sus créditos hasta su
     * vencimiento, pero deja de tener precio de miembro y ya no recibe el
     * aviso de fin de membresía.
     */
    cancelMembership: protectedProcedure.mutation(async ({ ctx }) => {
      const dbConn = await db.getDb();
      if (!dbConn) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB no disponible" });
      const r = await new Promise<any>((resolve, reject) => {
        (dbConn as any).$client.execute(
          `UPDATE creditBatches SET membershipCanceledAt = NOW()
            WHERE userId = ? AND source IN ('plan_basic', 'plan_pro')
              AND expiredEarly = 0 AND expiresAt > NOW() AND remaining > 0 AND membershipCanceledAt IS NULL`,
          [ctx.user.id],
          (err: any, res: any) => (err ? reject(err) : resolve(res))
        );
      });
      if (Number(r?.affectedRows ?? 0) === 0) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "No tienes una membresía activa." });
      }
      const u = await db.getUserById(ctx.user.id);
      const { createNotification } = await import("./notifications");
      createNotification({
        userId: ctx.user.id, type: "info", title: "Cancelaste tu membresía",
        message: "Tus créditos siguen disponibles hasta su vencimiento; las próximas sesiones se cobran a precio regular. Puedes adquirirla de nuevo cuando quieras.",
        link: "/suscripcion", audience: "user",
      }).catch(() => {});
      if (u?.email) {
        const { sendMembershipCanceledEmail } = await import("./email");
        sendMembershipCanceledEmail({ to: u.email, name: u.name ?? "Usuario", userId: ctx.user.id }).catch(() => {});
      }
      return { success: true };
    }),

    /**
     * Completa el registro de quien entró por una vía que no lo pide (Google):
     * fecha de nacimiento, para comprobar la mayoría de edad, y términos.
     */
    completeRegistration: protectedProcedure
      .input(z.object({
        birthDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Indica tu fecha de nacimiento"),
        acceptedTerms: z.literal(true, { message: "Debes aceptar los Términos y Condiciones." }),
      }))
      .mutation(async ({ ctx, input }) => {
        const edad = ageFromBirthDate(input.birthDate);
        if (edad === null || edad > 120) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "La fecha de nacimiento no es válida." });
        }
        if (edad < MIN_AGE_YEARS) {
          throw new TRPCError({ code: "BAD_REQUEST", message: `Debes tener al menos ${MIN_AGE_YEARS} años para usar Inteira.` });
        }
        const dbConn = await db.getDb();
        if (!dbConn) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB no disponible" });
        await new Promise<void>((resolve, reject) => {
          (dbConn as any).$client.execute(
            "UPDATE `users` SET `birthDate` = ?, `acceptedTermsAt` = COALESCE(`acceptedTermsAt`, NOW()) WHERE `id` = ?",
            [input.birthDate, ctx.user.id],
            (err: any) => (err ? reject(err) : resolve())
          );
        });
        return { success: true };
      }),

    updateUserName: protectedProcedure
      .input(z.object({ firstName: z.string().min(1).max(100), lastName: z.string().min(1).max(100) }))
      .mutation(async ({ ctx, input }) => {
        const fullName = `${input.firstName.trim()} ${input.lastName.trim()}`;
        const dbConn = await db.getDb();
        if (!dbConn) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB no disponible" });
        const client = (dbConn as any).$client;
        await new Promise<void>((resolve, reject) => {
          client.execute(
            "UPDATE users SET name = ?, updatedAt = NOW() WHERE id = ?",
            [fullName, ctx.user.id],
            (err: any) => { if (err) reject(err); else resolve(); }
          );
        });
        return { success: true, name: fullName };
      }),

    /**
     * Membresía vigente de la persona, o null.
     *
     * Una membresía es una compra de plan: da créditos con vigencia de 60 días
     * y precio de miembro mientras le queden créditos. No se renueva sola. Se
     * lee de los lotes de créditos, que es lo que de verdad decide el precio al
     * apartar; antes se leía de una tabla que las compras ya no llenan, y el
     * perfil decía "Sin plan" a quien sí tenía uno.
     */
    getSubscription: protectedProcedure.query(async ({ ctx }) => {
      const dbConn = await db.getDb();
      if (!dbConn) return null;
      const rows = await new Promise<any[]>((resolve) => {
        (dbConn as any).$client.execute(
          `SELECT id, source, amount, remaining, reservedAmount, expiresAt, createdAt
             FROM creditBatches
            WHERE userId = ? AND source IN ('plan_basic', 'plan_pro')
              AND expiredEarly = 0 AND expiresAt > NOW() AND remaining > 0 AND membershipCanceledAt IS NULL
            ORDER BY (source = 'plan_pro') DESC, expiresAt DESC`,
          [ctx.user.id],
          (err: any, r: any) => {
            if (err) { console.error("[getSubscription]", err?.message); resolve([]); }
            else resolve(Array.isArray(r) ? r : []);
          }
        );
      });
      const b = rows[0];
      if (!b) return null;
      const esPro = b.source === "plan_pro";
      return {
        plan: b.source as "plan_basic" | "plan_pro",
        planName: esPro ? "Plan Pro" : "Plan Básico",
        status: "active" as const,
        startDate: b.createdAt,
        endDate: b.expiresAt,
        creditsTotal: Number(b.amount),
        creditsRemaining: Math.max(0, Number(b.remaining) - Number(b.reservedAmount ?? 0)),
        /** La compra no se renueva ni genera cobros automáticos. */
        autoRenews: false,
      };
    }),

    getAppointments: protectedProcedure.query(async ({ ctx }) => {
      return await db.getUserAppointments(ctx.user.id);
    }),

    // Returns true if the user has purchased a plan (plan_basic or plan_pro) in the last 32 days
    // and the resulting credit batch is still active (not expired, not used up).
    hasActiveMembership: protectedProcedure.query(async ({ ctx }) => {
      const dbConn = await db.getDb();
      if (!dbConn) return { active: false, plan: null as "plan_basic" | "plan_pro" | null };
      const client = (dbConn as any).$client;
      const rows = await new Promise<any[]>((resolve) => {
        client.execute(
          `SELECT DISTINCT source FROM creditBatches
           WHERE userId = ? AND source IN ('plan_basic', 'plan_pro')
             AND expiredEarly = 0 AND expiresAt > NOW() AND remaining > 0 AND membershipCanceledAt IS NULL`,
          [ctx.user.id],
          (err: any, results: any) => {
            if (err) { console.error("[hasActiveMembership]", err?.message); resolve([]); }
            else resolve(Array.isArray(results) ? results : []);
          }
        );
      });
      const fuentes = rows.map((r) => String(r.source));
      // Se devuelve también cuál plan: el Básico no da acceso a asesores Pro.
      const plan = fuentes.includes("plan_pro")
        ? ("plan_pro" as const)
        : fuentes.includes("plan_basic")
          ? ("plan_basic" as const)
          : null;
      return { active: plan !== null, plan };
    }),

    // ── Wallet ──────────────────────────────────────────────────────────
    getWallet: protectedProcedure.query(async ({ ctx }) => {
      const dbConn = await db.getDb();
      if (!dbConn) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
      const client = (dbConn as any).$client;

      const [balanceRow, batches, transactions] = await Promise.all([
        // balance + nextExpiry en una sola query
        new Promise<any>((resolve, reject) => {
          client.execute(
            `SELECT
              COALESCE(SUM(GREATEST(0, remaining - reservedAmount)), 0) AS balance,
              COALESCE(SUM(reservedAmount), 0) AS reservedCredits,
              MIN(CASE WHEN remaining > 0 AND expiresAt IS NOT NULL AND expiresAt > NOW() THEN expiresAt END) AS nextExpiry
             FROM creditBatches
             WHERE userId = ? AND remaining > 0 AND expiredEarly = 0 AND (expiresAt IS NULL OR expiresAt > NOW())`,
            [ctx.user.id],
            (err: any, results: any) => {
              if (err) reject(err);
              else resolve(Array.isArray(results) ? results[0] : (results ?? { balance: 0, nextExpiry: null }));
            }
          );
        }),
        new Promise<any[]>((resolve, reject) => {
          client.execute(
            `SELECT * FROM creditBatches WHERE userId = ? ORDER BY createdAt ASC`,
            [ctx.user.id],
            (err: any, results: any) => {
              if (err) reject(err);
              else resolve(Array.isArray(results) ? results : []);
            }
          );
        }),
        new Promise<any[]>((resolve, reject) => {
          client.execute(
            `SELECT * FROM creditTransactions WHERE userId = ? ORDER BY createdAt DESC LIMIT 50`,
            [ctx.user.id],
            (err: any, results: any) => {
              if (err) reject(err);
              else resolve(Array.isArray(results) ? results : []);
            }
          );
        }),
      ]);

      return {
        balance: Number(balanceRow?.balance ?? 0),
        reservedCredits: Number(balanceRow?.reservedCredits ?? 0),
        nextExpiry: balanceRow?.nextExpiry ?? null,
        batches,
        transactions,
      };
    }),
    buyIndividualSession: protectedProcedure
      .input(
        z.object({
          sessionType: z.enum(["individual_basic", "individual_premium"]),
        })
      )
      .mutation(async ({ ctx, input }) => {
        // Atajo de desarrollo: regala créditos sin pasar por Stripe. Solo se
        // permite cuando el entorno es explícitamente de desarrollo o pruebas;
        // si NODE_ENV falta o está mal escrito, queda cerrado.
        if (process.env.NODE_ENV !== "development" && process.env.NODE_ENV !== "test") {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Use Stripe checkout para comprar créditos" });
        }
        const source = input.sessionType as CreditSource;
        const batchId = await addCreditBatch(ctx.user.id, source);
        return {
          success: true,
          batchId,
          creditsAdded: CREDIT_COSTS[source],
          message: `Se agregaron ${CREDIT_COSTS[source]} créditos a tu wallet. Válidos por 60 días.`,
        };
      }),
    buyPlan: protectedProcedure
      .input(
        z.object({
          planType: z.enum(["plan_basic", "plan_pro"]),
        })
      )
      .mutation(async ({ ctx, input }) => {
        // Atajo de desarrollo: regala créditos sin pasar por Stripe. Solo se
        // permite cuando el entorno es explícitamente de desarrollo o pruebas;
        // si NODE_ENV falta o está mal escrito, queda cerrado.
        if (process.env.NODE_ENV !== "development" && process.env.NODE_ENV !== "test") {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Use Stripe checkout para comprar créditos" });
        }
        const source = input.planType as CreditSource;
        const batchId = await addCreditBatch(ctx.user.id, source);
        return {
          success: true,
          batchId,
          creditsAdded: CREDIT_COSTS[source],
          message: `Se agregaron ${CREDIT_COSTS[source]} créditos a tu wallet. Válidos por 60 días.`,
        };
      }),

    validateDiscountCode: protectedProcedure
      .input(z.object({
        code: z.string().min(1).max(50),
        productType: z.enum(["individual_basic", "individual_premium", "plan_basic", "plan_pro"]),
      }))
      .mutation(async ({ ctx, input }) => {
        // Rate limit: 5 attempts per minute per IP
        const ip = String((ctx as any).req?.headers?.["x-forwarded-for"] ?? (ctx as any).req?.socket?.remoteAddress ?? "unknown");
        const now = Date.now();
        const entry = discountRateLimit.get(ip);
        if (entry && now < entry.resetAt) {
          if (entry.count >= 5) throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "Demasiados intentos. Espera 1 minuto." });
          entry.count++;
        } else {
          discountRateLimit.set(ip, { count: 1, resetAt: now + 60_000 });
        }

        const PRODUCT_PRICES_MXN: Record<string, number> = {
          individual_basic: 350,
          individual_premium: 1500,
          plan_basic: 980,
          plan_pro: 2500,
        };
        const baseAmount = PRODUCT_PRICES_MXN[input.productType] ?? 0;

        const dbConn = await db.getDb();
        if (!dbConn) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const client = (dbConn as any).$client;

        const row = await new Promise<any>((resolve) => {
          client.execute(
            `SELECT id, type, value, maxUses, usedCount, expiresAt, isActive
             FROM discountCodes WHERE code = ? LIMIT 1`,
            [input.code.toUpperCase().trim()],
            (err: any, results: any) => {
              resolve(Array.isArray(results) ? results[0] ?? null : null);
            }
          );
        });

        if (!row) return { valid: false as const, reason: "Código no encontrado" };
        if (!row.isActive) return { valid: false as const, reason: "Código inactivo" };
        if (row.expiresAt && new Date(row.expiresAt) < new Date()) {
          return { valid: false as const, reason: "Código expirado" };
        }
        if (row.maxUses !== null && Number(row.usedCount) >= Number(row.maxUses)) {
          return { valid: false as const, reason: "Código agotado" };
        }

        const discountAmount = row.type === "percentage"
          ? Math.round(baseAmount * Number(row.value) / 100)
          : Math.min(Number(row.value), baseAmount);
        const finalAmount = Math.max(baseAmount - discountAmount, 0);

        return {
          valid: true as const,
          type: row.type as "percentage" | "fixed",
          value: Number(row.value),
          discountAmount,
          finalAmount,
          discountCodeId: row.id as number,
        };
      }),

    redeemPrepaidCard: protectedProcedure
      .input(z.object({ code: z.string().min(1).max(20) }))
      .mutation(async ({ ctx, input }) => {
        const dbConn = await db.getDb();
        if (!dbConn) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const client = (dbConn as any).$client;

        const normalizedCode = input.code.trim().toUpperCase();

        // Fetch card (we need credits + productType regardless)
        const card = await new Promise<any>((resolve) => {
          client.execute(
            `SELECT id, productType, credits, amount, isUsed FROM prepaidCards WHERE code = ? LIMIT 1`,
            [normalizedCode],
            (err: any, results: any) => {
              resolve(Array.isArray(results) ? results[0] ?? null : null);
            }
          );
        });

        if (!card) throw new TRPCError({ code: "NOT_FOUND", message: "Código no encontrado. Verifica que lo ingresaste correctamente." });
        if (card.isUsed) throw new TRPCError({ code: "BAD_REQUEST", message: "Esta tarjeta ya fue canjeada." });

        // Atomic update — WHERE isUsed = 0 prevents double-redemption races
        const result = await new Promise<any>((resolve, reject) => {
          client.execute(
            `UPDATE prepaidCards SET isUsed = 1, usedByUserId = ?, usedAt = NOW() WHERE id = ? AND isUsed = 0`,
            [ctx.user.id, card.id],
            (err: any, res: any) => { if (err) reject(err); else resolve(res); }
          );
        });

        if ((result?.affectedRows ?? 0) === 0) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Esta tarjeta ya fue canjeada." });
        }

        await addCreditBatch(ctx.user.id, card.productType as CreditSource, card.credits);

        return {
          success: true,
          credits: card.credits as number,
          productType: card.productType as string,
          amount: Number(card.amount),
        };
      }),

    deleteAccount: protectedProcedure.mutation(async ({ ctx }) => {
      const dbInstance = await db.getDb();
      if (!dbInstance) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
      const client = (dbInstance as any).$client;
      const active = await new Promise<any[]>((resolve) => {
        client.execute(
          "SELECT id FROM appointments WHERE userId = ? AND status IN ('scheduled','pending_review') LIMIT 1",
          [ctx.user.id],
          (err: any, r: any) => resolve(Array.isArray(r) ? r : [])
        );
      });
      if (active.length > 0) throw new TRPCError({ code: "BAD_REQUEST", message: "Tienes citas activas. Cancélalas antes de eliminar tu cuenta." });
      await new Promise<void>((resolve, reject) => {
        client.execute(
          "DELETE FROM users WHERE id = ? AND role = 'user'",
          [ctx.user.id],
          (err: any) => { if (err) reject(err); else resolve(); }
        );
      });
      return { success: true };
    }),
  }),

  // Professional routes
  professional: router({
    register: protectedProcedure
      .input(professionalRegistrationSchema)
      .mutation(async ({ ctx, input }) => {
        console.log("[Register] input recibido — specialtyId:", input.specialtyId, "| userId:", ctx.user.id);
        // Check if user already registered as professional
        const existing = await db.getProfessionalByUserId(ctx.user.id);
        if (existing) {
          // Permitir re-registro solo si fue rechazado (eliminar el registro anterior)
          if (existing.status === "rejected") {
            const dbInst = await db.getDb();
            if (dbInst) {
              await dbInst.execute(
                `DELETE FROM \`professionals\` WHERE \`userId\` = ${Number(ctx.user.id)}`
              );
            }
          } else {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "User already registered as professional",
            });
          }
        }

        validarConsultorioDeRegistro(input);

        // Generate unique placeholder when no cédula required for this specialty
        const licenseNum =
          (input.licenseNumber ?? "").trim() ||
          `NOLIC_${ctx.user.id}_${Date.now()}`;

        // Create professional profile
        console.log("[Register] calling createProfessional — userId:", ctx.user.id, "specialtyId:", input.specialtyId);
        await db.createProfessional(
          ctx.user.id,
          input.specialtyId,
          licenseNum,
          professionalRegistrationFields(input)
        );
        await guardarConsultorioDeRegistro(ctx.user.id, input).catch((e: any) =>
          console.error("[Register] consultorio:", e?.message)
        );

        // Actualizar el rol del usuario a 'pending_professional' y guardar el nombre
        // Nota: el rol se cambia a 'professional' solo cuando el admin aprueba
        const dbInst2 = await db.getDb();
        if (dbInst2) {
          // Guardar siempre el nombre que el profesional ingresó en el formulario
          if (input.fullName?.trim()) {
            // Con parámetros: el nombre lo escribe la persona y no debe poder
            // alterar la consulta.
            await new Promise<void>((resolve, reject) => {
              (dbInst2 as any).$client.execute(
                "UPDATE `users` SET `name` = ? WHERE `id` = ?",
                [input.fullName!.trim(), Number(ctx.user.id)],
                (err: any) => (err ? reject(err) : resolve())
              );
            });
          }
        }

        // Notificar al admin principal por email + notificación in-app (fire and forget)
        setImmediate(async () => {
          try {
            const user = await db.getUserById(ctx.user.id);
            const admins = await db.getAdminUsers();
            const adminEmail = process.env.ADMIN_EMAIL ?? "marketingdedsm@gmail.com";
            const targets = admins.length > 0
              ? admins.map((a) => a.email).filter(Boolean)
              : [adminEmail];
            for (const email of targets) {
              await sendAdminNewProfessionalRequest({
                adminEmail: email,
                professionalName: user?.name ?? "Usuario desconocido",
                professionalEmail: user?.email ?? "",
              });
            }
            for (const admin of admins) {
              await createNotification({
                userId: admin.id,
                type: "info",
                title: "Nueva solicitud de profesional",
                message: `${user?.name ?? "Un usuario"} ha enviado una solicitud para ser profesional.`,
                link: "/admin?tab=professionals",
                audience: "user",
              });
            }
          } catch (err: any) {
            console.error("[Register] Error enviando notificaciones al admin:", err?.message);
          }
        });

        return { success: true };
      }),

    registerNew: publicProcedure
      .input(professionalRegistrationSchema.extend({
        email: z.string().email(),
        fullName: z.string().min(1).max(100),
        password: z.string().min(8, "La contraseña debe tener al menos 8 caracteres").max(72, "Máximo 72 caracteres").optional(),
        /** Fecha de nacimiento AAAA-MM-DD: una cuenta nueva exige mayoría de edad. */
        birthDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Indica tu fecha de nacimiento"),
      }))
      .mutation(async ({ input }) => {
        validarConsultorioDeRegistro(input);
        const email = input.email.toLowerCase().trim();
        const edad = ageFromBirthDate(input.birthDate);
        if (edad === null || edad > 120) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "La fecha de nacimiento no es válida." });
        }
        if (edad < MIN_AGE_YEARS) {
          throw new TRPCError({ code: "BAD_REQUEST", message: `Debes tener al menos ${MIN_AGE_YEARS} años para crear una cuenta.` });
        }

        // Reject if user already exists — they should log in instead
        const existing = await db.getUserByEmail(email);
        if (existing) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "Ya tienes una cuenta, inicia sesión primero",
          });
        }

        // Create user via raw SQL (TiDB callback pattern)
        const dbInst = await db.getDb();
        if (!dbInst) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB no disponible" });
        const rawClient = (dbInst as any).$client;

        const openId = `email:${email}`;
        const hashedPassword = input.password ? await bcrypt.hash(input.password, 10) : null;
        const now = new Date().toISOString().slice(0, 19).replace("T", " ");

        // Consulta con parámetros. Antes el nombre se pegaba dentro del SQL
        // "escapando" solo las comillas: con una barra invertida se podía
        // cerrar la cadena y escribir el resto del INSERT (por ejemplo, darse
        // el rol de admin) desde un formulario público.
        const newUser = await new Promise<{ id: number }>((resolve, reject) => {
          rawClient.execute(
            `INSERT INTO \`users\` (\`openId\`, \`email\`, \`name\`, \`password\`, \`role\`, \`loginMethod\`, \`emailUnverified\`, \`birthDate\`, \`acceptedTermsAt\`, \`createdAt\`, \`updatedAt\`)
             VALUES (?, ?, ?, ?, 'user', 'email', 1, ?, ?, ?, ?)`,
            [openId, email, input.fullName.trim(), hashedPassword, input.birthDate, input.acceptedTerms ? now : null, now, now],
            (err: any, result: any) => {
              if (err) return reject(err);
              resolve({ id: result.insertId });
            }
          );
        });

        const userId = newUser.id;
        const licenseNum = (input.licenseNumber ?? "").trim() || `NOLIC_${userId}_${Date.now()}`;

        // Antes este camino no guardaba identityDocUrl ni documentNationality:
        // quien se registraba sin cuenta previa perdía su documento de identidad.
        await db.createProfessional(
          userId,
          input.specialtyId,
          licenseNum,
          professionalRegistrationFields(input)
        );
        await guardarConsultorioDeRegistro(userId, input).catch((e: any) =>
          console.error("[registerNew] consultorio:", e?.message)
        );
        // Los documentos se subieron antes de existir la cuenta: ahora son suyos.
        await claimPrivateFiles(
          [input.identityDocUrl, input.licenseDocument, input.clinic?.addressProofUrl, input.clinic?.sanitaryLicenseUrl],
          userId
        ).catch((e: any) => console.error("[registerNew] documentos:", e?.message));

        // Notify admin + send confirmation to specialist (fire and forget)
        setImmediate(async () => {
          try {
            const admins = await db.getAdminUsers();
            const adminEmail = process.env.ADMIN_EMAIL ?? "marketingdedsm@gmail.com";
            const targets = admins.length > 0
              ? admins.map((a) => a.email).filter(Boolean)
              : [adminEmail];
            for (const aEmail of targets) {
              await sendAdminNewProfessionalRequest({
                adminEmail: aEmail,
                professionalName: input.fullName,
                professionalEmail: email,
              });
            }
            // Confirmation email to specialist
            await sendProfessionalApplicationReceived({
              professionalEmail: email,
              professionalName: input.fullName,
            });
          } catch (err: any) {
            console.error("[registerNew] Error enviando notificaciones:", err?.message);
          }
        });

        return { success: true };
      }),

    getProfile: protectedProcedure.query(async ({ ctx }) => {
      // Verificar rol actual en BD (no solo el JWT que puede estar desactualizado)
      const freshUser = await db.getUserById(ctx.user.id);
      if (!freshUser || freshUser.role !== "professional") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Tu acceso como profesional ha sido revocado",
        });
      }
      return await db.getProfessionalByUserId(ctx.user.id);
    }),

    getById: publicProcedure
      .input(z.object({ id: z.number() }))
      .query(async ({ input }) => {
        const professional = await db.getProfessionalById(input.id);
        if (!professional) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Professional not found",
          });
        }
        // Solo mostrar profesionales aprobados en el perfil público
        if (professional.status !== "approved") {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Professional not available",
          });
        }

        return await perfilPublicoAsesor(professional);
      }),

    getBySpecialty: publicProcedure
      .input(z.object({ specialtyId: z.number() }))
      .query(async ({ input }) => {
        return await db.getProfessionalsBySpecialty(input.specialtyId);
      }),

    getBySpecialtySlug: publicProcedure
      .input(z.object({ slug: z.string() }))
      .query(async ({ input }) => {
        const specialty = await db.getSpecialtyBySlug(input.slug);
        if (!specialty) return [];
        return await db.getProfessionalsBySpecialty(specialty.id as number);
      }),

    getBySlug: publicProcedure
      .input(z.object({ slug: z.string() }))
      .query(async ({ input }) => {
        const professional = await db.getProfessionalBySlug(input.slug);
        if (!professional) throw new TRPCError({ code: "NOT_FOUND", message: "Profesional no encontrado" });
        if (professional.status !== "approved") throw new TRPCError({ code: "NOT_FOUND", message: "Profesional no disponible" });
        return await perfilPublicoAsesor(professional);
      }),

    getAppointments: protectedProcedure.query(async ({ ctx }) => {
      if (ctx.user.role !== "professional") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "User is not a professional",
        });
      }

      const professional = await db.getProfessionalByUserId(ctx.user.id);
      if (!professional) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Professional profile not found",
        });
      }

      return await db.getProfessionalAppointments(professional.id);
    }),

    getAvailability: protectedProcedure.query(async ({ ctx }) => {
      if (ctx.user.role !== "professional") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "User is not a professional",
        });
      }

      const professional = await db.getProfessionalByUserId(ctx.user.id);
      if (!professional) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Professional profile not found",
        });
      }

      return await db.getProfessionalAvailability(professional.id);
    }),

    setAvailability: protectedProcedure
      .input(
        z.object({
          dayOfWeek: z.number().min(0).max(6),
          startTime: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/, "Hora inválida"),
          endTime: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/, "Hora inválida"),
          isAvailable: z.boolean().default(true),
          modality: z.enum(["online", "in_person", "both"]).optional().default("online"),
        })
      )
      .mutation(async ({ ctx, input }) => {
        if (ctx.user.role !== "professional") {
          throw new TRPCError({ code: "FORBIDDEN", message: "User is not a professional" });
        }
        const professional = await db.getProfessionalByUserId(ctx.user.id);
        if (!professional) throw new TRPCError({ code: "NOT_FOUND", message: "Professional profile not found" });

        // Un rango invertido (17:00–09:00) no genera ningún hueco y deja al
        // asesor creyendo que publicó horario.
        const aMinutos = (h: string) => {
          const [hh, mm] = h.split(":").map(Number);
          return hh * 60 + mm;
        };
        const inicio = aMinutos(input.startTime);
        const fin = aMinutos(input.endTime);
        if (fin <= inicio) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "La hora de fin debe ser posterior a la de inicio.",
          });
        }
        if (fin - inicio < 60) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "El bloque debe durar al menos una hora: las sesiones son de 60 minutos.",
          });
        }

        // Rangos que se pisan generan huecos duplicados en la agenda.
        const existentes = await db.getProfessionalAvailability(professional.id);
        const choque = existentes.some((r: any) => {
          if (Number(r.dayOfWeek) !== input.dayOfWeek) return false;
          return aMinutos(String(r.startTime).slice(0, 5)) < fin
            && aMinutos(String(r.endTime).slice(0, 5)) > inicio;
        });
        if (choque) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "Ya tienes un horario que se cruza con ese en ese día.",
          });
        }

        // Un bloque presencial sin modalidad presencial declarada no
        // serviría de nada: nunca se ofrecería. Se guarda como online.
        const declarada = (professional as any).sessionModality ?? "online";
        const modalidadBloque =
          declarada === "online" ? "online"
          : declarada === "in_person" ? "in_person"
          : input.modality;

        await db.createProfessionalAvailability({
          professionalId: professional.id,
          dayOfWeek: input.dayOfWeek,
          startTime: input.startTime,
          endTime: input.endTime,
          isAvailable: input.isAvailable,
          modality: modalidadBloque,
        });
        return { success: true };
      }),

    // ── Atención presencial: consultorio y modalidad ─────────────────────────

    /** Consultorio del asesor que entra a su panel, con su estado de revisión. */
    getMyClinic: protectedProcedure.query(async ({ ctx }) => {
      const professional = await db.getProfessionalByUserId(ctx.user.id);
      if (!professional) throw new TRPCError({ code: "NOT_FOUND", message: "Perfil profesional no encontrado" });
      const consultorio = await db.getClinicByProfessionalId(professional.id);
      return {
        sessionModality: ((professional as any).sessionModality ?? "online") as "online" | "in_person" | "both",
        clinic: consultorio,
      };
    }),

    /**
     * Guarda el consultorio. Queda pendiente de revisión; si ya estaba
     * aprobado y cambia la dirección o los documentos, vuelve a revisión.
     */
    saveMyClinic: protectedProcedure
      .input(
        z.object({
          name: z.string().max(255).optional(),
          address: z.string().min(8, "Escribe la dirección completa").max(500),
          city: z.string().max(120).optional(),
          state: z.string().max(120).optional(),
          country: z.string().length(2).optional(),
          photos: z.array(webUrl()).min(3, "Sube al menos 3 fotos del consultorio").max(10),
          addressProofUrl: docRef("Falta el comprobante de domicilio"),
          sanitaryLicenseUrl: docRef().optional().nullable(),
          noLicenseRequired: z.boolean().default(false),
        })
      )
      .mutation(async ({ ctx, input }) => {
        const professional = await db.getProfessionalByUserId(ctx.user.id);
        if (!professional) throw new TRPCError({ code: "NOT_FOUND", message: "Perfil profesional no encontrado" });
        if (!input.noLicenseRequired && !input.sanitaryLicenseUrl) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Sube la licencia o aviso sanitario, o marca que tu especialidad no lo requiere.",
          });
        }
        const resultado = await db.upsertClinic(professional.id, {
          name: input.name?.trim() || null,
          address: input.address.trim(),
          city: input.city?.trim() || null,
          state: input.state?.trim() || null,
          country: input.country ?? null,
          photos: input.photos,
          addressProofUrl: input.addressProofUrl,
          sanitaryLicenseUrl: input.noLicenseRequired ? null : input.sanitaryLicenseUrl ?? null,
          noLicenseRequired: input.noLicenseRequired,
        });

        // Registrar un consultorio es decir "también atiendo presencial".
        const declarada = (professional as any).sessionModality;
        if (!declarada || declarada === "online") {
          await setModalidadAsesor(professional.id, "both");
        }

        if (resultado.status === "pending") {
          avisarAdminsConsultorio(professional.id).catch(() => {});
        }
        return resultado;
      }),

    /** Enlace de Google Maps del consultorio: solo una vez aprobado. */
    setMyClinicMapsUrl: protectedProcedure
      .input(z.object({ mapsUrl: z.union([webUrl("El enlace del mapa debe empezar por https://"), z.literal("")]).nullable() }))
      .mutation(async ({ ctx, input }) => {
        const professional = await db.getProfessionalByUserId(ctx.user.id);
        if (!professional) throw new TRPCError({ code: "NOT_FOUND", message: "Perfil profesional no encontrado" });
        const consultorio = await db.getClinicByProfessionalId(professional.id);
        if (consultorio?.status !== "approved") {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "El enlace de Maps se agrega cuando el consultorio está aprobado.",
          });
        }
        await db.setClinicMapsUrl(professional.id, normalizarEnlaceMaps(input.mapsUrl));
        return { success: true };
      }),

    /** Modalidad en que atiende: solo online, solo presencial, o ambas. */
    setMySessionModality: protectedProcedure
      .input(z.object({ modality: z.enum(["online", "in_person", "both"]) }))
      .mutation(async ({ ctx, input }) => {
        const professional = await db.getProfessionalByUserId(ctx.user.id);
        if (!professional) throw new TRPCError({ code: "NOT_FOUND", message: "Perfil profesional no encontrado" });
        await setModalidadAsesor(professional.id, input.modality);
        const consultorio = await db.getClinicByProfessionalId(professional.id);
        return {
          success: true,
          // Para que el panel avise si eligió presencial sin consultorio.
          needsClinic: input.modality !== "online" && !consultorio,
        };
      }),

    removeAvailability: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ ctx, input }) => {
        if (ctx.user.role !== "professional") {
          throw new TRPCError({ code: "FORBIDDEN", message: "User is not a professional" });
        }
        const professional = await db.getProfessionalByUserId(ctx.user.id);
        if (!professional) throw new TRPCError({ code: "NOT_FOUND", message: "Professional profile not found" });
        const dbInstance = await db.getDb();
        if (!dbInstance) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const client = (dbInstance as any).$client;
        await new Promise<void>((resolve, reject) => {
          client.execute(
            "DELETE FROM professionalAvailability WHERE id = ? AND professionalId = ?",
            [input.id, professional.id],
            (err: any) => { if (err) reject(err); else resolve(); }
          );
        });
        return { success: true };
      }),

    updateProfile: protectedProcedure
      .input(z.object({
        name: z.string().max(100).optional(),           // nombre del usuario (actualiza users.name)
        bio: z.string().max(1000).optional(),
        education: z.string().max(1000).optional(),
        certifications: z.string().max(1000).optional(),
        yearsOfExperience: z.number().optional(),
        languages: z.string().max(500).optional(),
        country: z.string().max(2).optional(),
        state: z.string().max(120).optional(),
        city: z.string().max(120).optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        if (ctx.user.role !== "professional") {
          throw new TRPCError({ code: "FORBIDDEN", message: "User is not a professional" });
        }
        const professional = await db.getProfessionalByUserId(ctx.user.id);
        if (!professional) throw new TRPCError({ code: "NOT_FOUND", message: "Professional profile not found" });

        const dbInstance = await db.getDb();
        if (!dbInstance) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const client = (dbInstance as any).$client;

        // Build dynamic SET clause with ? placeholders — no string escaping
        const setParts: string[] = [];
        const params: any[] = [];

        if (input.bio !== undefined) { setParts.push("`bio` = ?"); params.push(input.bio); }
        if (input.education !== undefined) { setParts.push("`education` = ?"); params.push(input.education); }
        if (input.certifications !== undefined) { setParts.push("`certifications` = ?"); params.push(input.certifications); }
        if (input.yearsOfExperience !== undefined) { setParts.push("`yearsOfExperience` = ?"); params.push(Number(input.yearsOfExperience)); }
        if (input.country !== undefined) { setParts.push("`country` = ?"); params.push(input.country || null); }
        if (input.state !== undefined) { setParts.push("`state` = ?"); params.push(input.state || null); }
        if (input.city !== undefined) { setParts.push("`city` = ?"); params.push(input.city || null); }
        setParts.push("`updatedAt` = NOW()");

        if (setParts.length > 1) {
          await new Promise<void>((resolve, reject) => {
            client.execute(
              `UPDATE \`professionals\` SET ${setParts.join(", ")} WHERE \`id\` = ?`,
              [...params, professional.id],
              (err: any) => { if (err) reject(err); else resolve(); }
            );
          });
        }

        // Actualizar nombre del usuario si fue provisto
        if (input.name !== undefined && input.name.trim()) {
          await new Promise<void>((resolve) => {
            client.execute(
              "UPDATE `users` SET `name` = ?, `updatedAt` = NOW() WHERE `id` = ?",
              [input.name!.trim(), ctx.user.id],
              () => resolve()
            );
          });
        }

        // Try to update languages separately (column may not exist yet)
        if (input.languages !== undefined) {
          await new Promise<void>((resolve) => {
            client.execute(
              "UPDATE `professionals` SET `languages` = ? WHERE `id` = ?",
              [input.languages, professional.id],
              () => resolve()
            );
          });
        }

        return { success: true };
      }),

    getFeatured: publicProcedure
      .input(z.object({ limit: z.number().optional().default(6) }))
      .query(async ({ input }) => {
        return await db.getFeaturedProfessionals(input.limit);
      }),

    getPublicProfile: publicProcedure
      .input(z.object({ id: z.number() }))
      .query(async ({ input }) => {
        // Antes devolvía la fila completa del asesor y de su usuario a cualquiera
        // sin sesión: documento de identidad, creencias, correo, teléfono y el
        // hash de la contraseña. Ahora responde lo mismo que el perfil público.
        const professional = await db.getProfessionalById(input.id);
        if (!professional || professional.status !== "approved") {
          throw new TRPCError({ code: "NOT_FOUND", message: "Professional not found" });
        }
        return await perfilPublicoAsesor(professional);
      }),

    updatePhoto: protectedProcedure
      .input(z.object({ photoUrl: webUrl() }))
      .mutation(async ({ ctx, input }) => {
        if (ctx.user.role !== "professional") {
          throw new TRPCError({ code: "FORBIDDEN", message: "User is not a professional" });
        }
        const professional = await db.getProfessionalByUserId(ctx.user.id);
        if (!professional) throw new TRPCError({ code: "NOT_FOUND", message: "Professional profile not found" });
        const dbInstance = await db.getDb();
        if (!dbInstance) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const { professionals } = await import("../drizzle/schema");
        const { eq } = await import("drizzle-orm");
        await dbInstance.update(professionals).set({
          profilePhoto: input.photoUrl,
          updatedAt: new Date(),
        }).where(eq(professionals.id, professional.id));
        return { success: true };
      }),

    getBlockedDays: protectedProcedure.query(async ({ ctx }) => {
      if (ctx.user.role !== "professional") {
        throw new TRPCError({ code: "FORBIDDEN", message: "User is not a professional" });
      }
      const professional = await db.getProfessionalByUserId(ctx.user.id);
      if (!professional) throw new TRPCError({ code: "NOT_FOUND", message: "Professional profile not found" });
      // SQL crudo: el query builder de Drizzle no funciona contra TiDB.
      const dbInstance = await db.getDb();
      if (!dbInstance) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
      const client = (dbInstance as any).$client;
      return await new Promise<any[]>((resolve, reject) => {
        client.execute(
          "SELECT id, professionalId, blockedDate, reason, createdAt FROM blockedDays WHERE professionalId = ? ORDER BY blockedDate",
          [professional.id],
          (err: any, results: any) => {
            if (err) reject(err);
            else resolve(Array.isArray(results) ? results : []);
          }
        );
      });
    }),

    addBlockedDay: protectedProcedure
      .input(z.object({
        blockedDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Formato debe ser YYYY-MM-DD"),
        reason: z.string().max(255).optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        if (ctx.user.role !== "professional") {
          throw new TRPCError({ code: "FORBIDDEN", message: "User is not a professional" });
        }
        const professional = await db.getProfessionalByUserId(ctx.user.id);
        if (!professional) throw new TRPCError({ code: "NOT_FOUND", message: "Professional profile not found" });
        const dbInstance = await db.getDb();
        if (!dbInstance) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const client = (dbInstance as any).$client;
        // INSERT IGNORE-style: bloquear dos veces el mismo día no es un error
        // para quien lo pide, así que no se le muestra uno.
        await new Promise<void>((resolve, reject) => {
          client.execute(
            `INSERT INTO blockedDays (professionalId, blockedDate, reason)
             SELECT ?, ?, ? FROM DUAL
             WHERE NOT EXISTS (
               SELECT 1 FROM blockedDays WHERE professionalId = ? AND blockedDate = ?
             )`,
            [professional.id, input.blockedDate, input.reason ?? null, professional.id, input.blockedDate],
            (err: any) => (err ? reject(err) : resolve())
          );
        });

        // Bloquear el día no cancela lo que ya estaba apartado; el asesor
        // tiene que saberlo para avisar o cancelar esas citas él mismo.
        const citasEseDia = await new Promise<number>((resolve) => {
          client.execute(
            `SELECT COUNT(*) AS total FROM appointments
             WHERE professionalId = ? AND status NOT IN ('canceled', 'completed')
               AND DATE(appointmentDate) = ?`,
            [professional.id, input.blockedDate],
            (err: any, results: any) => {
              if (err) { resolve(0); return; }
              resolve(Number(Array.isArray(results) ? results[0]?.total : 0) || 0);
            }
          );
        });
        return { success: true, citasEseDia };
      }),

    removeBlockedDay: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ ctx, input }) => {
        if (ctx.user.role !== "professional") {
          throw new TRPCError({ code: "FORBIDDEN", message: "User is not a professional" });
        }
        const professional = await db.getProfessionalByUserId(ctx.user.id);
        if (!professional) throw new TRPCError({ code: "NOT_FOUND", message: "Professional profile not found" });
        const dbInstance = await db.getDb();
        if (!dbInstance) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const client = (dbInstance as any).$client;
        await new Promise<void>((resolve, reject) => {
          client.execute(
            "DELETE FROM blockedDays WHERE id = ? AND professionalId = ?",
            [input.id, professional.id],
            (err: any) => (err ? reject(err) : resolve())
          );
        });
        return { success: true };
      }),

    getWallet: protectedProcedure.query(async ({ ctx }) => {
      if (ctx.user.role !== "professional") {
        throw new TRPCError({ code: "FORBIDDEN", message: "User is not a professional" });
      }
      const professional = await db.getProfessionalByUserId(ctx.user.id);
      if (!professional) throw new TRPCError({ code: "NOT_FOUND", message: "Professional profile not found" });

      const {
        getProfessionalWallet, getProfessionalEarningsHistory, getProfessionalWithdrawals,
        getProfessionalPenalties, getPendingPenaltyTotal, PLATFORM_COMMISSION_RATE,
      } = await import("./professionalWallet");
      const { MIN_WITHDRAWAL_MXN, isWithdrawalDay } = await import("@shared/policies");
      const [wallet, earnings, withdrawals, penalties, pendingCharges] = await Promise.all([
        getProfessionalWallet(professional.id),
        getProfessionalEarningsHistory(professional.id),
        getProfessionalWithdrawals(professional.id),
        getProfessionalPenalties(professional.id),
        getPendingPenaltyTotal(professional.id),
      ]);
      return {
        wallet,
        earnings,
        withdrawals,
        /** Cargos por no presentarse o cancelar tarde, con lo cobrado y lo pendiente. */
        penalties,
        /** Total de cargos aún no cobrados; se descuenta de las próximas ganancias. */
        pendingCharges,
        policy: {
          commissionRate: PLATFORM_COMMISSION_RATE,
          professionalRate: 1 - PLATFORM_COMMISSION_RATE,
          minWithdrawal: MIN_WITHDRAWAL_MXN,
          /** El cobro solo se puede solicitar los lunes (hora del centro de México). */
          isWithdrawalDay: isWithdrawalDay(),
        },
      };
    }),

    getEarningsHistory: protectedProcedure.query(async ({ ctx }) => {
      if (ctx.user.role !== "professional") {
        throw new TRPCError({ code: "FORBIDDEN", message: "User is not a professional" });
      }
      const professional = await db.getProfessionalByUserId(ctx.user.id);
      if (!professional) throw new TRPCError({ code: "NOT_FOUND", message: "Professional profile not found" });
      const { getProfessionalEarningsHistory } = await import("./professionalWallet");
      return await getProfessionalEarningsHistory(professional.id);
    }),

    requestWithdrawal: protectedProcedure
      .input(z.object({
        amount: z.number().positive(),
        paymentMethod: z.enum(["clabe", "binance", "paypal", "other"]),
        paymentDetails: z.string().max(1000),
        notes: z.string().max(500).optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        if (ctx.user.role !== "professional") {
          throw new TRPCError({ code: "FORBIDDEN", message: "User is not a professional" });
        }
        const professional = await db.getProfessionalByUserId(ctx.user.id);
        if (!professional) throw new TRPCError({ code: "NOT_FOUND", message: "Professional profile not found" });

        const { getProfessionalWallet, createWithdrawalRequest, getProfessionalWithdrawals } = await import("./professionalWallet");
        const wallet = await getProfessionalWallet(professional.id);
        const balance = parseFloat(wallet?.balance ?? "0");

        const { MIN_WITHDRAWAL_MXN, isWithdrawalDay } = await import("@shared/policies");
        if (!isWithdrawalDay()) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "El cobro se solicita los lunes. Vuelve el próximo lunes para pedirlo." });
        }
        if (input.amount < MIN_WITHDRAWAL_MXN) {
          throw new TRPCError({ code: "BAD_REQUEST", message: `El cobro mínimo es de $${MIN_WITHDRAWAL_MXN} MXN` });
        }
        if (input.amount > balance) {
          throw new TRPCError({ code: "BAD_REQUEST", message: `Saldo insuficiente. Disponible: $${balance.toFixed(2)} MXN` });
        }

        // Block if there's already a pending withdrawal
        const existing = await getProfessionalWithdrawals(professional.id);
        const hasPending = existing.some((w: any) => w.status === "pending");
        if (hasPending) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Ya tienes una solicitud de retiro pendiente" });
        }

        const clabe = input.paymentMethod === "clabe" ? input.paymentDetails : null;
        await createWithdrawalRequest(professional.id, input.amount, clabe, input.paymentMethod, input.paymentDetails, input.notes);

        // Notification to professional
        createNotification({
          userId: ctx.user.id,
          type: "withdrawal_requested",
          title: "💸 Solicitud de retiro enviada",
          message: `Tu solicitud de retiro por $${input.amount} MXN fue recibida. Se procesa los lunes.`,
          link: "/panel-profesional#ganancias",
          audience: "professional",
        }).catch(() => {});

        // Notification to admin(s)
        const profUser = await db.getUserById(professional.userId);
        const admins = await db.getAdminUsers();
        for (const admin of admins) {
          createNotification({
            userId: admin.id,
            type: "withdrawal_requested",
            title: "💸 Nueva solicitud de retiro",
            message: `${profUser?.name ?? "Un profesional"} solicitó un retiro de $${input.amount.toLocaleString("es-MX")} MXN.`,
            link: "/admin#retiros",
            audience: "user",
          }).catch(() => {});
        }

        // Emails (fire-and-forget)
        const { sendWithdrawalRequestEmail, sendWithdrawalReceivedEmail } = await import("./email");
        const profEmail = profUser?.email ?? "";
        const profName = profUser?.name ?? "Profesional";

        // Email to admin
        if (profEmail) {
          sendWithdrawalRequestEmail({
            adminEmail: process.env.ADMIN_EMAIL ?? "Adm@inteira.mx",
            professionalName: profName,
            professionalEmail: profEmail,
            amount: input.amount,
            paymentMethod: input.paymentMethod,
            paymentDetails: input.paymentDetails,
            notes: input.notes,
          })
            .then((ok) => console.log(`[Withdrawal] Admin email ${ok ? "sent" : "failed (Resend returned false)"}`))
            .catch((err) => console.error("[Withdrawal] Admin email error:", err?.message));

          // Confirmation email to professional
          sendWithdrawalReceivedEmail({
            professionalEmail: profEmail,
            professionalName: profName,
            amount: input.amount,
            paymentMethod: input.paymentMethod,
            paymentDetails: input.paymentDetails,
          })
            .then((ok) => console.log(`[Withdrawal] Professional confirmation email ${ok ? "sent to " + profEmail : "failed (Resend returned false)"}`))
            .catch((err) => console.error("[Withdrawal] Professional email error:", err?.message));
        } else {
          console.warn("[Withdrawal] No professional email found — skipping emails for professionalId:", professional.id);
        }

        return {
          success: true,
          message: `Solicitud de $${input.amount.toLocaleString("es-MX")} MXN enviada. Se procesa los lunes.`,
        };
      }),

    getMyReviews: protectedProcedure.query(async ({ ctx }) => {
      if (ctx.user.role !== "professional") {
        throw new TRPCError({ code: "FORBIDDEN", message: "User is not a professional" });
      }
      const professional = await db.getProfessionalByUserId(ctx.user.id);
      if (!professional) throw new TRPCError({ code: "NOT_FOUND", message: "Professional profile not found" });
      const reviews = await db.getProfessionalReviews(professional.id);
      // Enrich with user name
      const enriched = await Promise.all(
        reviews.map(async (r) => {
          const user = await db.getUserById(r.userId);
          return { ...r, userName: user?.name ?? "Usuario" };
        })
      );
      return enriched;
    }),
  }),

  // Review routes
  review: router({
    create: protectedProcedure
      .input(z.object({
        professionalId: z.number(),
        appointmentId: z.number().optional(),
        rating: z.number().min(1).max(5),
        comment: z.string().max(2000).optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        const dbConn = await db.getDb();
        if (!dbConn) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB no disponible" });
        const client = (dbConn as any).$client;

        // Solo reseña quien tuvo una sesión realizada con ese especialista.
        // Antes bastaba con tener cuenta: cualquiera podía calificar a
        // cualquiera (incluido un asesor a sí mismo) y mover el promedio.
        if (input.appointmentId) {
          const apt = await db.getAppointmentById(input.appointmentId);
          if (!apt || Number(apt.userId) !== Number(ctx.user.id) || Number(apt.professionalId) !== Number(input.professionalId)) {
            throw new TRPCError({ code: "FORBIDDEN", message: "Cita no válida" });
          }
          if (!["completed", "pending_review"].includes(apt.status)) {
            throw new TRPCError({ code: "BAD_REQUEST", message: "Solo puedes reseñar sesiones realizadas" });
          }
        } else {
          const realizadas = await new Promise<any[]>((resolve) => {
            client.execute(
              "SELECT id FROM appointments WHERE userId = ? AND professionalId = ? AND status = 'completed' LIMIT 1",
              [ctx.user.id, input.professionalId],
              (err: any, r: any) => resolve(err || !Array.isArray(r) ? [] : r)
            );
          });
          if (realizadas.length === 0) {
            throw new TRPCError({
              code: "FORBIDDEN",
              message: "Podrás dejar tu reseña cuando hayas tenido una sesión con este especialista.",
            });
          }
        }

        // Limitar a 1 reseña por profesional por usuario
        const existingReview = await new Promise<any[]>((resolve) => {
          client.execute(
            "SELECT id FROM reviews WHERE userId = ? AND professionalId = ? LIMIT 1",
            [ctx.user.id, input.professionalId],
            (err: any, results: any) => resolve(Array.isArray(results) ? results : [])
          );
        });
        if (existingReview.length > 0) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Ya dejaste una reseña para este profesional" });
        }

        // Verificar si ya existe un review del mismo usuario para esta cita o profesional
        const duplicateCheck = await new Promise<any[]>((resolve) => {
          const [sql, params] = input.appointmentId
            ? [
                "SELECT id FROM reviews WHERE userId = ? AND appointmentId = ? LIMIT 1",
                [ctx.user.id, input.appointmentId],
              ]
            : [
                "SELECT id FROM reviews WHERE userId = ? AND professionalId = ? LIMIT 1",
                [ctx.user.id, input.professionalId],
              ];
          client.execute(sql, params, (err: any, results: any) => {
            if (err) { console.error("[review.create] duplicate check:", err?.message); resolve([]); }
            else resolve(Array.isArray(results) ? results : []);
          });
        });

        if (duplicateCheck.length > 0) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: input.appointmentId
              ? "Ya has calificado esta cita anteriormente"
              : "Ya has calificado a este profesional anteriormente",
          });
        }

        // INSERT review
        await new Promise<void>((resolve, reject) => {
          client.execute(
            `INSERT INTO reviews (appointmentId, userId, professionalId, rating, comment, isVerified)
             VALUES (?, ?, ?, ?, ?, false)`,
            [
              input.appointmentId ?? null,
              ctx.user.id,
              input.professionalId,
              input.rating,
              input.comment ?? null,
            ],
            (err: any) => {
              if (err && !String(err).includes("Duplicate")) reject(err);
              else resolve();
            }
          );
        });

        // UPDATE professional averageRating + totalReviews
        await new Promise<void>((resolve) => {
          client.execute(
            `UPDATE professionals
             SET averageRating = (SELECT AVG(rating) FROM reviews WHERE professionalId = ?),
                 totalReviews  = (SELECT COUNT(*) FROM reviews WHERE professionalId = ?),
                 updatedAt = NOW()
             WHERE id = ?`,
            [input.professionalId, input.professionalId, input.professionalId],
            (err: any) => { if (err) console.error("[review.create] avg update:", err?.message); resolve(); }
          );
        });

        return { success: true };
      }),

    getByProfessional: publicProcedure
      .input(z.object({ professionalId: z.number() }))
      .query(async ({ input }) => {
        return await db.getProfessionalReviews(input.professionalId);
      }),
  }),

  // Admin routes
  admin: router({
    getMetrics: adminOnly.query(async ({ ctx }) => {
      if (ctx.user.role !== "admin") {
        throw new TRPCError({ code: "FORBIDDEN", message: "User is not an admin" });
      }
      return await db.getAdminMetrics();
    }),

    // ── Consultorios (atención presencial) ───────────────────────────────────

    listClinics: adminOnly
      .input(z.object({ status: z.enum(["pending", "approved", "rejected"]).optional() }).optional())
      .query(async ({ ctx, input }) => {
        requireAdmin(ctx);
        return await db.listClinicsForAdmin(input?.status);
      }),

    reviewClinic: adminOnly
      .input(
        z.object({
          professionalId: z.number(),
          decision: z.enum(["approved", "rejected"]),
          reason: z.string().max(1000).optional(),
        })
      )
      .mutation(async ({ ctx, input }) => {
        requireAdmin(ctx);
        if (input.decision === "rejected" && !input.reason?.trim()) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Escribe el motivo del rechazo: el asesor lo ve para corregirlo.",
          });
        }
        const consultorio = await db.getClinicByProfessionalId(input.professionalId);
        if (!consultorio) throw new TRPCError({ code: "NOT_FOUND", message: "Ese asesor no tiene consultorio registrado" });

        await db.reviewClinic(input.professionalId, input.decision, input.reason?.trim() ?? null);

        const professional = await db.getProfessionalById(input.professionalId);
        if (professional) {
          const { createNotification } = await import("./notifications");
          createNotification({
            userId: professional.userId,
            type: "info",
            title: input.decision === "approved" ? "🏥 Consultorio aprobado" : "🏥 Consultorio no aprobado",
            message:
              input.decision === "approved"
                ? "Ya puedes recibir citas presenciales. Agrega el enlace de Google Maps y marca tus horarios de consultorio."
                : `Revisa lo que hay que corregir: ${input.reason?.trim()}`,
            link: "/panel-profesional#consultorio",
            audience: "professional",
          }).catch(() => {});
        }
        return { success: true };
      }),

    /** El admin también puede poner o corregir el enlace de Maps. */
    setClinicMapsUrl: adminOnly
      .input(z.object({ professionalId: z.number(), mapsUrl: z.union([webUrl("El enlace del mapa debe empezar por https://"), z.literal("")]).nullable() }))
      .mutation(async ({ ctx, input }) => {
        requireAdmin(ctx);
        const consultorio = await db.getClinicByProfessionalId(input.professionalId);
        if (!consultorio) throw new TRPCError({ code: "NOT_FOUND", message: "Ese asesor no tiene consultorio registrado" });
        await db.setClinicMapsUrl(input.professionalId, normalizarEnlaceMaps(input.mapsUrl));
        return { success: true };
      }),

    /**
     * Citas presenciales que terminaron sin código de llegada. No se pagan
     * solas: las resuelve una persona del equipo.
     */
    listInPersonReviews: adminOnly.query(async ({ ctx }) => {
      requireAdmin(ctx);
      const dbInstance = await db.getDb();
      if (!dbInstance) return [];
      return await new Promise<any[]>((resolve) => {
        (dbInstance as any).$client.execute(
          `SELECT a.id, a.appointmentDate, a.durationMinutes, a.status, a.clinicAddress, a.updatedAt,
                  u.name AS userName, u.email AS userEmail,
                  pu.name AS professionalName, pu.email AS professionalEmail
             FROM appointments a
             JOIN users u ON u.id = a.userId
             JOIN professionals p ON p.id = a.professionalId
             JOIN users pu ON pu.id = p.userId
            WHERE a.modality = 'in_person' AND a.checkedInAt IS NULL AND a.status = 'pending_review'
            ORDER BY a.appointmentDate ASC`,
          [],
          (err: any, r: any) => {
            if (err) { console.error("[admin] listInPersonReviews:", err?.message); resolve([]); }
            else resolve(Array.isArray(r) ? r : []);
          }
        );
      });
    }),

    /**
     * Resolver una cita presencial sin código: "held" la da por hecha (se
     * cobra al cliente y se paga al asesor); "refund" la cancela y devuelve
     * los créditos.
     */
    resolveInPersonAppointment: adminOnly
      .input(z.object({ appointmentId: z.number(), decision: z.enum(["held", "refund"]), note: z.string().max(500).optional() }))
      .mutation(async ({ ctx, input }) => {
        requireAdmin(ctx);
        const cita: any = await db.getAppointmentById(input.appointmentId);
        if (!cita) throw new TRPCError({ code: "NOT_FOUND", message: "Cita no encontrada" });
        if (cita.modality !== "in_person" || cita.status !== "pending_review") {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Esta cita no está esperando revisión presencial." });
        }
        const dbInstance = await db.getDb();
        if (!dbInstance) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const client = (dbInstance as any).$client;
        const { createNotification } = await import("./notifications");
        const professional = await db.getProfessionalById(cita.professionalId);

        if (input.decision === "held") {
          const cambio = await new Promise<number>((resolve, reject) => {
            client.execute(
              "UPDATE appointments SET status = 'completed', updatedAt = NOW() WHERE id = ? AND status = 'pending_review'",
              [cita.id],
              (err: any, r: any) => (err ? reject(err) : resolve(Number(r?.affectedRows ?? 0)))
            );
          });
          if (cambio === 0) return { success: true };
          const { confirmCredits, getAppointmentBilling } = await import("./credits");
          const { creditProfessionalEarning } = await import("./professionalWallet");
          await confirmCredits(cita.id);
          const billing = await getAppointmentBilling(cita.id);
          await creditProfessionalEarning(
            cita.professionalId, cita.id,
            ((professional as any)?.tier ?? "basic") as "basic" | "pro",
            billing.sessionType, billing.pricingType
          );
          if (professional) {
            createNotification({
              userId: professional.userId,
              type: "new_earning",
              title: "Cita presencial confirmada",
              message: "Revisamos tu cita presencial y se liberó tu pago.",
              link: "/panel-profesional#ganancias",
              audience: "professional",
            }).catch(() => {});
          }
          return { success: true };
        }

        const cambio = await new Promise<number>((resolve, reject) => {
          client.execute(
            `UPDATE appointments SET status = 'canceled', canceledBy = 'admin', canceledAt = NOW(),
                    cancellationReason = ?, updatedAt = NOW()
              WHERE id = ? AND status = 'pending_review'`,
            [input.note?.trim() || "Cita presencial sin llegada registrada", cita.id],
            (err: any, r: any) => (err ? reject(err) : resolve(Number(r?.affectedRows ?? 0)))
          );
        });
        if (cambio === 0) return { success: true };
        const { refundCredits } = await import("./credits");
        const devueltos = await refundCredits(cita.userId, cita.id, "cita presencial sin llegada registrada");
        createNotification({
          userId: cita.userId,
          type: "refund",
          title: "💰 Créditos devueltos",
          message: `Revisamos tu cita presencial y te devolvimos ${devueltos} créditos.`,
          link: "/wallet",
          audience: "user",
        }).catch(() => {});
        return { success: true };
      }),
    /**
     * Citas online cuya asistencia no se pudo decidir sola (Daily no
     * respondió, alguien pulsó Entrar sin quedar registrado, coincidieron muy
     * poco…). No mueven dinero hasta que una persona del equipo las resuelve.
     * Incluye lo que se sabe: conexiones en la sala y clics en la app.
     */
    listAttendanceReviews: adminOnly.query(async ({ ctx }) => {
      requireAdmin(ctx);
      const dbInstance = await db.getDb();
      if (!dbInstance) return [];
      const client = (dbInstance as any).$client;
      const q = (sql: string, params: any[] = []) =>
        new Promise<any[]>((resolve) => {
          client.execute(sql, params, (err: any, r: any) => {
            if (err) { console.error("[admin] listAttendanceReviews:", err?.message); resolve([]); }
            else resolve(Array.isArray(r) ? r : []);
          });
        });
      const citas = await q(
        `SELECT a.id, a.appointmentDate, a.durationMinutes, a.timezoneOffset, a.attendanceNote, a.attendanceDecidedAt,
                a.userJoinedAt, a.professionalJoinedAt,
                u.name AS userName, u.email AS userEmail,
                pu.name AS professionalName, pu.email AS professionalEmail
           FROM appointments a
           JOIN users u ON u.id = a.userId
           JOIN professionals p ON p.id = a.professionalId
           JOIN users pu ON pu.id = p.userId
          WHERE a.modality = 'online' AND a.status = 'pending_review' AND a.attendanceOutcome = 'needs_review'
          ORDER BY a.appointmentDate ASC
          LIMIT 200`
      );
      if (citas.length === 0) return [];
      const presencia = await q(
        `SELECT appointmentId, role, joinedAt, leftAt, source FROM callPresence
          WHERE appointmentId IN (${citas.map(() => "?").join(",")}) ORDER BY joinedAt ASC`,
        citas.map((c) => c.id)
      );
      return citas.map((c) => ({
        ...c,
        presence: presencia.filter((p) => Number(p.appointmentId) === Number(c.id)),
      }));
    }),

    /**
     * Resolver una cita online en revisión. Aplica exactamente la misma regla
     * que habría aplicado el sistema:
     *  · held                → realizada: se cobra y se paga 70/30
     *  · professional_absent → reintegro al cliente + cargo de $100 al asesor
     *  · user_absent         → no-show del cliente: se paga 70/30
     *  · both_absent         → ambos penalizados; todo a favor de Inteira
     *  · refund              → falla de la plataforma: reembolso, sin cargos
     */
    resolveAttendanceReview: adminOnly
      .input(z.object({
        appointmentId: z.number(),
        decision: z.enum(["held", "professional_absent", "user_absent", "both_absent", "refund"]),
        note: z.string().max(200).optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        requireAdmin(ctx);
        const { loadSettlementRow, resolveReview } = await import("./attendanceSettlement");
        const row = await loadSettlementRow(input.appointmentId);
        if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Cita no encontrada" });
        if (row.status !== "pending_review" || row.attendanceOutcome !== "needs_review") {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Esta cita no está esperando revisión de asistencia." });
        }
        const applied = await resolveReview(row, input.decision, input.note);
        return { success: true, applied };
      }),

    /**
     * Historial completo de una cita: conexiones a la sala, movimientos de
     * créditos, pago y cargos al asesor, y correos enviados con su estado.
     */
    getAppointmentHistory: adminOnly
      .input(z.object({ appointmentId: z.number() }))
      .query(async ({ ctx, input }) => {
        requireAdmin(ctx);
        const dbInstance = await db.getDb();
        if (!dbInstance) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const client = (dbInstance as any).$client;
        const q = (sql: string) =>
          new Promise<any[]>((resolve) => {
            client.execute(sql, [input.appointmentId], (err: any, r: any) => {
              if (err) { console.error("[admin] getAppointmentHistory:", err?.message); resolve([]); }
              else resolve(Array.isArray(r) ? r : []);
            });
          });
        const [cita] = await q(
          `SELECT id, userId, professionalId, appointmentDate, durationMinutes, status, modality,
                  attendanceOutcome, attendanceDecidedAt, attendanceNote, userJoinedAt, professionalJoinedAt,
                  checkedInAt, canceledAt, canceledBy, cancellationReason, penaltyAmount, penaltyType, createdAt, updatedAt
             FROM appointments WHERE id = ? LIMIT 1`
        );
        if (!cita) throw new TRPCError({ code: "NOT_FOUND", message: "Cita no encontrada" });
        const [presence, credits, earnings, penalties, emails] = await Promise.all([
          q("SELECT role, joinedAt, leftAt, source FROM callPresence WHERE appointmentId = ? ORDER BY joinedAt ASC"),
          q("SELECT id, userId, batchId, delta, reason, description, createdAt FROM creditTransactions WHERE appointmentId = ? ORDER BY id ASC"),
          q("SELECT grossAmount, commissionRate, commissionAmount, netAmount, status, createdAt FROM professionalEarnings WHERE appointmentId = ?"),
          q("SELECT amount, collectedAmount, penaltyType, reason, status, createdAt FROM professionalPenalties WHERE appointmentId = ? ORDER BY id ASC"),
          q("SELECT recipientEmail, emailType, subject, status, errorMessage, sentAt, createdAt FROM emailLogs WHERE appointmentId = ? ORDER BY id ASC"),
        ]);
        return { appointment: cita, presence, credits, earnings, penalties, emails };
      }),

    getAppointmentsByDay: adminOnly
      .input(z.object({ days: z.number().optional().default(30) }))
      .query(async ({ ctx, input }) => {
        if (ctx.user.role !== "admin") {
          throw new TRPCError({ code: "FORBIDDEN", message: "User is not an admin" });
        }
        return await db.getAppointmentsByDay(input.days);
      }),
    getRecentAppointments: adminOnly
      .input(z.object({ limit: z.number().optional().default(10) }))
      .query(async ({ ctx, input }) => {
        if (ctx.user.role !== "admin") {
          throw new TRPCError({ code: "FORBIDDEN", message: "User is not an admin" });
        }
        return await db.getRecentAppointments(input.limit);
      }),
    getTopProfessionals: adminOnly
      .input(z.object({ limit: z.number().optional().default(5) }))
      .query(async ({ ctx, input }) => {
        if (ctx.user.role !== "admin") {
          throw new TRPCError({ code: "FORBIDDEN", message: "User is not an admin" });
        }
        return await db.getTopProfessionals(input.limit);
      }),

    getUsers: adminOnly.query(async ({ ctx }) => {
      if (ctx.user.role !== "admin") {
        throw new TRPCError({ code: "FORBIDDEN", message: "User is not an admin" });
      }
      const dbInstance = await db.getDb();
      if (!dbInstance) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
      const client = (dbInstance as any).$client;

      const sql = `
        SELECT
          u.id, u.name, u.email, u.role, u.adminScope, u.createdAt, u.loginMethod, u.profileImage,
          (SELECT cb.source FROM \`creditBatches\` cb
           WHERE cb.userId = u.id
             AND cb.source IN ('plan_basic', 'plan_pro')
             AND cb.expiresAt > NOW()
             AND cb.remaining > 0
             AND cb.expiredEarly = 0
           ORDER BY cb.createdAt DESC LIMIT 1) AS activePlan,
          COALESCE((SELECT SUM(GREATEST(0, cb2.remaining - cb2.reservedAmount))
           FROM \`creditBatches\` cb2
           WHERE cb2.userId = u.id
             AND cb2.remaining > 0
             AND cb2.expiredEarly = 0
             AND cb2.expiresAt > NOW()), 0) AS creditBalance,
          COALESCE((SELECT SUM(cb3.reservedAmount) FROM \`creditBatches\` cb3
           WHERE cb3.userId = u.id AND cb3.remaining > 0 AND cb3.expiredEarly = 0
             AND cb3.expiresAt > NOW()), 0) AS reservedCredits,
          (SELECT pw.balance FROM \`professionalWallet\` pw
           JOIN \`professionals\` pr ON pr.id = pw.professionalId
           WHERE pr.userId = u.id LIMIT 1) AS professionalBalance,
          (SELECT pw2.pendingWithdrawal FROM \`professionalWallet\` pw2
           JOIN \`professionals\` pr2 ON pr2.id = pw2.professionalId
           WHERE pr2.userId = u.id LIMIT 1) AS professionalPending,
          (SELECT pw3.totalEarned FROM \`professionalWallet\` pw3
           JOIN \`professionals\` pr3 ON pr3.id = pw3.professionalId
           WHERE pr3.userId = u.id LIMIT 1) AS professionalTotalEarned,
          (SELECT COUNT(*) FROM \`appointments\` a WHERE a.userId = u.id) AS totalAppointments
        FROM \`users\` u
        WHERE u.role IN ('user', 'professional', 'admin')
        ORDER BY u.createdAt DESC
      `;

      const rows = await new Promise<any[]>((resolve, reject) => {
        client.execute(sql, [], (err: any, results: any) => {
          if (err) reject(err);
          else resolve(Array.isArray(results) ? results : []);
        });
      });

      return rows as Array<{
        id: number;
        name: string;
        email: string;
        role: string;
        createdAt: string;
        loginMethod: string;
        profileImage: string | null;
        activePlan: string | null;
        creditBalance: number;
        totalAppointments: number;
      }>;
    }),

    deleteUser: adminOnly
      .input(z.object({ userId: z.number() }))
      .mutation(async ({ ctx, input }) => {
        requireFullAdmin(ctx);
        if (input.userId === ctx.user.id) throw new TRPCError({ code: "BAD_REQUEST", message: "No puedes eliminarte a ti mismo" });
        const dbInstance = await db.getDb();
        if (!dbInstance) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const client = (dbInstance as any).$client;
        const q = (sql: string, params: any[]) => new Promise<void>((resolve) => {
          client.execute(sql, params, () => resolve());
        });
        // Obtener professionalId si existe
        const profRows = await new Promise<any[]>((resolve) => {
          client.execute("SELECT id FROM professionals WHERE userId = ?", [input.userId],
            (err: any, r: any) => resolve(Array.isArray(r) ? r : []));
        });
        const profId = profRows[0]?.id;
        if (profId) {
          await q("DELETE FROM professionalAvailability WHERE professionalId = ?", [profId]);
          await q("DELETE FROM professionalEarnings WHERE professionalId = ?", [profId]);
          await q("DELETE FROM professionalWallet WHERE professionalId = ?", [profId]);
          await q("DELETE FROM reviews WHERE professionalId = ?", [profId]);
          await q("DELETE FROM professionals WHERE id = ?", [profId]);
        }
        await q("DELETE FROM appointments WHERE userId = ?", [input.userId]);
        await q("DELETE FROM creditBatches WHERE userId = ?", [input.userId]);
        await q("DELETE FROM creditTransactions WHERE userId = ?", [input.userId]);
        await q("DELETE FROM notifications WHERE userId = ?", [input.userId]);
        await q("DELETE FROM emailOtps WHERE email = (SELECT email FROM users WHERE id = ?)", [input.userId]);
        await new Promise<void>((resolve, reject) => {
          client.execute("DELETE FROM users WHERE id = ? AND role != 'admin'", [input.userId],
            (err: any) => { if (err) reject(err); else resolve(); });
        });
        return { success: true };
      }),

    changeUserRole: adminOnly
      .input(z.object({ userId: z.number(), role: z.enum(["user", "professional", "admin"]) }))
      .mutation(async ({ ctx, input }) => {
        requireFullAdmin(ctx);
        const dbInstance = await db.getDb();
        if (!dbInstance) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const client = (dbInstance as any).$client;
        await new Promise<void>((resolve, reject) => {
          client.execute(
            "UPDATE users SET role = ? WHERE id = ?",
            [input.role, input.userId],
            (err: any) => { if (err) reject(err); else resolve(); }
          );
        });
        return { success: true };
      }),

    /**
     * Resumen financiero por profesional: sesiones por estado, lo que factura
     * la plataforma (comisión) y lo que gana el profesional (neto).
     * Los montos salen de professionalEarnings, que guarda el desglose exacto
     * aplicado en su momento — no se recalcula con las tarifas de hoy.
     */
    getProfessionalsFinancials: adminOnly
      .input(z.object({
        from: z.string().optional(),
        to: z.string().optional(),
      }).optional())
      .query(async ({ ctx, input }) => {
        requireAdmin(ctx);
        const dbInstance = await db.getDb();
        if (!dbInstance) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const client = (dbInstance as any).$client;

        const from = input?.from || null;
        const to = input?.to || null;
        // El filtro se arma solo con las fechas presentes: nada de `? IS NULL`,
        // que obliga a pasar placeholders de más y es donde se rompía antes.
        const dateParts: string[] = [];
        const dateParams: any[] = [];
        if (from) { dateParts.push("AND a.appointmentDate >= ?"); dateParams.push(from); }
        if (to)   { dateParts.push("AND a.appointmentDate <= ?"); dateParams.push(to); }
        const dateFilter = dateParts.join(" ");

        const sql = `
          SELECT
            p.id AS professionalId,
            p.tier,
            p.status,
            p.country,
            p.state,
            u.id AS userId,
            u.name AS professionalName,
            u.email AS professionalEmail,
            u.profileImage,
            s.name AS specialtyName,
            COALESCE(pw.balance, 0)           AS walletBalance,
            COALESCE(pw.pendingWithdrawal, 0) AS walletPending,
            COALESCE(pw.totalWithdrawn, 0)    AS walletWithdrawn,
            (SELECT COUNT(*) FROM \`appointments\` a
              WHERE a.professionalId = p.id AND a.status = 'completed' ${dateFilter}) AS sessionsCompleted,
            (SELECT COUNT(*) FROM \`appointments\` a
              WHERE a.professionalId = p.id AND a.status = 'canceled' ${dateFilter}) AS sessionsCanceled,
            (SELECT COUNT(*) FROM \`appointments\` a
              WHERE a.professionalId = p.id AND a.status = 'no-show' ${dateFilter}) AS sessionsNoShow,
            (SELECT COUNT(*) FROM \`appointments\` a
              WHERE a.professionalId = p.id AND a.status = 'pending_review' ${dateFilter}) AS sessionsPendingReview,
            (SELECT COUNT(*) FROM \`appointments\` a
              WHERE a.professionalId = p.id AND a.status = 'scheduled' ${dateFilter}) AS sessionsScheduled,
            COALESCE((SELECT SUM(pe.grossAmount) FROM \`professionalEarnings\` pe
              JOIN \`appointments\` a ON a.id = pe.appointmentId
              WHERE pe.professionalId = p.id AND pe.status = 'credited' ${dateFilter}), 0) AS grossTotal,
            COALESCE((SELECT SUM(pe.commissionAmount) FROM \`professionalEarnings\` pe
              JOIN \`appointments\` a ON a.id = pe.appointmentId
              WHERE pe.professionalId = p.id AND pe.status = 'credited' ${dateFilter}), 0) AS commissionTotal,
            COALESCE((SELECT SUM(pe.netAmount) FROM \`professionalEarnings\` pe
              JOIN \`appointments\` a ON a.id = pe.appointmentId
              WHERE pe.professionalId = p.id AND pe.status = 'credited' ${dateFilter}), 0) AS netTotal,
            COALESCE((SELECT COUNT(*) FROM \`professionalEarnings\` pe
              JOIN \`appointments\` a ON a.id = pe.appointmentId
              WHERE pe.professionalId = p.id AND pe.status = 'reversed' ${dateFilter}), 0) AS earningsReversed
          FROM \`professionals\` p
          LEFT JOIN \`users\` u ON u.id = p.userId
          LEFT JOIN \`specialties\` s ON s.id = p.specialtyId
          LEFT JOIN \`professionalWallet\` pw ON pw.professionalId = p.id
          WHERE p.status = 'approved'
          ORDER BY netTotal DESC, u.name ASC
        `;

        // El filtro aparece una vez por subconsulta; se cuentan las ocurrencias
        // reales en lugar de fijar el número a mano.
        const occurrences = dateFilter
          ? sql.split(dateFilter).length - 1
          : 0;
        const params: any[] = [];
        for (let i = 0; i < occurrences; i++) params.push(...dateParams);

        const rows = await new Promise<any[]>((resolve, reject) => {
          client.execute(sql, params, (err: any, results: any) => {
            if (err) reject(err);
            else resolve(Array.isArray(results) ? results : []);
          });
        });
        return rows;
      }),

    /**
     * Historial de citas agrupado por mes: cuántas hubo de cada estado y
     * cuánto dinero movieron. Alimenta el resumen de la pestaña Citas.
     */
    getAppointmentsByMonth: adminOnly
      .input(z.object({ months: z.number().min(1).max(36).default(12) }).optional())
      .query(async ({ ctx, input }) => {
        requireAdmin(ctx);
        const dbInstance = await db.getDb();
        if (!dbInstance) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const client = (dbInstance as any).$client;
        const months = input?.months ?? 12;

        const rows = await new Promise<any[]>((resolve, reject) => {
          client.execute(
            `SELECT
               DATE_FORMAT(a.appointmentDate, '%Y-%m') AS period,
               COUNT(*)                                                       AS total,
               SUM(a.status = 'completed')                                    AS completadas,
               SUM(a.status = 'canceled')                                     AS canceladas,
               SUM(a.status = 'no-show')                                      AS noShow,
               SUM(a.status = 'pending_review')                               AS enRevision,
               SUM(a.status IN ('scheduled','in_progress'))                   AS agendadas,
               COUNT(DISTINCT a.userId)                                       AS usuariosUnicos,
               COUNT(DISTINCT a.professionalId)                               AS profesionalesActivos,
               COALESCE(SUM(pe.grossAmount), 0)                               AS bruto,
               COALESCE(SUM(pe.commissionAmount), 0)                          AS comision,
               COALESCE(SUM(pe.netAmount), 0)                                 AS pagado
             FROM \`appointments\` a
             LEFT JOIN \`professionalEarnings\` pe
               ON pe.appointmentId = a.id AND pe.status = 'credited'
             WHERE a.appointmentDate >= DATE_SUB(NOW(), INTERVAL ? MONTH)
             GROUP BY period
             ORDER BY period DESC`,
            [months],
            (err: any, results: any) => {
              if (err) reject(err);
              else resolve(Array.isArray(results) ? results : []);
            }
          );
        });
        return rows;
      }),

    /**
     * Serie mensual de ingresos para las gráficas del panel.
     * Devuelve, por mes, el bruto facturado, la comisión de Inteira, lo pagado
     * a profesionales y el número de sesiones.
     */
    getRevenueSeries: adminOnly
      .input(z.object({ months: z.number().min(1).max(36).default(12) }).optional())
      .query(async ({ ctx, input }) => {
        requireAdmin(ctx);
        const dbInstance = await db.getDb();
        if (!dbInstance) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const client = (dbInstance as any).$client;
        const months = input?.months ?? 12;

        const rows = await new Promise<any[]>((resolve, reject) => {
          client.execute(
            `SELECT
               DATE_FORMAT(a.appointmentDate, '%Y-%m') AS period,
               COUNT(*)                     AS sessions,
               SUM(pe.grossAmount)          AS gross,
               SUM(pe.commissionAmount)     AS commission,
               SUM(pe.netAmount)            AS net
             FROM \`professionalEarnings\` pe
             JOIN \`appointments\` a ON a.id = pe.appointmentId
             WHERE pe.status = 'credited'
               AND a.appointmentDate >= DATE_SUB(NOW(), INTERVAL ? MONTH)
             GROUP BY period
             ORDER BY period ASC`,
            [months],
            (err: any, results: any) => {
              if (err) reject(err);
              else resolve(Array.isArray(results) ? results : []);
            }
          );
        });
        return rows;
      }),

    /**
     * Detalle cita por cita de un profesional, con el desglose de cada una.
     */
    getProfessionalBreakdown: adminOnly
      .input(z.object({
        professionalId: z.number(),
        from: z.string().optional(),
        to: z.string().optional(),
        limit: z.number().min(1).max(500).default(200),
      }))
      .query(async ({ ctx, input }) => {
        requireAdmin(ctx);
        const dbInstance = await db.getDb();
        if (!dbInstance) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const client = (dbInstance as any).$client;

        const from = input.from || null;
        const to = input.to || null;
        const parts: string[] = [];
        const dateParams: any[] = [];
        if (from) { parts.push("AND a.appointmentDate >= ?"); dateParams.push(from); }
        if (to)   { parts.push("AND a.appointmentDate <= ?"); dateParams.push(to); }
        const dateFilter = parts.join(" ");

        const rows = await new Promise<any[]>((resolve, reject) => {
          client.execute(
            `SELECT
               a.id AS appointmentId,
               a.appointmentDate,
               a.durationMinutes,
               a.status,
               a.pricingType,
               a.cancellationReason,
               a.canceledBy,
               u.name AS clientName,
               u.email AS clientEmail,
               pe.grossAmount,
               pe.commissionRate,
               pe.commissionAmount,
               pe.netAmount,
               pe.status AS earningStatus
             FROM \`appointments\` a
             LEFT JOIN \`users\` u ON u.id = a.userId
             LEFT JOIN \`professionalEarnings\` pe ON pe.appointmentId = a.id
             WHERE a.professionalId = ? ${dateFilter}
             ORDER BY a.appointmentDate DESC
             LIMIT ${Math.trunc(Number(input.limit) || 100)}`,
            [input.professionalId, ...dateParams],
            (err: any, results: any) => {
              if (err) reject(err);
              else resolve(Array.isArray(results) ? results : []);
            }
          );
        });
        return rows;
      }),

    /**
     * Cambia la foto de perfil de cualquier usuario. La URL viene de
     * /api/upload/professional-photo. Si el usuario es profesional, se
     * sincroniza también professionals.profilePhoto, que es la que ven los
     * clientes en el directorio.
     */
    setUserProfileImage: adminOnly
      .input(z.object({ userId: z.number(), url: z.string().max(1000).nullable() }))
      .mutation(async ({ ctx, input }) => {
        requireAdmin(ctx);
        const dbInstance = await db.getDb();
        if (!dbInstance) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const client = (dbInstance as any).$client;

        const run = (sql: string, params: any[]) =>
          new Promise<void>((resolve, reject) => {
            client.execute(sql, params, (err: any) => { if (err) reject(err); else resolve(); });
          });

        await run("UPDATE `users` SET `profileImage` = ?, `updatedAt` = NOW() WHERE `id` = ?",
          [input.url, input.userId]);
        await run("UPDATE `professionals` SET `profilePhoto` = ?, `updatedAt` = NOW() WHERE `userId` = ?",
          [input.url, input.userId]);

        return { success: true };
      }),

    /**
     * Designa (o revoca) una colaboradora: un admin con acceso al panel completo
     * salvo planes/precios y gestión de roles. Solo un admin full puede hacerlo.
     */
    setAdminScope: adminOnly
      .input(z.object({ userId: z.number(), scope: z.enum(["full", "no_finance"]) }))
      .mutation(async ({ ctx, input }) => {
        requireFullAdmin(ctx);
        if (input.userId === ctx.user.id) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "No puedes cambiar tu propio alcance" });
        }
        const dbInstance = await db.getDb();
        if (!dbInstance) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const client = (dbInstance as any).$client;

        // Solo tiene sentido sobre cuentas admin
        const rows = await new Promise<any[]>((resolve, reject) => {
          client.execute("SELECT role FROM users WHERE id = ?", [input.userId],
            (err: any, r: any) => { if (err) reject(err); else resolve(Array.isArray(r) ? r : []); });
        });
        if (rows[0]?.role !== "admin") {
          throw new TRPCError({ code: "BAD_REQUEST", message: "El usuario debe tener rol admin primero" });
        }

        await new Promise<void>((resolve, reject) => {
          client.execute(
            "UPDATE users SET adminScope = ? WHERE id = ?",
            [input.scope, input.userId],
            (err: any) => { if (err) reject(err); else resolve(); }
          );
        });
        return { success: true };
      }),

    searchAppointments: adminOnly
      .input(z.object({
        search: z.string().optional(),
        status: z.string().optional(),
        dateFrom: z.string().optional(),
        dateTo: z.string().optional(),
        limit: z.number().int().min(1).max(200).default(80),
      }))
      .query(async ({ ctx, input }) => {
        if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });
        const dbInst = await db.getDb();
        if (!dbInst) return [];
        const client = (dbInst as any).$client;
        // El filtro se arma solo con lo que viene. Con "? IS NULL OR …" y
        // "LIMIT ?" la consulta preparada fallaba ("Incorrect arguments to
        // mysqld_stmt_execute") y la lista de citas salía siempre vacía.
        const where: string[] = [];
        const params: any[] = [];
        if (input.search?.trim()) {
          const like = `%${input.search.trim()}%`;
          where.push("(u.name LIKE ? OR u.email LIKE ? OR pu.name LIKE ? OR pu.email LIKE ?)");
          params.push(like, like, like, like);
        }
        if (input.status) { where.push("a.status = ?"); params.push(input.status); }
        if (input.dateFrom) { where.push("a.appointmentDate >= ?"); params.push(input.dateFrom); }
        if (input.dateTo) { where.push("a.appointmentDate <= ?"); params.push(`${input.dateTo} 23:59:59`.slice(0, 19)); }
        return new Promise<any[]>((resolve) => {
          client.execute(
            `SELECT
               a.id, a.userId, a.professionalId, a.appointmentDate, a.durationMinutes,
               a.status, a.attendanceOutcome, a.videoCallLink, a.videoCallType, a.cancellationReason, a.createdAt,
               COALESCE(NULLIF(TRIM(u.name),''), SUBSTRING_INDEX(u.email,'@',1), CONCAT('User#',a.userId)) AS userName,
               u.email AS userEmail,
               COALESCE(NULLIF(TRIM(pu.name),''), SUBSTRING_INDEX(pu.email,'@',1), CONCAT('Pro#',a.professionalId)) AS professionalName,
               s.name AS specialtyName
             FROM appointments a
             LEFT JOIN users u     ON a.userId = u.id
             LEFT JOIN professionals prof ON a.professionalId = prof.id
             LEFT JOIN users pu    ON prof.userId = pu.id
             LEFT JOIN specialties s ON a.specialtyId = s.id
             ${where.length ? "WHERE " + where.join(" AND ") : ""}
             ORDER BY a.appointmentDate DESC
             LIMIT ${Math.trunc(input.limit)}`,
            params,
            (err: any, rows: any) => {
              if (err) { console.error("[searchAppointments]", err?.message); resolve([]); }
              else resolve(Array.isArray(rows) ? rows : []);
            }
          );
        });
      }),

    /**
     * Reactivar una cita cancelada. Solo si aún no ha pasado y el horario
     * sigue libre, y volviendo a apartar los créditos del cliente: antes solo
     * cambiaba el estado, así que la cita quedaba "agendada" sin créditos, sin
     * sala (se borra al cancelar) y, si ya había pasado, el control de
     * asistencia la cerraba como inasistencia con sus cargos.
     */
    reactivateAppointment: adminOnly
      .input(z.object({ appointmentId: z.number() }))
      .mutation(async ({ ctx, input }) => {
        if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });
        const dbInstance = await db.getDb();
        if (!dbInstance) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const client = (dbInstance as any).$client;
        const run = (sql: string, params: any[] = []) =>
          new Promise<any>((resolve, reject) => {
            client.execute(sql, params, (err: any, r: any) => (err ? reject(err) : resolve(r)));
          });

        const cita: any = await db.getAppointmentById(input.appointmentId);
        if (!cita) throw new TRPCError({ code: "NOT_FOUND", message: "Cita no encontrada" });
        if (cita.status !== "canceled") {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Solo se puede reactivar una cita cancelada." });
        }
        const inicio = new Date(cita.appointmentDate);
        if (inicio.getTime() <= Date.now()) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Esta cita ya pasó; no se puede reactivar. Agenda una nueva." });
        }

        const { reserveCredits, getAppointmentBilling } = await import("./credits");
        const costo = (await getAppointmentBilling(cita.id)).credits;

        // 1. Recuperar el horario (el índice único impide dos citas activas a la misma hora).
        try {
          const r = await run(
            `UPDATE appointments
                SET status = 'scheduled', slotLiberado = 0, canceledAt = NULL, canceledBy = NULL,
                    cancellationReason = NULL, penaltyAmount = 0, penaltyType = 'none',
                    attendanceOutcome = NULL, attendanceDecidedAt = NULL, attendanceNote = NULL,
                    userJoinedAt = NULL, professionalJoinedAt = NULL, updatedAt = NOW()
              WHERE id = ? AND status = 'canceled'`,
            [cita.id]
          );
          if (Number(r?.affectedRows ?? 0) === 0) return { success: true };
        } catch (e: any) {
          if (/Duplicate/i.test(String(e?.message ?? ""))) {
            throw new TRPCError({ code: "CONFLICT", message: "Ese horario ya fue apartado por otra persona." });
          }
          throw e;
        }
        const deshacer = (motivo: string) =>
          run("UPDATE appointments SET status = 'canceled', slotLiberado = id, canceledBy = 'admin', canceledAt = NOW(), cancellationReason = ? WHERE id = ?", [motivo, cita.id]).catch(() => {});

        // 2. Volver a apartar los créditos del cliente.
        const reserva = await reserveCredits(cita.userId, costo, cita.id, "Cita reactivada");
        if (!reserva.success) {
          await deshacer("No se pudo reactivar: créditos insuficientes");
          throw new TRPCError({ code: "BAD_REQUEST", message: `El cliente no tiene los ${costo} créditos que cuesta esta cita.` });
        }

        // 3. Sala nueva (la anterior se cerró al cancelar).
        if (cita.modality !== "in_person") {
          try {
            const { generateVideoCallLink } = await import("./videocall");
            const profesional = await db.getProfessionalById(cita.professionalId);
            const [cliente, asesorUser] = await Promise.all([
              db.getUserById(cita.userId),
              profesional ? db.getUserById(profesional.userId) : Promise.resolve(null),
            ]);
            const fin = new Date(inicio.getTime() + (cita.durationMinutes ?? 60) * 60000);
            const sala = await generateVideoCallLink(cita.id, inicio, fin, {
              userId: cita.userId,
              userName: cliente?.name ?? "Paciente",
              professionalId: cita.professionalId,
              professionalName: asesorUser?.name ?? "Profesional",
            });
            await run(
              "UPDATE appointments SET videoCallLink = ?, videoCallId = ?, videoCallUrlUser = ?, videoCallUrlProfessional = ? WHERE id = ?",
              [sala.url, sala.roomName, sala.userUrl, sala.professionalUrl, cita.id]
            );
          } catch (e: any) {
            const { refundCredits } = await import("./credits");
            await refundCredits(cita.userId, cita.id, "no se pudo reactivar").catch(() => {});
            await deshacer("No se pudo reactivar: no se creó la videollamada");
            throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "No se pudo crear la videollamada. La cita sigue cancelada y no se cobró nada." });
          }
        }

        const { createNotification } = await import("./notifications");
        createNotification({
          userId: cita.userId, type: "appointment_confirmed", title: "📅 Cita reactivada",
          message: "El equipo de Inteira reactivó tu cita. Tus créditos quedaron apartados de nuevo.",
          link: "/citas", audience: "all",
        }).catch(() => {});
        return { success: true };
      }),

    // ── Copias públicas antiguas de documentos ────────────────────────────
    // Los documentos ya se sirven en privado; esto cuenta (y, si un admin lo
    // confirma, borra) los originales que quedaron con enlace público.
    getLegacyDocCopies: adminOnly.query(async ({ ctx }) => {
      requireFullAdmin(ctx);
      return { count: await countLegacyPublicCopies() };
    }),
    purgeLegacyDocCopies: adminOnly.mutation(async ({ ctx }) => {
      requireFullAdmin(ctx);
      return await purgeLegacyPublicCopies();
    }),

    // ── Seguridad: eventos recientes y avisos de configuración ─────────────
    getSecurityOverview: adminOnly.query(async ({ ctx }) => {
      requireFullAdmin(ctx);
      const datos = await listSecurityEvents(200);
      return { ...datos, avisosConfiguracion: checkEnvironment() };
    }),

    // ── Mudanza del almacenamiento público a otro bucket ──────────────────
    getStorageMigration: adminOnly.query(({ ctx }) => {
      requireFullAdmin(ctx);
      return getStorageMigrationStatus();
    }),
    startStorageCopy: adminOnly.mutation(({ ctx }) => {
      requireFullAdmin(ctx);
      try { startStorageCopy(); } catch (e: any) { throw new TRPCError({ code: "BAD_REQUEST", message: e?.message ?? "No se pudo iniciar la copia" }); }
      return getStorageMigrationStatus();
    }),
    switchStorage: adminOnly.mutation(({ ctx }) => {
      requireFullAdmin(ctx);
      try { startStorageSwitch(); } catch (e: any) { throw new TRPCError({ code: "BAD_REQUEST", message: e?.message ?? "No se pudo iniciar el cambio" }); }
      return getStorageMigrationStatus();
    }),

    // ── Cron Jobs ─────────────────────────────────────────────────────────
    runCronJobs: adminOnly.mutation(async ({ ctx }) => {
      if (ctx.user.role !== "admin") {
        throw new TRPCError({ code: "FORBIDDEN", message: "User is not an admin" });
      }
      const expiredBatches = await expireTimedOutBatches();
      return {
        success: true,
        expiredBatches,
        message: `Cron ejecutado correctamente. Lotes expirados: ${expiredBatches}.`,
        executedAt: new Date().toISOString(),
      };
    }),

    getPendingProfessionals: adminOnly.query(async ({ ctx }) => {
      if (ctx.user.role !== "admin") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "User is not an admin",
        });
      }

      return await db.getPendingProfessionals();
    }),

    approveProfessional: adminOnly
      .input(z.object({
        professionalId: z.number(),
        tier: z.enum(["basic", "pro"]).default("basic"),
      }))
      .mutation(async ({ ctx, input }) => {
        if (ctx.user.role !== "admin") {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "User is not an admin",
          });
        }

        // Fetch data needed for email before approving
        const professional = await db.getProfessionalById(input.professionalId);
        if (!professional) throw new TRPCError({ code: "NOT_FOUND", message: "Professional not found" });

        const user = await db.getUserById(professional.userId);
        const specialty = professional.specialtyId
          ? await db.getSpecialtyById(professional.specialtyId)
          : null;

        await db.approveProfessional(input.professionalId, ctx.user.id, input.tier);

        // Send approval email (fire and forget)
        if (user?.email) {
          sendProfessionalApproval({
            professionalEmail: user.email,
            professionalName: user.name ?? "Profesional",
            specialty: specialty?.name ?? "—",
            approved: true,
          }).catch(() => {});
        }

        // Notificación in-app al profesional aprobado
        createNotification({
          userId: professional.userId,
          type: "professional_approved",
          title: "¡Solicitud aprobada!",
          message: "Tu solicitud para ser profesional en Inteira fue aprobada. Ya puedes recibir citas.",
          link: "/dashboard",
          audience: "professional",
        }).catch(() => {});

        return { success: true };
      }),

    rejectProfessional: adminOnly
      .input(
        z.object({
          professionalId: z.number(),
          reason: z.string(),
        })
      )
      .mutation(async ({ ctx, input }) => {
        if (ctx.user.role !== "admin") {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "User is not an admin",
          });
        }

        const professional = await db.getProfessionalById(input.professionalId);
        if (!professional) throw new TRPCError({ code: "NOT_FOUND", message: "Professional not found" });
        const user = await db.getUserById(professional.userId);
        await db.rejectProfessional(input.professionalId, input.reason);
        // Enviar email de rechazo al profesional
        if (user?.email) {
          sendProfessionalApproval({
            professionalEmail: user.email,
            professionalName: user.name ?? "Profesional",
            specialty: "",
            approved: false,
            rejectionReason: input.reason,
          }).catch(() => {});
        }
        // Notificación in-app al profesional rechazado
        createNotification({
          userId: professional.userId,
          type: "professional_rejected",
          title: "Solicitud no aprobada",
          message: input.reason ?? "Tu solicitud no fue aprobada en esta ocasión.",
          link: "/panel-profesional",
          audience: "professional",
        }).catch(() => {});
         return { success: true };
      }),

    // Sincroniza el rol de todos los profesionales aprobados que aún tienen role='user'
    revokeProfessional: adminOnly
      .input(z.object({
        professionalId: z.number(),
        reason: z.string().min(1),
      }))
      .mutation(async ({ ctx, input }) => {
        if (ctx.user.role !== "admin") {
          throw new TRPCError({ code: "FORBIDDEN", message: "User is not an admin" });
        }
        const professional = await db.getProfessionalById(input.professionalId);
        if (!professional) throw new TRPCError({ code: "NOT_FOUND", message: "Professional not found" });
        const user = await db.getUserById(professional.userId);

        const dbInst = await db.getDb();
        if (!dbInst) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const client = (dbInst as any).$client;

        await new Promise<void>((resolve, reject) => {
          client.execute(
            "UPDATE `professionals` SET `status` = 'rejected', `rejectionReason` = ?, `updatedAt` = NOW() WHERE `id` = ?",
            [input.reason, input.professionalId],
            (err: any) => { if (err) reject(err); else resolve(); }
          );
        });

        await new Promise<void>((resolve, reject) => {
          client.execute(
            "UPDATE `users` SET `role` = 'user', `updatedAt` = NOW() WHERE `id` = ?",
            [professional.userId],
            (err: any) => { if (err) reject(err); else resolve(); }
          );
        });

        if (user?.email) {
          const { sendProfessionalRevocationEmail } = await import("./email");
          sendProfessionalRevocationEmail({
            professionalEmail: user.email,
            professionalName: user.name ?? "Profesional",
            reason: input.reason,
          }).catch((e: any) => console.error("[revoke] email error:", e?.message));
        }

        return { success: true };
      }),

    syncProfessionalRoles: adminOnly.mutation(async ({ ctx }) => {
      if (ctx.user.role !== "admin") {
        throw new TRPCError({ code: "FORBIDDEN", message: "Only admins can sync roles" });
      }
      const dbInst = await db.getDb();
      if (!dbInst) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
      // Update all users who have an approved professional profile but still have role='user'
      await dbInst.execute(
        `UPDATE \`users\` u
         INNER JOIN \`professionals\` p ON p.userId = u.id
         SET u.role = 'professional'
         WHERE p.status = 'approved' AND u.role = 'user'`
      );
      return { success: true };
    }),

    getProfessionalsBySpecialty: adminOnly.query(async ({ ctx }) => {
      if (ctx.user.role !== "admin") {
        throw new TRPCError({ code: "FORBIDDEN", message: "User is not an admin" });
      }
      const dbInst = await db.getDb();
      if (!dbInst) return [];
      const rows = await new Promise<{ name: string; count: number }[]>((resolve) => {
        (dbInst as any).$client.execute(
          `SELECT s.name, COUNT(p.id) as count
           FROM specialties s
           LEFT JOIN professionals p ON p.specialtyId = s.id AND p.status = 'approved'
           GROUP BY s.id, s.name`,
          [],
          (err: any, results: any) => {
            if (err) { console.error("[admin] getProfessionalsBySpecialty:", err?.message); resolve([]); }
            else resolve(Array.isArray(results) ? results : []);
          }
        );
      });
      return rows.map((r) => ({
        name: r.name,
        count: Number(r.count),
      }));
    }),

    getPendingWithdrawals: adminOnly.query(async ({ ctx }) => {
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });
      const dbInst = await db.getDb();
      if (!dbInst) return [];
      const client = (dbInst as any).$client;
      return new Promise<any[]>((resolve) => {
        client.execute(
          `SELECT wr.*, u.name as professionalName, u.email as professionalEmail
           FROM withdrawalRequests wr
           JOIN professionals p ON p.id = wr.professionalId
           JOIN users u ON u.id = p.userId
           ORDER BY wr.createdAt DESC
           LIMIT 100`,
          [],
          (err: any, results: any) => {
            if (err) { console.error("[admin] getPendingWithdrawals:", err?.message); resolve([]); }
            else resolve(Array.isArray(results) ? results : []);
          }
        );
      });
    }),

    approveWithdrawal: adminOnly
      .input(z.object({
        withdrawalId: z.number(),
        // Comprobante: imagen o PDF de hasta ~10 MB (en base64 ocupa un tercio más).
        attachmentBase64: z.string().max(14_000_000, "El comprobante pesa demasiado (máximo 10 MB)").optional(),
        attachmentName: z.string().max(255).optional(),
        attachmentMimeType: z.enum(["image/jpeg", "image/png", "image/webp", "application/pdf"], { message: "El comprobante debe ser JPG, PNG, WebP o PDF" }).optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });

        console.log("[Withdrawal:approve] START withdrawalId:", input.withdrawalId,
          "| attachmentName:", input.attachmentName ?? "(none)",
          "| attachmentMimeType:", input.attachmentMimeType ?? "(none)",
          "| attachmentBase64 length:", input.attachmentBase64?.length ?? 0);

        let professionalId: number;
        let amount: number;
        try {
          const { approveWithdrawalRequest } = await import("./professionalWallet");
          ({ professionalId, amount } = await approveWithdrawalRequest(input.withdrawalId));
          console.log("[Withdrawal:approve] DB updated — professionalId:", professionalId, "amount:", amount);
        } catch (err: any) {
          console.error("[Withdrawal:approve] approveWithdrawalRequest FAILED:", err?.message, err?.stack);
          throw err;
        }

        // Look up professional user for notification/email
        const dbInst = await db.getDb();
        const profRow = await new Promise<any>((resolve) => {
          (dbInst as any).$client.execute(
            "SELECT p.userId, u.name, u.email FROM professionals p JOIN users u ON u.id = p.userId WHERE p.id = ? LIMIT 1",
            [professionalId],
            (err: any, results: any) => {
              if (err) console.error("[Withdrawal:approve] profRow query error:", err?.message);
              resolve(Array.isArray(results) ? results[0] ?? null : null);
            }
          );
        });
        console.log("[Withdrawal:approve] profRow:", profRow ? `name=${profRow.name} email=${profRow.email}` : "null");

        // Get withdrawal details from the request itself
        const wrRow = await new Promise<any>((resolve) => {
          (dbInst as any).$client.execute(
            "SELECT paymentMethod, paymentDetails, amount FROM withdrawalRequests WHERE id = ? LIMIT 1",
            [input.withdrawalId],
            (err: any, results: any) => {
              if (err) console.error("[Withdrawal:approve] wrRow query error:", err?.message);
              resolve(Array.isArray(results) ? results[0] ?? null : null);
            }
          );
        });
        console.log("[Withdrawal:approve] wrRow paymentMethod:", wrRow?.paymentMethod ?? "(null)");

        if (profRow?.userId) {
          createNotification({
            userId: profRow.userId,
            type: "new_earning",
            title: "💸 Retiro procesado",
            message: `Tu retiro de $${amount.toLocaleString("es-MX")} MXN fue procesado exitosamente.`,
            link: "/panel-profesional#ganancias",
            audience: "professional",
          }).catch(() => {});
        }

        const { sendWithdrawalPaidEmail } = await import("./email");
        const profEmail = profRow?.email ?? "";
        const profName = profRow?.name ?? "Profesional";
        const paymentMethod = wrRow?.paymentMethod ?? "other";
        const attachment = (input.attachmentBase64 && input.attachmentName)
          ? { base64: input.attachmentBase64, name: input.attachmentName, mimeType: input.attachmentMimeType ?? "application/octet-stream" }
          : undefined;

        console.log("[Withdrawal:approve] Pre-email check — profEmail:", profEmail || "(empty)",
          "| attachment:", attachment ? `${attachment.name} (${attachment.mimeType}, ${attachment.base64.length} base64 chars)` : "(none)");

        if (profEmail) {
          // Email to professional (with attachment if provided)
          sendWithdrawalPaidEmail({
            professionalEmail: profEmail,
            professionalName: profName,
            amount,
            paymentMethod,
            attachment,
          })
            .then((ok) => console.log(`[Withdrawal:approve] Professional email ${ok ? "SENT to " + profEmail : "FAILED — Resend returned false"}`))
            .catch((err) => console.error("[Withdrawal:approve] Professional email THREW:", err));

          // Confirmation email to admin (with attachment as well)
          const adminEmail = process.env.ADMIN_EMAIL ?? "Adm@inteira.mx";
          sendWithdrawalPaidEmail({
            professionalEmail: adminEmail,
            professionalName: `Admin — pago procesado a ${profName}`,
            amount,
            paymentMethod,
            attachment,
          })
            .then((ok) => console.log(`[Withdrawal:approve] Admin email ${ok ? "SENT to " + adminEmail : "FAILED — Resend returned false"}`))
            .catch((err) => console.error("[Withdrawal:approve] Admin email THREW:", err));
        } else {
          console.warn("[Withdrawal:approve] profEmail is empty for professionalId:", professionalId, "— SKIPPING all emails");
        }

        console.log("[Withdrawal:approve] END — returning success");
        return { success: true };
      }),

    rejectWithdrawal: adminOnly
      .input(z.object({ withdrawalId: z.number(), adminNote: z.string().max(500).optional() }))
      .mutation(async ({ ctx, input }) => {
        if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });
        const { rejectWithdrawalRequest } = await import("./professionalWallet");
        const { professionalId, amount } = await rejectWithdrawalRequest(input.withdrawalId, input.adminNote);

        // Look up professional user for notification/email
        const dbInst = await db.getDb();
        const profRow = await new Promise<any>((resolve) => {
          (dbInst as any).$client.execute(
            "SELECT p.userId, u.name, u.email FROM professionals p JOIN users u ON u.id = p.userId WHERE p.id = ? LIMIT 1",
            [professionalId],
            (err: any, results: any) => resolve(Array.isArray(results) ? results[0] ?? null : null)
          );
        });

        if (profRow?.userId) {
          createNotification({
            userId: profRow.userId,
            type: "system",
            title: "Solicitud de retiro rechazada",
            message: `Tu solicitud de retiro de $${amount.toLocaleString("es-MX")} MXN no fue procesada.${input.adminNote ? ` Motivo: ${input.adminNote}` : ""}`,
            link: "/panel-profesional#ganancias",
            audience: "professional",
          }).catch(() => {});

          if (profRow.email) {
            const { sendWithdrawalRejectedEmail } = await import("./email");
            sendWithdrawalRejectedEmail({
              professionalEmail: profRow.email,
              professionalName: profRow.name ?? "Profesional",
              amount,
              adminNote: input.adminNote,
            }).catch(() => {});
          }
        }

        return { success: true };
      }),

    getActiveProfessionals: adminOnly.query(async ({ ctx }) => {
      if (ctx.user.role !== "admin") {
        throw new TRPCError({ code: "FORBIDDEN", message: "User is not an admin" });
      }
      const dbInst = await db.getDb();
      if (!dbInst) return [];
      const client = (dbInst as any).$client;
      return new Promise<any[]>((resolve, reject) => {
        client.execute(
          `SELECT p.id, p.userId, p.tier, p.specialtyId, p.hourlyRate, p.bio, p.profilePhoto, p.createdAt,
            u.name as userName, u.email as userEmail, u.profileImage as userProfileImage,
            s.name as specialtyName
           FROM professionals p
           LEFT JOIN users u ON p.userId = u.id
           LEFT JOIN specialties s ON p.specialtyId = s.id
           WHERE p.status = ?
           ORDER BY u.name ASC`,
          ['approved'],
          (err: any, results: any) => {
            if (err) reject(err);
            else resolve(Array.isArray(results) ? results : []);
          }
        );
      });
    }),

    updateProfessionalTier: adminOnly
      .input(z.object({ professionalId: z.number(), tier: z.enum(["basic", "pro"]) }))
      .mutation(async ({ ctx, input }) => {
        if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });
        const dbConn = await db.getDb();
        if (!dbConn) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const client = (dbConn as any).$client;
        await new Promise<void>((resolve, reject) => {
          client.execute(
            `UPDATE professionals SET tier = ? WHERE id = ?`,
            [input.tier, input.professionalId],
            (err: any) => { if (err) reject(err); else resolve(); }
          );
        });
        return { success: true };
      }),

    getProfessionalDocuments: adminOnly
      .input(z.object({ professionalId: z.number() }))
      .query(async ({ ctx, input }) => {
        if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });
        const dbConn = await db.getDb();
        if (!dbConn) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const client = (dbConn as any).$client;
        return new Promise<any>((resolve, reject) => {
          client.execute(
            `SELECT licenseDocument, certifications, licenseNumber, identityDocUrl, documentNationality FROM professionals WHERE id = ? LIMIT 1`,
            [input.professionalId],
            (err: any, results: any) => {
              if (err) reject(err);
              else resolve(Array.isArray(results) ? results[0] ?? null : null);
            }
          );
        });
      }),

    // ── Discount codes ────────────────────────────────────────────────────
    createDiscountCode: adminOnly
      .input(z.object({
        code: z.string().min(1).max(50),
        type: z.enum(["percentage", "fixed"]),
        value: z.number().positive(),
        maxUses: z.number().int().positive().optional().nullable(),
        expiresAt: z.string().optional().nullable(),
      }))
      .mutation(async ({ ctx, input }) => {
        if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });
        const dbConn = await db.getDb();
        if (!dbConn) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const client = (dbConn as any).$client;

        const expiresAtMysql = input.expiresAt
          ? new Date(input.expiresAt).toISOString().slice(0, 19).replace("T", " ")
          : null;

        await new Promise<void>((resolve, reject) => {
          client.execute(
            `INSERT INTO discountCodes (code, type, value, maxUses, expiresAt, isActive)
             VALUES (?, ?, ?, ?, ?, 1)`,
            [input.code.toUpperCase().trim(), input.type, input.value, input.maxUses ?? null, expiresAtMysql],
            (err: any) => { if (err) reject(err); else resolve(); }
          );
        });
        return { success: true };
      }),

    listDiscountCodes: adminOnly.query(async ({ ctx }) => {
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });
      const dbConn = await db.getDb();
      if (!dbConn) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
      const client = (dbConn as any).$client;

      return await new Promise<any[]>((resolve, reject) => {
        client.execute(
          `SELECT id, code, type, value, maxUses, usedCount, expiresAt, isActive, createdAt
           FROM discountCodes ORDER BY createdAt DESC`,
          [],
          (err: any, results: any) => {
            if (err) reject(err);
            else resolve(Array.isArray(results) ? results : []);
          }
        );
      });
    }),

    toggleDiscountCode: adminOnly
      .input(z.object({ id: z.number(), isActive: z.boolean() }))
      .mutation(async ({ ctx, input }) => {
        if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });
        const dbConn = await db.getDb();
        if (!dbConn) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const client = (dbConn as any).$client;

        await new Promise<void>((resolve, reject) => {
          client.execute(
            `UPDATE discountCodes SET isActive = ? WHERE id = ?`,
            [input.isActive ? 1 : 0, input.id],
            (err: any) => { if (err) reject(err); else resolve(); }
          );
        });
        return { success: true };
      }),

    deleteDiscountCode: adminOnly
      .input(z.object({ id: z.number() }))
      .mutation(async ({ ctx, input }) => {
        if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });
        const dbConn = await db.getDb();
        if (!dbConn) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const client = (dbConn as any).$client;

        await new Promise<void>((resolve, reject) => {
          client.execute(
            `DELETE FROM discountCodes WHERE id = ?`,
            [input.id],
            (err: any) => { if (err) reject(err); else resolve(); }
          );
        });
        return { success: true };
      }),

    // ── Prepaid cards ──────────────────────────────────────────────────────────
    createPrepaidCard: adminOnly
      .input(z.object({
        productType: z.enum(["individual_basic", "individual_premium", "plan_basic", "plan_pro"]),
      }))
      .mutation(async ({ ctx, input }) => {
        if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });
        const dbConn = await db.getDb();
        if (!dbConn) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const client = (dbConn as any).$client;

        const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
        const bytes = randomBytes(16);
        let rawCode = "";
        for (let i = 0; i < 16; i++) {
          rawCode += chars[bytes[i] % chars.length];
          if (i === 3 || i === 7 || i === 11) rawCode += "-";
        }
        const code = rawCode;

        const credits = CREDIT_COSTS[input.productType];
        const amount = credits; // 1 crédito = 1 MXN

        await new Promise<void>((resolve, reject) => {
          client.execute(
            `INSERT INTO prepaidCards (code, productType, credits, amount) VALUES (?, ?, ?, ?)`,
            [code, input.productType, credits, amount],
            (err: any) => { if (err) reject(err); else resolve(); }
          );
        });

        return { success: true, code };
      }),

    listPrepaidCards: adminOnly.query(async ({ ctx }) => {
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });
      const dbConn = await db.getDb();
      if (!dbConn) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
      const client = (dbConn as any).$client;

      return new Promise<any[]>((resolve, reject) => {
        client.execute(
          `SELECT pc.id, pc.code, pc.productType, pc.credits, pc.amount,
                  pc.isUsed, pc.usedAt, pc.createdAt, u.email AS usedByEmail
           FROM prepaidCards pc
           LEFT JOIN users u ON u.id = pc.usedByUserId
           ORDER BY pc.createdAt DESC`,
          [],
          (err: any, results: any) => {
            if (err) reject(err);
            else resolve(Array.isArray(results) ? results : []);
          }
        );
      });
    }),

    deletePrepaidCard: adminOnly
      .input(z.object({ id: z.number() }))
      .mutation(async ({ ctx, input }) => {
        if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });
        const dbConn = await db.getDb();
        if (!dbConn) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const client = (dbConn as any).$client;

        // Only allow deleting unused cards
        const card = await new Promise<any>((resolve) => {
          client.execute(
            `SELECT isUsed FROM prepaidCards WHERE id = ? LIMIT 1`,
            [input.id],
            (err: any, results: any) => resolve(Array.isArray(results) ? results[0] ?? null : null)
          );
        });

        if (!card) throw new TRPCError({ code: "NOT_FOUND" });
        if (card.isUsed) throw new TRPCError({ code: "BAD_REQUEST", message: "No se puede eliminar una tarjeta ya canjeada." });

        await new Promise<void>((resolve, reject) => {
          client.execute(
            `DELETE FROM prepaidCards WHERE id = ?`,
            [input.id],
            (err: any) => { if (err) reject(err); else resolve(); }
          );
        });
        return { success: true };
      }),

    listBanners: adminOnly.query(async ({ ctx }) => {
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });
      const dbInst = await db.getDb();
      if (!dbInst) return [];
      const client = (dbInst as any).$client;
      return new Promise<{ id: number; imageUrl: string; title: string | null; linkUrl: string | null; position: number; isActive: number }[]>((resolve) => {
        client.execute(
          "SELECT id, imageUrl, title, linkUrl, position, isActive FROM eventBanners ORDER BY position ASC",
          [],
          (err: any, rows: any) => {
            if (err) { console.error("[listBanners]", err?.message); resolve([]); }
            else resolve(Array.isArray(rows) ? rows : []);
          }
        );
      });
    }),

    createBanner: adminOnly
      .input(z.object({
        imageUrl: webUrl(),
        title: z.string().optional(),
        linkUrl: enlace().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });
        const dbInst = await db.getDb();
        if (!dbInst) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const client = (dbInst as any).$client;
        // Get max position
        const maxPos = await new Promise<number>((resolve) => {
          client.execute("SELECT COALESCE(MAX(position), -1) AS maxPos FROM eventBanners", [], (err: any, rows: any) => {
            const pos = Array.isArray(rows) ? rows[0]?.maxPos : rows?.maxPos;
            resolve(Number(pos ?? -1));
          });
        });
        await new Promise<void>((resolve, reject) => {
          client.execute(
            "INSERT INTO eventBanners (imageUrl, title, linkUrl, position, isActive) VALUES (?, ?, ?, ?, 1)",
            [input.imageUrl, input.title ?? null, input.linkUrl ?? null, maxPos + 1],
            (err: any) => { if (err) reject(err); else resolve(); }
          );
        });
        return { success: true };
      }),

    deleteBanner: adminOnly
      .input(z.object({ id: z.number() }))
      .mutation(async ({ ctx, input }) => {
        if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });
        const dbInst = await db.getDb();
        if (!dbInst) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const client = (dbInst as any).$client;
        await new Promise<void>((resolve, reject) => {
          client.execute("DELETE FROM eventBanners WHERE id = ?", [input.id], (err: any) => { if (err) reject(err); else resolve(); });
        });
        return { success: true };
      }),

    toggleBanner: adminOnly
      .input(z.object({ id: z.number(), isActive: z.boolean() }))
      .mutation(async ({ ctx, input }) => {
        if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });
        const dbInst = await db.getDb();
        if (!dbInst) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const client = (dbInst as any).$client;
        await new Promise<void>((resolve, reject) => {
          client.execute("UPDATE eventBanners SET isActive = ? WHERE id = ?", [input.isActive ? 1 : 0, input.id], (err: any) => { if (err) reject(err); else resolve(); });
        });
        return { success: true };
      }),

    reorderBanners: adminOnly
      .input(z.object({ ids: z.array(z.number()) }))
      .mutation(async ({ ctx, input }) => {
        if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });
        const dbInst = await db.getDb();
        if (!dbInst) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const client = (dbInst as any).$client;
        for (let i = 0; i < input.ids.length; i++) {
          await new Promise<void>((resolve) => {
            client.execute("UPDATE eventBanners SET position = ? WHERE id = ?", [i, input.ids[i]], (err: any) => { if (err) console.error("[reorderBanners]", err?.message); resolve(); });
          });
        }
        return { success: true };
      }),

    listHomeCarousel: adminOnly.query(async ({ ctx }) => {
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });
      const dbInst = await db.getDb();
      if (!dbInst) return [];
      const client = (dbInst as any).$client;
      return new Promise<{ id: number; title: string; imageUrl: string; link: string; position: number; isActive: number }[]>((resolve) => {
        client.execute(
          "SELECT id, title, imageUrl, `link`, position, isActive FROM homeCarouselItems ORDER BY position ASC",
          [],
          (err: any, rows: any) => {
            if (err) { console.error("[listHomeCarousel]", err?.message); resolve([]); }
            else resolve(Array.isArray(rows) ? rows : []);
          }
        );
      });
    }),

    createHomeCarouselItem: adminOnly
      .input(z.object({
        title: z.string().min(1).max(255),
        imageUrl: webUrl(),
        link: enlace().default("/especialidades"),
      }))
      .mutation(async ({ ctx, input }) => {
        if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });
        const dbInst = await db.getDb();
        if (!dbInst) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const client = (dbInst as any).$client;
        const maxPos = await new Promise<number>((resolve) => {
          client.execute("SELECT COALESCE(MAX(position), -1) AS maxPos FROM homeCarouselItems", [], (err: any, rows: any) => {
            resolve(Number(Array.isArray(rows) ? rows[0]?.maxPos ?? -1 : -1));
          });
        });
        await new Promise<void>((resolve, reject) => {
          client.execute(
            "INSERT INTO homeCarouselItems (title, imageUrl, `link`, position, isActive) VALUES (?, ?, ?, ?, 1)",
            [input.title, input.imageUrl, input.link, maxPos + 1],
            (err: any) => { if (err) reject(err); else resolve(); }
          );
        });
        return { success: true };
      }),

    deleteHomeCarouselItem: adminOnly
      .input(z.object({ id: z.number() }))
      .mutation(async ({ ctx, input }) => {
        if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });
        const dbInst = await db.getDb();
        if (!dbInst) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const client = (dbInst as any).$client;
        await new Promise<void>((resolve, reject) => {
          client.execute("DELETE FROM homeCarouselItems WHERE id = ?", [input.id], (err: any) => { if (err) reject(err); else resolve(); });
        });
        return { success: true };
      }),

    toggleHomeCarouselItem: adminOnly
      .input(z.object({ id: z.number(), isActive: z.boolean() }))
      .mutation(async ({ ctx, input }) => {
        if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });
        const dbInst = await db.getDb();
        if (!dbInst) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const client = (dbInst as any).$client;
        await new Promise<void>((resolve, reject) => {
          client.execute("UPDATE homeCarouselItems SET isActive = ? WHERE id = ?", [input.isActive ? 1 : 0, input.id], (err: any) => { if (err) reject(err); else resolve(); });
        });
        return { success: true };
      }),

    setSiteConfig: adminOnly
      .input(z.object({ key: z.string().max(100), value: z.string() }))
      .mutation(async ({ ctx, input }) => {
        if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });
        const dbInst = await db.getDb();
        if (!dbInst) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const client = (dbInst as any).$client;
        await new Promise<void>((resolve, reject) => {
          client.execute(
            "INSERT INTO siteConfig (`key`, `value`) VALUES (?, ?) ON DUPLICATE KEY UPDATE `value` = VALUES(`value`), `updatedAt` = NOW()",
            [input.key, input.value],
            (err: any) => { if (err) reject(err); else resolve(); }
          );
        });
        return { success: true };
      }),
  }),
  // Specialty routes
  specialty: router({
    getAll: publicProcedure.query(async () => {
      return await db.getAllSpecialtiesWithCount();
    }),

    getById: publicProcedure
      .input(z.object({ id: z.number() }))
      .query(async ({ input }) => {
        return await db.getSpecialtyById(input.id);
      }),

    create: adminOnly
      .input(specialtySchema)
      .mutation(async ({ ctx, input }) => {
        if (ctx.user.role !== "admin") {
          throw new TRPCError({ code: "FORBIDDEN", message: "Only admins can create specialties" });
        }
        console.log("[createSpecialty] input:", JSON.stringify(input));
        try {
          await db.createSpecialty(input);
        } catch (err: any) {
          console.error("[createSpecialty] error:", err);
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: err?.sqlMessage ?? err?.message ?? "Error al crear la especialidad",
          });
        }
        return { success: true };
      }),

    getBySlug: publicProcedure
      .input(z.object({ slug: z.string() }))
      .query(async ({ input }) => {
        return await db.getSpecialtyBySlug(input.slug);
      }),

    delete: adminOnly
      .input(z.object({ id: z.number() }))
      .mutation(async ({ ctx, input }) => {
        if (ctx.user.role !== "admin") {
          throw new TRPCError({ code: "FORBIDDEN" });
        }
        try {
          await db.deleteSpecialty(input.id);
        } catch (err: any) {
          throw new TRPCError({ code: "BAD_REQUEST", message: err.message });
        }
        return { success: true };
      }),

    updateIcon: adminOnly
      .input(z.object({ id: z.number(), icon: z.string().max(50) }))
      .mutation(async ({ ctx, input }) => {
        if (ctx.user.role !== "admin") {
          throw new TRPCError({ code: "FORBIDDEN" });
        }
        await db.updateSpecialtyIcon(input.id, input.icon);
        return { success: true };
      }),

    updateDescription: adminOnly
      .input(z.object({ id: z.number(), description: z.string().max(500) }))
      .mutation(async ({ ctx, input }) => {
        if (ctx.user.role !== "admin") {
          throw new TRPCError({ code: "FORBIDDEN" });
        }
        await db.updateSpecialtyDescription(input.id, input.description);
        return { success: true };
      }),

    updateImage: adminOnly
      .input(z.object({ id: z.number(), imageUrl: webUrl().max(500) }))
      .mutation(async ({ ctx, input }) => {
        if (ctx.user.role !== "admin") {
          throw new TRPCError({ code: "FORBIDDEN" });
        }
        await db.updateSpecialtyImageUrl(input.id, input.imageUrl);
        return { success: true };
      }),
  }),

  // Appointment routes
  appointment: appointmentRouter,
  location: locationRouter,

  // Subscription Plan routes
  subscriptionPlan: router({
    getAll: publicProcedure.query(async () => {
      return await db.getAllSubscriptionPlans();
    }),

    getById: publicProcedure
      .input(z.object({ id: z.number() }))
      .query(async ({ input }) => {
        return await db.getSubscriptionPlanById(input.id);
      }),

    create: adminOnly
      .input(subscriptionPlanSchema)
      .mutation(async ({ ctx, input }) => {
        requireFullAdmin(ctx);

        await db.createSubscriptionPlan({
          ...input,
          price: input.price,
        });

        return { success: true };
      }),

    update: adminOnly
      .input(z.object({
        id: z.number(),
        name: z.string().min(1).max(100).optional(),
        price: z.string().optional(),
        maxAppointmentsPerMonth: z.number().int().nullable().optional(),
        maxMinutesPerAppointment: z.number().int().nullable().optional(),
        description: z.string().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        requireFullAdmin(ctx);
        const dbInst = await db.getDb();
        if (!dbInst) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const client = (dbInst as any).$client;
        const { id, ...fields } = input;
        const setClauses: string[] = [];
        const values: any[] = [];
        if (fields.name !== undefined)                    { setClauses.push("name = ?");                    values.push(fields.name); }
        if (fields.price !== undefined)                   { setClauses.push("price = ?");                   values.push(fields.price); }
        if (fields.maxAppointmentsPerMonth !== undefined) { setClauses.push("maxAppointmentsPerMonth = ?"); values.push(fields.maxAppointmentsPerMonth); }
        if (fields.maxMinutesPerAppointment !== undefined){ setClauses.push("maxMinutesPerAppointment = ?"); values.push(fields.maxMinutesPerAppointment); }
        if (fields.description !== undefined)             { setClauses.push("description = ?");             values.push(fields.description); }
        if (setClauses.length === 0) return { success: true };
        values.push(id);
        await new Promise<void>((resolve, reject) => {
          client.execute(`UPDATE subscriptionPlans SET ${setClauses.join(", ")} WHERE id = ?`, values, (err: any) => { if (err) reject(err); else resolve(); });
        });
        return { success: true };
      }),

    delete: adminOnly
      .input(z.object({ id: z.number() }))
      .mutation(async ({ ctx, input }) => {
        requireFullAdmin(ctx);
        const dbInst = await db.getDb();
        if (!dbInst) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const client = (dbInst as any).$client;
        await new Promise<void>((resolve, reject) => {
          client.execute("UPDATE subscriptionPlans SET isActive = 0 WHERE id = ?", [input.id], (err: any) => { if (err) reject(err); else resolve(); });
        });
        return { success: true };
      }),

    // ── Recover a Stripe payment that was not credited (e.g. webhook missed) ──
    recoverStripePayment: adminOnly
      .input(
        z.object({
          stripeSessionId: z.string(),
          userId: z.number(),
          productType: z.enum(["individual_basic", "individual_premium", "plan_basic", "plan_pro"]),
          amountMxn: z.number(),
        })
      )
      .mutation(async ({ ctx, input }) => {
        requireFullAdmin(ctx);
        // Antes se acreditaba cualquier ID que escribiera el admin. Ahora se
        // pregunta a Stripe: la sesión debe existir, estar cobrada y ser de
        // ese usuario y ese producto. El importe es el que cobró Stripe.
        const { getStripe } = await import("./stripe");
        let sesion: any;
        try {
          sesion = await getStripe().checkout.sessions.retrieve(input.stripeSessionId.trim());
        } catch {
          throw new TRPCError({ code: "NOT_FOUND", message: "Stripe no encuentra esa sesión de pago. Revisa el ID (empieza por cs_)." });
        }
        if (sesion.payment_status !== "paid") {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Ese pago no está cobrado en Stripe; no se acreditan créditos." });
        }
        if (String(sesion.metadata?.userId ?? "") !== String(input.userId) || String(sesion.metadata?.productType ?? "") !== input.productType) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Ese pago es de otro usuario o de otro producto." });
        }
        input = { ...input, amountMxn: Number(sesion.amount_total ?? 0) / 100 };
        // Idempotency check — don't double-credit
        const existing = await db.getPaymentByStripeId(input.stripeSessionId);
        if (existing) {
          return { success: false, message: "Este pago ya fue procesado anteriormente" };
        }
        // Record the payment
        await db.recordStripePayment({
          userId: input.userId,
          stripePaymentId: input.stripeSessionId,
          amount: String(input.amountMxn),
          currency: "MXN",
          productType: input.productType,
        });
        // Credit the user
        const batchId = await addCreditBatch(input.userId, input.productType as CreditSource);
        const credits = CREDIT_COSTS[input.productType as CreditSource];
        return {
          success: true,
          batchId,
          creditsAdded: credits,
          message: `${credits} créditos acreditados al usuario ${input.userId}`,
        };
      }),
  }),

  // Public routes (no auth required)
  public: router({
    /**
     * Reseñas reales para la portada: de sesiones que sí ocurrieron, con buena
     * calificación y comentario. Solo el nombre de pila y la inicial.
     */
    getFeaturedReviews: publicProcedure.query(async () => {
      const dbInst = await db.getDb();
      if (!dbInst) return [];
      const rows = await new Promise<any[]>((resolve) => {
        (dbInst as any).$client.execute(
          `SELECT r.rating, r.comment, u.name AS userName, s.name AS specialtyName
             FROM reviews r
             JOIN appointments a ON a.id = r.appointmentId AND a.status = 'completed'
             JOIN users u ON u.id = r.userId
             JOIN professionals p ON p.id = r.professionalId AND p.status = 'approved'
             LEFT JOIN specialties s ON s.id = p.specialtyId
            WHERE r.rating >= 4 AND r.comment IS NOT NULL AND CHAR_LENGTH(TRIM(r.comment)) >= 20
            ORDER BY r.createdAt DESC
            LIMIT 6`,
          [],
          (err: any, r: any) => {
            if (err) { console.error("[getFeaturedReviews]", err?.message); resolve([]); }
            else resolve(Array.isArray(r) ? r : []);
          }
        );
      });
      return rows.map((r) => {
        const partes = String(r.userName ?? "").trim().split(/\s+/).filter(Boolean);
        const nombre = partes[0] ? `${partes[0]}${partes[1] ? ` ${partes[1][0].toUpperCase()}.` : ""}` : "Cliente de Inteira";
        return {
          name: nombre,
          rating: Number(r.rating),
          comment: String(r.comment).trim().slice(0, 280),
          specialty: (r.specialtyName as string | null) ?? "",
        };
      });
    }),

    getSiteConfig: publicProcedure
      .input(z.object({ keys: z.array(z.string().max(64)).max(20) }))
      .query(async ({ input }) => {
        // Solo claves de contenido público (banners y videos). La tabla es
        // genérica: sin este filtro cualquiera podía leer cualquier clave.
        input = { keys: input.keys.filter((k) => /^(home|dashboard|professionals)_[a-z0-9_]+_(url|link)$/.test(k)) };
        if (input.keys.length === 0) return {} as Record<string, string | null>;
        const dbInst = await db.getDb();
        if (!dbInst) return {} as Record<string, string | null>;
        const client = (dbInst as any).$client;
        const placeholders = input.keys.map(() => "?").join(", ");
        const rows = await new Promise<{ key: string; value: string | null }[]>((resolve) => {
          client.execute(
            `SELECT \`key\`, \`value\` FROM siteConfig WHERE \`key\` IN (${placeholders})`,
            input.keys,
            (err: any, rows: any) => {
              if (err) { console.error("[getSiteConfig]", err?.message); resolve([]); }
              else resolve(Array.isArray(rows) ? rows : []);
            }
          );
        });
        const result: Record<string, string | null> = {};
        for (const k of input.keys) result[k] = null;
        for (const row of rows) result[row.key] = row.value;
        console.log("[getSiteConfig] keys:", input.keys, "→ result:", result);
        return result;
      }),

    getBanners: publicProcedure.query(async () => {
      const dbInst = await db.getDb();
      if (!dbInst) return [];
      const client = (dbInst as any).$client;
      return new Promise<{ id: number; imageUrl: string; title: string | null; linkUrl: string | null; position: number }[]>((resolve) => {
        client.execute(
          "SELECT id, imageUrl, title, linkUrl, position FROM eventBanners WHERE isActive = 1 ORDER BY position ASC",
          [],
          (err: any, rows: any) => {
            if (err) { console.error("[getBanners]", err?.message); resolve([]); }
            else resolve(Array.isArray(rows) ? rows : []);
          }
        );
      });
    }),

    getHomeCarousel: publicProcedure.query(async () => {
      const dbInst = await db.getDb();
      if (!dbInst) return [];
      const client = (dbInst as any).$client;
      try {
        await new Promise<void>((resolve) => {
          client.execute(
            `CREATE TABLE IF NOT EXISTS homeCarouselItems (
              id INT AUTO_INCREMENT PRIMARY KEY,
              title VARCHAR(255) NOT NULL,
              imageUrl TEXT NOT NULL,
              \`link\` VARCHAR(512) NOT NULL DEFAULT '/especialidades',
              position INT NOT NULL DEFAULT 0,
              isActive BOOLEAN NOT NULL DEFAULT true,
              createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
              updatedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
            )`,
            [],
            () => resolve()
          );
        });
        const count = await new Promise<number>((resolve) => {
          client.execute("SELECT COUNT(*) as cnt FROM homeCarouselItems", [], (err: any, results: any) => {
            if (err) resolve(0);
            else resolve(Number(Array.isArray(results) ? results[0]?.cnt ?? 0 : 0));
          });
        });
        if (count === 0) {
          const seeds = [
            { title: "Emprendimiento", imageUrl: "/media/imagenes%20carrusel/asesorias_Emprendimiento.webp" },
            { title: "Finanzas", imageUrl: "/media/imagenes%20carrusel/asesorias_Finanzas.webp" },
            { title: "Idiomas", imageUrl: "/media/imagenes%20carrusel/asesorias_Idiomas.webp" },
            { title: "Imagen Personal", imageUrl: "/media/imagenes%20carrusel/asesorias_Imagen-Personal.webp" },
            { title: "Psicología", imageUrl: "/media/imagenes%20carrusel/asesorias_Psicologia.webp" },
            { title: "Vocación", imageUrl: "/media/imagenes%20carrusel/asesorias_Vocacion.webp" },
          ];
          for (let i = 0; i < seeds.length; i++) {
            await new Promise<void>((resolve) => {
              client.execute(
                "INSERT INTO homeCarouselItems (title, imageUrl, `link`, position, isActive) VALUES (?, ?, '/especialidades', ?, 1)",
                [seeds[i].title, seeds[i].imageUrl, i],
                () => resolve()
              );
            });
          }
        }
        return new Promise<{ id: number; title: string; imageUrl: string; link: string; position: number; isActive: number }[]>((resolve) => {
          client.execute(
            "SELECT id, title, imageUrl, `link`, position, isActive FROM homeCarouselItems WHERE isActive = 1 ORDER BY position ASC",
            [],
            (err: any, rows: any) => {
              if (err) { console.error("[getHomeCarousel]", err?.message); resolve([]); }
              else resolve(Array.isArray(rows) ? rows : []);
            }
          );
        });
      } catch (err: any) {
        console.error("[getHomeCarousel] error:", err?.message);
        return [];
      }
    }),
  }),

  notifications: router({
    getAll: protectedProcedure
      .input(z.object({ audience: z.enum(["user", "professional", "all"]).default("user") }).optional())
      .query(async ({ ctx, input }) => {
        return await getUnreadNotifications(ctx.user.id, input?.audience ?? "user");
      }),

    getUnreadCount: protectedProcedure
      .input(z.object({ audience: z.enum(["user", "professional", "all"]).default("user") }).optional())
      .query(async ({ ctx, input }) => {
        const count = await getUnreadCount(ctx.user.id, input?.audience ?? "user");
        return { count };
      }),

    markAllRead: protectedProcedure.mutation(async ({ ctx }) => {
      await markAllRead(ctx.user.id);
      return { success: true };
    }),

    markRead: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ ctx, input }) => {
        await markOneRead(input.id, ctx.user.id);
        return { success: true };
      }),
  }),
});

export type AppRouter = typeof appRouter;
