import { modalidadesEfectivas, etiquetaModalidad } from "./modalidad";
import { eq, and, sql, desc } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import {
  InsertUser,
  users,
  professionals,
  specialties,
  subscriptionPlans,
  userSubscriptions,
  appointments,
  reviews,
  documents,
  emailLogs,
  payments,
  professionalAvailability,
  type Professional,
  type Specialty,
  type SubscriptionPlan,
  type UserSubscription,
  type Appointment,
  type Review,
  type Document,
  type EmailLog,
  type Payment,
  type ProfessionalAvailability,
} from "../drizzle/schema";
import { ENV } from "./_core/env";

let _db: ReturnType<typeof drizzle> | null = null;

// Lazily create the drizzle instance so local tooling can run without a DB.
export async function getDb() {
  if (!_db && process.env.DATABASE_URL) {
    try {
      _db = drizzle(process.env.DATABASE_URL);
    } catch (error) {
      console.warn("[Database] Failed to connect:", error);
      _db = null;
    }
  }
  return _db;
}

// Cache of existing columns in users table (populated on first upsert)
let _usersColumns: Set<string> | null = null;

async function getUsersColumns(db: ReturnType<typeof drizzle>): Promise<Set<string>> {
  if (_usersColumns) return _usersColumns;
  try {
    const [rows] = await db.execute("DESCRIBE `users`") as any;
    const cols = Array.isArray(rows) ? rows : [rows];
    _usersColumns = new Set(cols.map((r: any) => r.Field ?? r.field ?? Object.values(r)[0]));
  } catch {
    // Fallback: assume only the most basic columns exist
    _usersColumns = new Set(["id", "openId", "email", "name"]);
  }
  return _usersColumns;
}

export async function upsertUser(user: InsertUser): Promise<void> {
  if (!user.openId || !user.email) {
    throw new Error("User openId and email are required for upsert");
  }

  const db = await getDb();
  if (!db) {
    throw new Error("[Database] Cannot upsert user: database not available");
  }

  try {
    // Detect which columns actually exist in the DB to build a safe INSERT
    const cols = await getUsersColumns(db);
    const now = new Date().toISOString().slice(0, 19).replace("T", " ");
    const name = user.name ?? null;
    const lastSignedIn = user.lastSignedIn
      ? new Date(user.lastSignedIn).toISOString().slice(0, 19).replace("T", " ")
      : now;
    // El rol de admin nunca se asigna al iniciar sesión: solo desde el panel
    // o con ADMIN_EMAILS al arrancar (antes OWNER_OPEN_ID lo daba solo).
    const role = user.role ?? "user";

    // Build INSERT with only columns that exist — use ? placeholders throughout
    const insertCols: string[] = ["openId", "email"];
    const insertParams: any[] = [user.openId, user.email];
    const updateParts: string[] = [];
    const updateParams: any[] = [];

    if (cols.has("name")) {
      insertCols.push("name"); insertParams.push(name);
      // Do NOT overwrite name on update — the user may have changed it via profile settings.
      // Only set name on INSERT (new user). On duplicate key, keep the existing name in DB.
    }
    if (cols.has("lastSignedIn")) {
      insertCols.push("lastSignedIn"); insertParams.push(lastSignedIn);
      updateParts.push("`lastSignedIn` = ?"); updateParams.push(lastSignedIn);
    }
    if (cols.has("createdAt")) {
      insertCols.push("createdAt"); insertParams.push(now);
    }
    if (cols.has("updatedAt")) {
      insertCols.push("updatedAt"); insertParams.push(now);
      updateParts.push("`updatedAt` = ?"); updateParams.push(now);
    }
    if (cols.has("loginMethod") && user.loginMethod) {
      insertCols.push("loginMethod"); insertParams.push(user.loginMethod ?? null);
      updateParts.push("`loginMethod` = ?"); updateParams.push(user.loginMethod ?? null);
    }
    // Support both profileImage and avatarUrl column names (schema drift)
    const profileImageVal = (user as any).profileImage ?? null;
    if (profileImageVal !== null) {
      if (cols.has("profileImage")) {
        insertCols.push("profileImage"); insertParams.push(profileImageVal);
        updateParts.push("`profileImage` = ?"); updateParams.push(profileImageVal);
      }
      if (cols.has("avatarUrl")) {
        insertCols.push("avatarUrl"); insertParams.push(profileImageVal);
        updateParts.push("`avatarUrl` = ?"); updateParams.push(profileImageVal);
      }
    }

    if (updateParts.length === 0) {
      updateParts.push("`email` = ?"); updateParams.push(user.email);
    }

    const insertSQL = [
      `INSERT INTO \`users\` (${insertCols.map(c => `\`${c}\``).join(", ")})`,
      `VALUES (${insertCols.map(() => "?").join(", ")})`,
      `ON DUPLICATE KEY UPDATE ${updateParts.join(", ")}`,
    ].join(" ");

    const client = (db as any).$client;
    await new Promise<void>((resolve, reject) => {
      client.execute(insertSQL, [...insertParams, ...updateParams], (err: any, results: any) => {
        if (err) {
          console.error("[upsertUser] INSERT error:", err?.message, "code:", err?.code, "sql:", insertSQL.substring(0, 100));
          reject(err);
        } else {
          console.log("[upsertUser] INSERT success, affectedRows:", results?.affectedRows);
          resolve();
        }
      });
    });

    // Try to update role separately (column may or may not exist)
    if (cols.has("role")) {
      try {
        const rawClient = (db as any).$client;
        await new Promise<void>((resolve) => {
          rawClient.execute(
            "UPDATE `users` SET `role` = ? WHERE `openId` = ? AND `role` = 'user'",
            [role, user.openId],
            (err: any) => { if (err) console.error("[upsertUser] role update:", err?.message); resolve(); }
          );
        });
      } catch {
        // ignore
      }
    }
  } catch (error) {
    console.error("[Database] Failed to upsert user:", error);
    throw error;
  }
}

/**
 * La columna `password` (hash bcrypt) solo la necesita el login por correo.
 * Todo lo demás que lee usuarios termina, tarde o temprano, en una respuesta
 * al navegador (auth.me, perfil), así que se quita aquí, en la fuente.
 */
function sinPassword<T extends Record<string, any> | undefined>(fila: T): T {
  if (!fila) return fila;
  const { password: _omitido, ...resto } = fila as any;
  return resto as T;
}

export async function getUserByOpenId(openId: string) {
  const db = await getDb();
  if (!db) {
    console.warn("[Database] Cannot get user: database not available");
    return undefined;
  }

  try {
    const client = (db as any).$client;
    const rows = await new Promise<any[]>((resolve, reject) => {
      client.execute("SELECT * FROM `users` WHERE `openId` = ? LIMIT 1", [openId], (err: any, results: any) => {
        if (err) reject(err); else resolve(Array.isArray(results) ? results : []);
      });
    });
    return rows.length > 0 ? sinPassword(rows[0]) : undefined;
  } catch (error) {
    console.error("[Database] getUserByOpenId error:", error);
    return undefined;
  }
}

export async function getUserById(id: number) {
  const db = await getDb();
  if (!db) return undefined;
  const client = (db as any).$client;
  return new Promise<any>((resolve, reject) => {
    client.execute(
      "SELECT * FROM users WHERE id = ? LIMIT 1",
      [id],
      (err: any, results: any) => {
        if (err) reject(err);
        else resolve(Array.isArray(results) ? sinPassword(results[0]) : undefined);
      }
    );
  });
}

export async function getUserByEmail(email: string) {
  const db = await getDb();
  if (!db) return undefined;
  try {
    const client = (db as any).$client;
    const rows = await new Promise<any[]>((resolve, reject) => {
      client.execute("SELECT * FROM `users` WHERE `email` = ? LIMIT 1", [email], (err: any, results: any) => {
        if (err) reject(err); else resolve(Array.isArray(results) ? results : []);
      });
    });
    return rows.length > 0 ? rows[0] : undefined;
  } catch (error) {
    console.error("[Database] getUserByEmail error:", error);
    return undefined;
  }
}

// Professional functions
export async function createProfessional(
  userId: number,
  specialtyId: number,
  licenseNumber: string,
  data?: Partial<any>
) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const client = (db as any).$client;

  await new Promise<void>((resolve, reject) => {
    client.execute(
      `INSERT INTO professionals
       (userId, specialtyId, licenseNumber, status, bio, profilePhoto, licenseDocument,
        education, certifications, yearsOfExperience, hourlyRate, identityDocUrl, documentNationality,
        country, state, city,
        practiceStatus, hasAdvisoryExperience, advisoryExperienceDetail, sessionModality, inPersonArea,
        motivation, personalPurpose, personalGoals, platformObjectives, acceptedTermsAt,
        beliefsConsentAt, religion, readsBible, bibleVersion, church, churchStatus)
       VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        userId,
        specialtyId,
        licenseNumber,
        data?.bio ?? null,
        data?.profilePhoto ?? null,
        data?.licenseDocument ?? null,
        data?.education ?? null,
        data?.certifications ?? null,
        data?.yearsOfExperience ?? null,
        data?.hourlyRate ?? null,
        data?.identityDocUrl ?? null,
        data?.documentNationality ?? null,
        data?.country ?? null,
        data?.state ?? null,
        data?.city ?? null,
        data?.practiceStatus ?? null,
        data?.hasAdvisoryExperience ?? null,
        data?.advisoryExperienceDetail ?? null,
        data?.sessionModality ?? null,
        data?.inPersonArea ?? null,
        data?.motivation ?? null,
        data?.personalPurpose ?? null,
        data?.personalGoals ?? null,
        data?.platformObjectives ?? null,
        data?.acceptedTerms ? new Date() : null,
        data?.beliefsConsent ? new Date() : null,
        data?.religion ?? null,
        data?.readsBible ?? null,
        data?.bibleVersion ?? null,
        data?.church ?? null,
        data?.churchStatus ?? null,
      ],
      (err: any) => { if (err) return reject(err); resolve(); }
    );
  });
}

export async function getProfessionalByUserId(userId: number) {
  const db = await getDb();
  if (!db) return undefined;
  const client = (db as any).$client;
  try {
    const rows = await new Promise<any[]>((resolve, reject) => {
      client.execute(
        "SELECT * FROM professionals WHERE userId = ? LIMIT 1",
        [userId],
        (err: any, results: any) => {
          if (err) reject(err);
          else resolve(Array.isArray(results) ? results : []);
        }
      );
    });
    return rows[0] ?? undefined;
  } catch (e: any) {
    console.error("[DB] getProfessionalByUserId error:", e?.message);
    return undefined;
  }
}

export async function getProfessionalById(id: number) {
  const db = await getDb();
  if (!db) return undefined;
  const client = (db as any).$client;
  return new Promise<any>((resolve, reject) => {
    client.execute(
      "SELECT * FROM professionals WHERE id = ? LIMIT 1",
      [id],
      (err: any, results: any) => {
        if (err) reject(err);
        else resolve(Array.isArray(results) ? results[0] : undefined);
      }
    );
  });
}

export async function getProfessionalBySlug(slug: string): Promise<any | null> {
  const dbConn = await getDb();
  if (!dbConn) return null;
  const client = (dbConn as any).$client;
  return new Promise((resolve) => {
    client.execute(
      "SELECT * FROM `professionals` WHERE `slug` = ? LIMIT 1",
      [slug],
      (err: any, results: any) => {
        if (err) {
          console.error("[Database] getProfessionalBySlug error:", err?.message);
          return resolve(null);
        }
        const arr = Array.isArray(results) ? results : [];
        resolve(arr.length > 0 ? arr[0] : null);
      }
    );
  });
}

/**
 * Asesores aprobados con lo que necesita la búsqueda de sesiones: los mismos
 * campos públicos que el directorio por especialidad más la especialidad.
 */
export async function getApprovedProfessionalsForAgenda(specialtyId?: number) {
  const rows = await ejecutar<any[]>(
    `SELECT p.id, p.slug, p.userId, p.specialtyId, p.status, p.tier, p.profilePhoto,
            p.country, p.state, p.city, p.sessionModality,
            p.averageRating, p.totalReviews, p.isAvailable, p.yearsOfExperience,
            u.name AS professionalName, u.profileImage AS userProfileImage,
            s.name AS specialtyName, s.slug AS specialtySlug
       FROM professionals p
       LEFT JOIN users u ON p.userId = u.id
       LEFT JOIN specialties s ON s.id = p.specialtyId
      WHERE p.status = 'approved' ${specialtyId ? "AND p.specialtyId = ?" : ""}`,
    specialtyId ? [specialtyId] : []
  ).catch((e) => {
    console.error("[getApprovedProfessionalsForAgenda]", e?.message);
    return [];
  });
  return Array.isArray(rows) ? rows : [];
}

export async function getProfessionalsBySpecialty(specialtyId: number) {
  const db = await getDb();
  if (!db) return [];
  const client = (db as any).$client;
  return new Promise<any[]>((resolve, reject) => {
    client.execute(
      // Este listado es público (directorio de una especialidad): no lleva el
      // correo del asesor. Sí lleva la modalidad y si tiene consultorio
      // aprobado, para la etiqueta y el filtro de presencial.
      `SELECT p.id, p.slug, p.userId, p.specialtyId, p.status, p.tier, p.bio, p.profilePhoto,
              p.country, p.state, p.city, p.sessionModality,
              p.averageRating, p.totalReviews, p.isAvailable, p.yearsOfExperience, p.hourlyRate,
              u.name as professionalName, u.profileImage as userProfileImage,
              c.city AS clinicCity,
              CASE WHEN c.status = 'approved' THEN 1 ELSE 0 END AS clinicApproved
       FROM professionals p
       LEFT JOIN users u ON p.userId = u.id
       LEFT JOIN professionalClinics c ON c.professionalId = p.id
       WHERE p.specialtyId = ? AND p.status = 'approved'
       ORDER BY u.name ASC`,
      [specialtyId],
      (err: any, results: any) => {
        if (err) { console.error("[DB] getProfessionalsBySpecialty error:", err?.message); resolve([]); }
        else resolve(
          (Array.isArray(results) ? results : []).map((r: any) => {
            const ofrece = modalidadesEfectivas(r.sessionModality, Boolean(Number(r.clinicApproved)));
            return {
              ...r,
              clinicApproved: Boolean(Number(r.clinicApproved)),
              offersOnline: ofrece.online,
              offersInPerson: ofrece.presencial,
              modalityLabel: etiquetaModalidad(ofrece),
            };
          })
        );
      }
    );
  });
}

export async function getPendingProfessionals() {
  const db = await getDb();
  if (!db) return [];
  const client = (db as any).$client;

  const query = (sql: string, params: any[]) => new Promise<any[]>((resolve, reject) => {
    client.execute(sql, params, (err: any, results: any) => {
      if (err) reject(err);
      else resolve(Array.isArray(results) ? results : []);
    });
  });

  try {
    return await query(
      `SELECT p.id, p.userId, p.specialtyId, p.licenseNumber, p.licenseDocument,
        p.yearsOfExperience, p.education, p.certifications, p.bio,
        p.profilePhoto, p.hourlyRate, p.status, p.tier, p.createdAt,
        p.country, p.state, p.city, p.identityDocUrl, p.documentNationality,
        p.practiceStatus, p.hasAdvisoryExperience, p.advisoryExperienceDetail,
        p.sessionModality, p.inPersonArea,
        p.motivation, p.personalPurpose, p.personalGoals, p.platformObjectives,
        p.acceptedTermsAt,
        p.beliefsConsentAt, p.religion, p.readsBible, p.bibleVersion, p.church, p.churchStatus,
        u.name as userName, u.email as userEmail, u.profileImage as userProfileImage,
        s.name as specialtyName
       FROM professionals p
       LEFT JOIN users u ON p.userId = u.id
       LEFT JOIN specialties s ON p.specialtyId = s.id
       WHERE p.status = ?
       ORDER BY p.createdAt DESC`,
      ['pending']
    );
  } catch (e: any) {
    console.error("[DB] getPendingProfessionals error:", e?.message);
    return [];
  }
}

export async function approveProfessional(
  professionalId: number,
  adminId: number,
  tier: "basic" | "pro" = "basic"
) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const client = (db as any).$client;

  // Get userId + user name before updating
  const [profRows] = await db.execute(
    `SELECT p.userId, u.name FROM \`professionals\` p LEFT JOIN \`users\` u ON u.id = p.userId WHERE p.id = ${Number(professionalId)} LIMIT 1`
  ) as any;
  const profArr = Array.isArray(profRows) ? profRows : [];
  const userId = profArr[0]?.userId;
  const userName: string | null = profArr[0]?.name ?? null;

  // Update professionals table using Drizzle ORM
  await db
    .update(professionals)
    .set({ status: "approved", tier: tier as any, updatedAt: new Date() })
    .where(eq(professionals.id, professionalId));

  // Update users role using raw SQL (safe, no callbacks)
  if (userId) {
    await db.execute(
      `UPDATE \`users\` SET \`role\` = 'professional' WHERE \`id\` = ${Number(userId)}`
    );
  }

  // Generate slug from user name if not already set
  if (userName) {
    try {
      const existingSlug = await new Promise<string | null>((resolve) => {
        client.execute(
          "SELECT `slug` FROM `professionals` WHERE `id` = ? LIMIT 1",
          [professionalId],
          (err: any, results: any) => {
            const rows = Array.isArray(results) ? results : [];
            resolve(rows[0]?.slug ?? null);
          }
        );
      });
      if (!existingSlug) {
        const baseSlug = slugifyName(userName);
        let slug = baseSlug;
        let suffix = 1;
        while (true) {
          const conflict = await new Promise<boolean>((resolve) => {
            client.execute(
              "SELECT `id` FROM `professionals` WHERE `slug` = ? AND `id` != ? LIMIT 1",
              [slug, professionalId],
              (err: any, results: any) => {
                resolve(Array.isArray(results) ? results.length > 0 : false);
              }
            );
          });
          if (!conflict) break;
          slug = `${baseSlug}-${++suffix}`;
        }
        await new Promise<void>((resolve) => {
          client.execute(
            "UPDATE `professionals` SET `slug` = ? WHERE `id` = ?",
            [slug, professionalId],
            (err: any) => {
              if (err) console.error("[approveProfessional] slug update:", err?.message);
              else console.log(`[approveProfessional] slug="${slug}" assigned to professionalId=${professionalId}`);
              resolve();
            }
          );
        });
      }
    } catch (e: any) {
      console.error("[approveProfessional] slug generation error:", e?.message);
    }
  }
}

export async function rejectProfessional(
  professionalId: number,
  reason: string
) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  await db
    .update(professionals)
    .set({
      status: "rejected",
      rejectionReason: reason,
      updatedAt: new Date(),
    })
    .where(eq(professionals.id, professionalId));
}

// Specialty functions
export async function getAllSpecialties() {
  const db = await getDb();
  if (!db) return [];
  try {
    // Use SELECT * to avoid errors when columns in schema don't match production DB
    const [rows] = await db.execute("SELECT * FROM `specialties` ORDER BY `name` ASC") as any;
    return Array.isArray(rows) ? rows : [];
  } catch (error) {
    console.error("[Database] getAllSpecialties error:", error);
    return [];
  }
}

export async function getAllSpecialtiesWithCount(): Promise<any[]> {
  const dbConn = await getDb();
  if (!dbConn) return [];
  const client = (dbConn as any).$client;
  return new Promise((resolve) => {
    client.execute(
      `SELECT s.*, COUNT(p.id) as professionalCount
       FROM specialties s
       LEFT JOIN professionals p ON p.specialtyId = s.id AND p.status = 'approved'
       GROUP BY s.id
       ORDER BY s.name ASC`,
      [],
      (err: any, results: any) => {
        if (err) {
          console.error("[Database] getAllSpecialtiesWithCount error:", err?.message);
          return resolve([]);
        }
        const rows = Array.isArray(results) ? results : [];
        const mapped = rows.map((r: any) => ({ ...r, professionalCount: Number(r.professionalCount ?? r.professionalcount ?? 0) }));
        resolve(mapped);
      }
    );
  });
}

export async function getSpecialtyById(id: number) {
  const db = await getDb();
  if (!db) return undefined;
  try {
    const [rows] = await db.execute(`SELECT * FROM \`specialties\` WHERE \`id\` = ${Number(id)} LIMIT 1`) as any;
    const arr = Array.isArray(rows) ? rows : [];
    return arr.length > 0 ? arr[0] : undefined;
  } catch (error) {
    console.error("[Database] getSpecialtyById error:", error);
    return undefined;
  }
}

export async function getSpecialtyBySlug(slug: string): Promise<any | null> {
  const dbConn = await getDb();
  if (!dbConn) return null;
  const client = (dbConn as any).$client;
  return new Promise((resolve) => {
    client.execute(
      "SELECT * FROM `specialties` WHERE `slug` = ? LIMIT 1",
      [slug],
      (err: any, results: any) => {
        if (err) {
          console.error("[Database] getSpecialtyBySlug error:", err?.message);
          return resolve(null);
        }
        const arr = Array.isArray(results) ? results : [];
        resolve(arr.length > 0 ? arr[0] : null);
      }
    );
  });
}

export function slugifyName(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");
}

export async function createSpecialty(data: { name: string; description?: string; icon?: string; color?: string }) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const client = (db as any).$client;
  const slug = slugifyName(data.name);
  // Use raw SQL — avoids Drizzle inserting columns that don't exist in the
  // production DB when schema and migrations are out of sync.
  return new Promise<void>((resolve, reject) => {
    client.execute(
      "INSERT INTO `specialties` (`name`, `slug`, `description`, `icon`) VALUES (?, ?, ?, ?)",
      [data.name, slug, data.description ?? null, data.icon || null],
      (err: any) => { if (err) reject(err); else resolve(); }
    );
  });
}

export async function deleteSpecialty(id: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const [rows] = await db.execute(
    `SELECT COUNT(*) as cnt FROM \`professionals\` WHERE \`specialtyId\` = ${Number(id)}`
  ) as any;
  const cnt = Number(Array.isArray(rows) ? (rows[0]?.cnt ?? 0) : (rows?.cnt ?? 0));
  if (cnt > 0) throw new Error("Esta especialidad tiene profesionales asignados y no puede eliminarse");
  await db.delete(specialties).where(eq(specialties.id, id));
}

export async function updateSpecialtyIcon(id: number, icon: string) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db.update(specialties).set({ icon } as any).where(eq(specialties.id, id));
}

export async function updateSpecialtyDescription(id: number, description: string) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db.update(specialties).set({ description } as any).where(eq(specialties.id, id));
}

export async function updateSpecialtyImageUrl(id: number, imageUrl: string): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  return new Promise<void>((resolve, reject) => {
    (db as any).$client.execute(
      "UPDATE specialties SET imageUrl = ? WHERE id = ?",
      [imageUrl, id],
      (err: any) => {
        if (err) {
          console.error("[Database] updateSpecialtyImageUrl error:", err);
          return reject(err);
        }
        resolve();
      }
    );
  });
}

// Subscription Plan functions
export async function getAllSubscriptionPlans() {
  const db = await getDb();
  if (!db) return [];
  try {
    const [rows] = await db.execute("SELECT * FROM `subscriptionPlans` WHERE `isActive` = 1") as any;
    return Array.isArray(rows) ? rows : [];
  } catch (error) {
    // Try without isActive filter if column doesn't exist
    try {
      const [rows] = await db.execute("SELECT * FROM `subscriptionPlans`") as any;
      return Array.isArray(rows) ? rows : [];
    } catch {
      console.error("[Database] getAllSubscriptionPlans error:", error);
      return [];
    }
  }
}

export async function getSubscriptionPlanById(id: number) {
  const db = await getDb();
  if (!db) return undefined;

  const result = await db
    .select()
    .from(subscriptionPlans)
    .where(eq(subscriptionPlans.id, id))
    .limit(1);

  return result.length > 0 ? result[0] : undefined;
}

export async function createSubscriptionPlan(data: Partial<SubscriptionPlan>) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  return await db.insert(subscriptionPlans).values(data as any);
}

// User Subscription functions
export async function getUserSubscription(userId: number) {
  const db = await getDb();
  if (!db) return null;

  const result = await db
    .select()
    .from(userSubscriptions)
    .where(eq(userSubscriptions.userId, userId))
    .limit(1);

  return result.length > 0 ? result[0] : null;
}

export async function createUserSubscription(
  userId: number,
  planId: number,
  stripeSubscriptionId?: string
) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const startDate = new Date();
  const endDate = new Date();
  endDate.setMonth(endDate.getMonth() + 1);

  return await db.insert(userSubscriptions).values({
    userId,
    planId,
    stripeSubscriptionId,
    status: "active",
    startDate,
    endDate,
  });
}

// Professional Availability functions
export async function getProfessionalAvailability(professionalId: number) {
  const db = await getDb();
  if (!db) return [];
  const client = (db as any).$client;
  return new Promise<any[]>((resolve, reject) => {
    client.execute(
      "SELECT * FROM professionalAvailability WHERE professionalId = ? AND isAvailable = 1 ORDER BY dayOfWeek, startTime",
      [professionalId],
      (err: any, results: any) => {
        if (err) reject(err);
        else resolve(Array.isArray(results) ? results : []);
      }
    );
  });
}

/**
 * Días que el asesor marcó como no disponibles, en formato "YYYY-MM-DD".
 *
 * Hasta ahora esta tabla solo se leía desde el panel del asesor: los huecos
 * se calculaban sin mirarla, así que un día bloqueado seguía apareciendo
 * libre y se podía apartar cita en él.
 */
export async function getBlockedDates(professionalId: number): Promise<Set<string>> {
  const db = await getDb();
  if (!db) return new Set();
  const client = (db as any).$client;
  return new Promise<Set<string>>((resolve) => {
    client.execute(
      "SELECT blockedDate FROM blockedDays WHERE professionalId = ?",
      [professionalId],
      (err: any, results: any) => {
        if (err) {
          console.error("[getBlockedDates]", err?.message);
          resolve(new Set());
          return;
        }
        const filas = Array.isArray(results) ? results : [];
        resolve(
          new Set(
            filas
              .map((f: any) =>
                typeof f.blockedDate === "string"
                  ? f.blockedDate.slice(0, 10)
                  : new Date(f.blockedDate).toISOString().slice(0, 10)
              )
              .filter(Boolean)
          )
        );
      }
    );
  });
}

export async function createProfessionalAvailability(
  data: {
    professionalId: number;
    dayOfWeek: number;
    startTime: string;
    endTime: string;
    isAvailable?: boolean;
    modality?: "online" | "in_person" | "both";
  }
) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const client = (db as any).$client;
  return new Promise<void>((resolve, reject) => {
    client.execute(
      "INSERT INTO professionalAvailability (professionalId, dayOfWeek, startTime, endTime, isAvailable, modality) VALUES (?, ?, ?, ?, ?, ?)",
      [
        data.professionalId,
        data.dayOfWeek,
        data.startTime,
        data.endTime,
        data.isAvailable ?? true,
        data.modality ?? "online",
      ],
      (err: any) => { if (err) reject(err); else resolve(); }
    );
  });
}

/**
 * Libera la fila cancelada que ocupa (asesor, fecha) en el índice único, para
 * que el horario se pueda volver a apartar. Se marca con su propio id en
 * slotLiberado: así cada cancelación queda con un valor distinto y la cita
 * activa (slotLiberado = 0) sigue siendo única.
 */
export async function liberarHorarioCancelado(professionalId: number, appointmentDate: string) {
  await ejecutar(
    `UPDATE appointments SET slotLiberado = id
      WHERE professionalId = ? AND appointmentDate = ? AND status = 'canceled' AND slotLiberado = 0`,
    [professionalId, appointmentDate]
  ).catch((e) => console.error("[liberarHorarioCancelado]", e?.message));
}

/**
 * Deshace una cita que no se pudo terminar de apartar: devuelve lo que se
 * haya alcanzado a retener y borra la fila (nunca llegó a existir para nadie).
 */
export async function deshacerCitaFallida(userId: number, appointmentId: number) {
  try {
    const { refundCredits } = await import("./credits");
    await refundCredits(userId, appointmentId, "no se pudo apartar la cita").catch(() => 0);
    await ejecutar("DELETE FROM creditTransactions WHERE appointmentId = ? AND reason IN ('reserved', 'refunded', 'refund')", [appointmentId]).catch(() => {});
    await ejecutar("DELETE FROM appointments WHERE id = ? AND userId = ?", [appointmentId, userId]);
  } catch (e: any) {
    console.error(`[deshacerCitaFallida] cita ${appointmentId}:`, e?.message);
  }
}

// ── Consultorios (atención presencial) ─────────────────────────────────────

export type ClinicRow = {
  id: number;
  professionalId: number;
  name: string | null;
  address: string;
  city: string | null;
  state: string | null;
  country: string | null;
  photos: string[];
  addressProofUrl: string | null;
  sanitaryLicenseUrl: string | null;
  noLicenseRequired: boolean;
  mapsUrl: string | null;
  status: "pending" | "approved" | "rejected";
  rejectionReason: string | null;
  reviewedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

function parseFotos(raw: any): string[] {
  if (!raw) return [];
  try {
    const v = typeof raw === "string" ? JSON.parse(raw) : raw;
    return Array.isArray(v) ? v.filter((x) => typeof x === "string" && x) : [];
  } catch {
    return [];
  }
}

function filaAConsultorio(r: any): ClinicRow {
  return {
    ...r,
    photos: parseFotos(r.photos),
    noLicenseRequired: Boolean(Number(r.noLicenseRequired)),
  };
}

function ejecutar<T = any>(sql: string, params: any[]): Promise<T> {
  return getDb().then((db) => {
    if (!db) throw new Error("Database not available");
    const client = (db as any).$client;
    return new Promise<T>((resolve, reject) => {
      client.execute(sql, params, (err: any, results: any) =>
        err ? reject(err) : resolve(results)
      );
    });
  });
}

export async function getClinicByProfessionalId(professionalId: number): Promise<ClinicRow | null> {
  const rows = await ejecutar<any[]>(
    "SELECT * FROM professionalClinics WHERE professionalId = ? LIMIT 1",
    [professionalId]
  ).catch((e) => {
    console.error("[getClinicByProfessionalId]", e?.message);
    return [];
  });
  return Array.isArray(rows) && rows[0] ? filaAConsultorio(rows[0]) : null;
}

/** Consultorios aprobados de varios asesores a la vez, por professionalId. */
export async function getApprovedClinicsFor(professionalIds: number[]): Promise<Map<number, ClinicRow>> {
  const mapa = new Map<number, ClinicRow>();
  if (professionalIds.length === 0) return mapa;
  const marcas = professionalIds.map(() => "?").join(",");
  const rows = await ejecutar<any[]>(
    `SELECT * FROM professionalClinics WHERE status = 'approved' AND professionalId IN (${marcas})`,
    professionalIds
  ).catch((e) => {
    console.error("[getApprovedClinicsFor]", e?.message);
    return [];
  });
  for (const r of Array.isArray(rows) ? rows : []) {
    mapa.set(Number(r.professionalId), filaAConsultorio(r));
  }
  return mapa;
}

/**
 * Crea o actualiza el consultorio del asesor.
 *
 * Cambiar la dirección o los documentos lo devuelve a revisión: lo que se
 * aprobó fue ese lugar con esos papeles. Las fotos y el nombre se pueden
 * cambiar sin perder la aprobación.
 */
export async function upsertClinic(
  professionalId: number,
  data: {
    name?: string | null;
    address: string;
    city?: string | null;
    state?: string | null;
    country?: string | null;
    photos: string[];
    addressProofUrl?: string | null;
    sanitaryLicenseUrl?: string | null;
    noLicenseRequired: boolean;
  }
): Promise<{ status: ClinicRow["status"]; volvioARevision: boolean }> {
  const actual = await getClinicByProfessionalId(professionalId);
  const fotos = JSON.stringify(data.photos.slice(0, 10));

  if (!actual) {
    await ejecutar(
      `INSERT INTO professionalClinics
         (professionalId, name, address, city, state, country, photos,
          addressProofUrl, sanitaryLicenseUrl, noLicenseRequired, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
      [
        professionalId,
        data.name ?? null,
        data.address,
        data.city ?? null,
        data.state ?? null,
        data.country ?? null,
        fotos,
        data.addressProofUrl ?? null,
        data.sanitaryLicenseUrl ?? null,
        data.noLicenseRequired ? 1 : 0,
      ]
    );
    return { status: "pending", volvioARevision: false };
  }

  const cambioSensible =
    actual.address.trim() !== data.address.trim() ||
    (actual.city ?? "") !== (data.city ?? "") ||
    (actual.state ?? "") !== (data.state ?? "") ||
    (actual.country ?? "") !== (data.country ?? "") ||
    (actual.addressProofUrl ?? "") !== (data.addressProofUrl ?? "") ||
    (actual.sanitaryLicenseUrl ?? "") !== (data.sanitaryLicenseUrl ?? "") ||
    actual.noLicenseRequired !== data.noLicenseRequired;

  // Un rechazo se corrige reenviando: vuelve a pendiente.
  const nuevoEstado: ClinicRow["status"] =
    cambioSensible || actual.status === "rejected" ? "pending" : actual.status;

  await ejecutar(
    `UPDATE professionalClinics SET
       name = ?, address = ?, city = ?, state = ?, country = ?, photos = ?,
       addressProofUrl = ?, sanitaryLicenseUrl = ?, noLicenseRequired = ?,
       status = ?,
       rejectionReason = IF(? = 'pending', NULL, rejectionReason),
       reviewedAt = IF(? = 'pending', NULL, reviewedAt)
     WHERE professionalId = ?`,
    [
      data.name ?? null,
      data.address,
      data.city ?? null,
      data.state ?? null,
      data.country ?? null,
      fotos,
      data.addressProofUrl ?? null,
      data.sanitaryLicenseUrl ?? null,
      data.noLicenseRequired ? 1 : 0,
      nuevoEstado,
      nuevoEstado,
      nuevoEstado,
      professionalId,
    ]
  );
  return {
    status: nuevoEstado,
    volvioARevision: actual.status === "approved" && nuevoEstado === "pending",
  };
}

export async function setClinicMapsUrl(professionalId: number, mapsUrl: string | null) {
  await ejecutar(
    "UPDATE professionalClinics SET mapsUrl = ? WHERE professionalId = ?",
    [mapsUrl, professionalId]
  );
}

export async function reviewClinic(
  professionalId: number,
  decision: "approved" | "rejected",
  reason?: string | null
) {
  await ejecutar(
    `UPDATE professionalClinics
       SET status = ?, rejectionReason = ?, reviewedAt = NOW()
     WHERE professionalId = ?`,
    [decision, decision === "rejected" ? (reason ?? null) : null, professionalId]
  );
}

/** Consultorios para el panel de admin, con datos del asesor. */
export async function listClinicsForAdmin(status?: "pending" | "approved" | "rejected") {
  const rows = await ejecutar<any[]>(
    `SELECT c.*, u.name AS professionalName, u.email AS professionalEmail,
            p.slug AS professionalSlug, p.sessionModality, p.status AS professionalStatus
       FROM professionalClinics c
       JOIN professionals p ON p.id = c.professionalId
       JOIN users u ON u.id = p.userId
      ${status ? "WHERE c.status = ?" : ""}
      ORDER BY FIELD(c.status, 'pending', 'rejected', 'approved'), c.updatedAt DESC`,
    status ? [status] : []
  ).catch((e) => {
    console.error("[listClinicsForAdmin]", e?.message);
    return [];
  });
  return (Array.isArray(rows) ? rows : []).map(filaAConsultorio) as (ClinicRow & {
    professionalName: string | null;
    professionalEmail: string | null;
    professionalSlug: string | null;
    sessionModality: string | null;
    professionalStatus: string;
  })[];
}

// Appointment functions
export async function createAppointment(data: {
  userId: number;
  professionalId: number;
  specialtyId: number;
  appointmentDate: Date | string;
  durationMinutes: number;
  videoCallType: string;
  videoCallLink?: string;
  videoCallId?: string;
  notes?: string;
  status?: string;
  timezoneOffset?: number | null;
  modality?: "online" | "in_person";
  checkinCode?: string | null;
  clinicAddress?: string | null;
  clinicMapsUrl?: string | null;
}) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const client = (db as any).$client;
  return new Promise<number>((resolve, reject) => {
    client.execute(
      `INSERT INTO appointments (userId, professionalId, specialtyId, appointmentDate, durationMinutes, videoCallType, videoCallLink, videoCallId, notes, status, timezoneOffset, modality, checkinCode, clinicAddress, clinicMapsUrl)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        data.userId,
        data.professionalId,
        data.specialtyId,
        data.appointmentDate,
        data.durationMinutes,
        data.videoCallType,
        data.videoCallLink ?? null,
        data.videoCallId ?? null,
        data.notes ?? null,
        data.status ?? 'scheduled',
        data.timezoneOffset ?? null,
        data.modality ?? 'online',
        data.checkinCode ?? null,
        data.clinicAddress ?? null,
        data.clinicMapsUrl ?? null,
      ],
      (err: any, results: any) => {
        if (err) reject(err);
        else resolve(results?.insertId ?? 0);
      }
    );
  });
}

export async function getAppointmentById(id: number) {
  const db = await getDb();
  if (!db) return undefined;
  const client = (db as any).$client;
  return new Promise<any>((resolve, reject) => {
    client.execute(
      "SELECT * FROM appointments WHERE id = ? LIMIT 1",
      [id],
      (err: any, results: any) => {
        if (err) reject(err);
        else resolve(Array.isArray(results) ? results[0] : undefined);
      }
    );
  });
}

export async function getUserAppointments(userId: number) {
  const db = await getDb();
  if (!db) return [];
  const client = (db as any).$client;
  return new Promise<any[]>((resolve, reject) => {
    client.execute(
      `SELECT
         a.id, a.userId, a.professionalId, a.specialtyId,
         a.appointmentDate, a.durationMinutes, a.status,
         a.videoCallType,
         -- Siempre el enlace con la identidad del cliente. Con el enlace crudo
         -- de la sala Daily no sabe quién entró y la asistencia no se puede
         -- comprobar: la cita terminaba en revisión manual.
         COALESCE(a.videoCallUrlUser, a.videoCallLink) AS videoCallLink,
         a.notes, a.cancellationReason, a.createdAt,
         a.modality, a.checkinCode, a.checkedInAt, a.clinicAddress, a.clinicMapsUrl,
         pu.name  AS professionalName,
         p.specialtyId AS professionalSpecialty,
         p.tier AS professionalTier,
         -- Lo que de verdad costó la cita. La duración no sirve para saberlo:
         -- básica y premium duran las dos 60 minutos, así que calcularlo por
         -- duración mostraba 350 en todas.
         (SELECT COALESCE(
                   NULLIF(SUM(CASE WHEN ct.reason IN ('reserved', 'consumed') THEN ABS(ct.delta) ELSE 0 END), 0),
                   SUM(CASE WHEN ct.reason = 'refunded' THEN ABS(ct.delta) ELSE 0 END))
            FROM creditTransactions ct
           WHERE ct.appointmentId = a.id AND ct.reason IN ('reserved', 'consumed', 'refunded')) AS creditsUsed,
         a.attendanceOutcome, a.canceledBy, a.penaltyAmount, a.penaltyType,
         CASE WHEN r.id IS NOT NULL THEN 1 ELSE 0 END AS hasReview
       FROM appointments a
       LEFT JOIN professionals p  ON a.professionalId = p.id
       LEFT JOIN users pu          ON p.userId = pu.id
       LEFT JOIN reviews r         ON r.appointmentId = a.id AND r.userId = a.userId
       WHERE a.userId = ?
       ORDER BY a.appointmentDate DESC`,
      [userId],
      (err: any, results: any) => {
        if (err) reject(err);
        else resolve(
          (Array.isArray(results) ? results : []).map((row: any) => ({
            ...row,
            hasReview: Boolean(row.hasReview),
          }))
        );
      }
    );
  });
}

export async function getProfessionalAppointments(professionalId: number) {
  const db = await getDb();
  if (!db) return [];
  const client = (db as any).$client;
  return new Promise<any[]>((resolve, reject) => {
    client.execute(
      `SELECT a.*,
        COALESCE(NULLIF(TRIM(u.name), ''), SUBSTRING_INDEX(u.email, '@', 1), CONCAT('Usuario #', a.userId)) AS userName,
        u.email AS userEmail, u.profileImage AS userProfileImage,
        s.name AS specialtyName
       FROM appointments a
       LEFT JOIN users u ON a.userId = u.id
       LEFT JOIN specialties s ON a.specialtyId = s.id
       WHERE a.professionalId = ?
       ORDER BY a.appointmentDate DESC`,
      [professionalId],
      (err: any, results: any) => {
        if (err) { console.error("[DB] getProfessionalAppointments error:", err?.message); resolve([]); }
        else resolve(
          // El código de llegada nunca sale hacia el asesor: si lo viera,
          // podría registrar una llegada que no ocurrió.
          // Tampoco el enlace de la sala con la identidad del cliente; el
          // asesor recibe siempre el suyo, también en videoCallLink, para que
          // ninguna pantalla lo meta a la sala sin identificar.
          (Array.isArray(results) ? results : []).map(({ checkinCode, videoCallUrlUser, ...row }: any) => ({
            ...row,
            videoCallLink: row.videoCallUrlProfessional ?? row.videoCallLink ?? null,
            hasCheckinCode: Boolean(checkinCode),
          }))
        );
      }
    );
  });
}

// Review functions
export async function createReview(data: Partial<Review>) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  return await db.insert(reviews).values(data as any);
}

export async function getProfessionalReviews(professionalId: number) {
  const db = await getDb();
  if (!db) return [];
  const client = (db as any).$client;
  return new Promise<any[]>((resolve) => {
    client.execute(
      `SELECT r.*,
        COALESCE(NULLIF(TRIM(u.name), ''), 'Usuario') AS userName,
        u.profileImage AS userImage
       FROM reviews r
       LEFT JOIN users u ON r.userId = u.id
       WHERE r.professionalId = ?
       ORDER BY r.createdAt DESC`,
      [professionalId],
      (err: any, results: any) => {
        if (err) { console.error("[DB] getProfessionalReviews error:", err?.message); resolve([]); }
        else resolve(Array.isArray(results) ? results : []);
      }
    );
  });
}

// Document functions
export async function createDocument(data: Partial<Document>) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  return await db.insert(documents).values(data as any);
}

export async function getUserDocuments(userId: number) {
  const db = await getDb();
  if (!db) return [];

  return await db.select().from(documents).where(eq(documents.userId, userId));
}

// Email Log functions
export async function createEmailLog(data: Partial<EmailLog>) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  return await db.insert(emailLogs).values(data as any);
}

// Payment functions
export async function getPaymentByStripeId(stripePaymentId: string) {
  const db = await getDb();
  if (!db) return null;
  try {
    const result = await db.execute(
      sql`SELECT * FROM payments WHERE stripeSessionId = ${stripePaymentId} OR stripePaymentIntentId = ${stripePaymentId} LIMIT 1`
    );
    // Drizzle execute con sql template devuelve [rows, fields] en TiDB/MySQL2
    const arr = Array.isArray(result) ? (result as any[])[0] : ((result as any).rows ?? []);
    const finalArr = Array.isArray(arr) ? arr : [];
    const row = finalArr[0] ?? null;
    return row;
  } catch { return null; }
}

export async function recordStripePayment(data: {
  userId: number;
  stripePaymentId: string;
  amount: string;
  currency: string;
  productType: string;
  paymentType?: "subscription" | "appointment";
}) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  // NOTA: TiDB usa 'completed' como valor del enum status, no 'succeeded'
  const PAYMENT_STATUS_COMPLETED = "completed";

  // Obtener el cliente MySQL2 subyacente desde Drizzle
  const client = (db as any).session?.client ?? (db as any).client ?? (db as any).$client;

  if (client && typeof client.execute === 'function') {
    await new Promise<void>((resolve, reject) => {
      client.execute(
        "INSERT INTO payments (userId, stripeSessionId, stripePaymentIntentId, amount, currency, status, type, creditsGranted, metadata) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)",
        [data.userId, data.stripePaymentId, data.stripePaymentId, data.amount, data.currency, PAYMENT_STATUS_COMPLETED, data.paymentType ?? "subscription", JSON.stringify({ productType: data.productType })],
        (err: any) => { if (err) return reject(err); resolve(); }
      );
    });
  } else {
    // Fallback: construir query con valores escapados manualmente
    const escaped = {
      userId: Number(data.userId),
      sessionId: data.stripePaymentId.replace(/'/g, "''"),
      amount: data.amount.replace(/'/g, "''"),
      currency: data.currency.replace(/'/g, "''"),
      type: (data.paymentType ?? "subscription").replace(/'/g, "''"),
      metadata: JSON.stringify({ productType: data.productType }).replace(/'/g, "''"),
    };
    await db.execute(
      sql`INSERT INTO payments (userId, stripeSessionId, stripePaymentIntentId, amount, currency, status, type, creditsGranted, metadata) VALUES (${escaped.userId}, ${escaped.sessionId}, ${escaped.sessionId}, ${escaped.amount}, ${escaped.currency}, ${PAYMENT_STATUS_COMPLETED}, ${escaped.type}, 0, ${escaped.metadata})`
    );
  }
}

export async function createPayment(data: Partial<Payment>) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  return await db.insert(payments).values(data as any);
}

export async function getUserPayments(userId: number) {
  const db = await getDb();
  if (!db) return [];

  return await db.select().from(payments).where(eq(payments.userId, userId));
}

// ─── Admin Metrics helpers ────────────────────────────────────────────────────
export async function getAdminMetrics() {
  const db = await getDb();
  if (!db) return null;
  const client = (db as any).$client;
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString().slice(0,19).replace('T',' ');
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).toISOString().slice(0,19).replace('T',' ');

  const query = (sql: string, params: any[]) => new Promise<any[]>((resolve, reject) => {
    client.execute(sql, params, (err: any, results: any) => {
      if (err) reject(err);
      else resolve(Array.isArray(results) ? results : []);
    });
  });

  try {
    const [r1] = await query("SELECT COUNT(*) as totalUsers FROM users", []);
    const [r2] = await query("SELECT COUNT(*) as newUsersMonth FROM users WHERE createdAt >= ?", [monthStart]);
    const [r3] = await query("SELECT COUNT(*) as activeProfessionals FROM professionals WHERE status = ?", ['approved']);
    const [r4] = await query("SELECT COUNT(*) as appointmentsToday FROM appointments WHERE appointmentDate >= ? AND status != ?", [todayStart, 'canceled']);
    const [r5] = await query("SELECT COUNT(*) as appointmentsMonth FROM appointments WHERE appointmentDate >= ? AND status != ?", [monthStart, 'canceled']);
    const [r6] = await query("SELECT COUNT(*) as completedMonth FROM appointments WHERE appointmentDate >= ? AND status = ?", [monthStart, 'completed']);
    // Membresías vigentes: personas con créditos de plan sin vencer. La tabla
    // userSubscriptions ya no la llenan las compras y esto marcaba siempre 0.
    const [r7] = await query(
      "SELECT COUNT(DISTINCT userId) as activeSubscriptions FROM creditBatches WHERE source IN ('plan_basic','plan_pro') AND expiredEarly = 0 AND remaining > 0 AND expiresAt > NOW() AND membershipCanceledAt IS NULL AND ? = ?",
      [1, 1]
    );

    return {
      totalUsers: Number(r1?.totalUsers) || 0,
      newUsersMonth: Number(r2?.newUsersMonth) || 0,
      activeProfessionals: Number(r3?.activeProfessionals) || 0,
      appointmentsToday: Number(r4?.appointmentsToday) || 0,
      appointmentsMonth: Number(r5?.appointmentsMonth) || 0,
      completedMonth: Number(r6?.completedMonth) || 0,
      activeSubscriptions: Number(r7?.activeSubscriptions) || 0,
    };
  } catch (e: any) {
    console.error("[DB] getAdminMetrics error:", e?.message);
    return null;
  }
}

export async function getAppointmentsByDay(days = 30) {
  const db = await getDb();
  if (!db) return [];

  const since = new Date();
  since.setDate(since.getDate() - days);

  const rows = await db
    .select({
      day: sql<string>`DATE(appointmentDate)`,
      total: sql<number>`COUNT(*)`,
      completed: sql<number>`SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END)`,
      canceled: sql<number>`SUM(CASE WHEN status = 'canceled' THEN 1 ELSE 0 END)`,
    })
    .from(appointments)
    .where(sql`appointmentDate >= ${since}`)
    .groupBy(sql`DATE(appointmentDate)`)
    .orderBy(sql`DATE(appointmentDate) ASC`);

  return rows.map((r) => ({
    day: r.day,
    total: Number(r.total),
    completed: Number(r.completed),
    canceled: Number(r.canceled),
  }));
}

export async function getRecentAppointments(limit: number = 10) {
  const db = await getDb();
  if (!db) return [];
  const client = (db as any).$client;
  return new Promise<any[]>((resolve, reject) => {
    client.execute(
      `SELECT a.id, a.appointmentDate, a.status, a.videoCallType, a.userId, a.professionalId, a.specialtyId,
        a.canceledBy, a.cancellationReason, a.userJoinedAt, a.professionalJoinedAt,
        u.name as userName, u.email as userEmail,
        pu.name as professionalName,
        s.name as specialtyName
       FROM appointments a
       LEFT JOIN users u ON a.userId = u.id
       LEFT JOIN professionals p ON a.professionalId = p.id
       LEFT JOIN users pu ON p.userId = pu.id
       LEFT JOIN specialties s ON a.specialtyId = s.id
       ORDER BY a.appointmentDate DESC
       LIMIT ${Number(limit)}`,
      [],
      (err: any, results: any) => {
        if (err) reject(err);
        else resolve(Array.isArray(results) ? results : []);
      }
    );
  });
}

export async function getTopProfessionals(limit = 5) {
  const db = await getDb();
  if (!db) return [];

  const rows = await db
    .select({
      professionalId: reviews.professionalId,
      avgRating: sql<number>`AVG(rating)`,
      totalReviews: sql<number>`COUNT(*)`,
      name: users.name,
    })
    .from(reviews)
    .innerJoin(professionals, eq(professionals.id, reviews.professionalId))
    .innerJoin(users, eq(users.id, professionals.userId))
    .groupBy(reviews.professionalId, users.name)
    .orderBy(sql`AVG(rating) DESC`)
    .limit(limit);

  return rows.map((r) => ({
    professionalId: r.professionalId,
    name: r.name,
    avgRating: Number(r.avgRating).toFixed(1),
    totalReviews: Number(r.totalReviews),
  }));
}

export async function getFeaturedProfessionals(limit = 6) {
  const db = await getDb();
  if (!db) return [];
  try {
    const rows = await db
      .select({
        id: professionals.id,
        slug: professionals.slug,
        userId: professionals.userId,
        specialtyId: professionals.specialtyId,
        bio: professionals.bio,
        yearsOfExperience: professionals.yearsOfExperience,
        profilePhoto: professionals.profilePhoto,
        averageRating: professionals.averageRating,
        totalReviews: professionals.totalReviews,
        isAvailable: professionals.isAvailable,
        name: users.name,
        profileImage: users.profileImage,
        specialtyName: specialties.name,
      })
      .from(professionals)
      .leftJoin(users, eq(professionals.userId, users.id))
      .leftJoin(specialties, eq(professionals.specialtyId, specialties.id))
      .where(eq(professionals.status, "approved"))
      .limit(limit);
    return rows;
  } catch (error) {
    console.error("[Database] getFeaturedProfessionals error:", error);
    return [];
  }
}

export async function getAdminUsers() {
  const db = await getDb();
  if (!db) return [];
  const client = (db as any).$client;
  try {
    const rows = await new Promise<any[]>((resolve, reject) => {
      client.execute(
        "SELECT * FROM users WHERE role = ?",
        ['admin'],
        (err: any, results: any) => {
          if (err) return reject(err);
          resolve(Array.isArray(results) ? results : []);
        }
      );
    });
    return rows.map((r) => sinPassword(r));
  } catch (e: any) {
    console.error("[DB] getAdminUsers error:", e?.message);
    return [];
  }
}
