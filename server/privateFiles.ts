/**
 * Documentos privados: identificación oficial, cédula o título, comprobante de
 * domicilio y licencia sanitaria.
 *
 * Antes se guardaban con una URL pública: cualquiera con el enlace podía
 * abrirlos, para siempre. Ahora el archivo se guarda con una clave que nunca
 * sale del servidor y en la base queda una referencia /api/files/<token>, que
 * solo abre quien lo subió o un administrador con la sesión iniciada.
 */
import type { Express, Request, Response } from "express";
import { randomBytes, randomUUID } from "node:crypto";
import * as db from "./db";
import { sdk } from "./_core/sdk";
import { logSecurityEvent } from "./_core/security";
import {
  currentPrivateLocation,
  publicKeyFromUrl,
  storageDeletePrivate,
  storageDeletePublic,
  storagePutPrivate,
  storageReadPrivate,
  storageReadPrivateBuffer,
  storageReadPublic,
} from "./storage";

const REF_RE = /^\/api\/files\/([a-f0-9]{48})(?:\.[a-z0-9]{1,5})?$/;
const EXT: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "application/pdf": "pdf",
};

export const isPrivateFileRef = (v: unknown): v is string => typeof v === "string" && REF_RE.test(v);
const tokenOf = (ref: string) => REF_RE.exec(ref)?.[1] ?? null;

/** Tipo real del archivo según sus primeros bytes; null si no es uno permitido. */
export function sniffMime(buffer: Buffer): string | null {
  const f = buffer.subarray(0, 12);
  if (f[0] === 0xff && f[1] === 0xd8 && f[2] === 0xff) return "image/jpeg";
  if (f.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (f.subarray(0, 4).toString("latin1") === "RIFF" && f.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  if (f.subarray(0, 5).toString("latin1") === "%PDF-") return "application/pdf";
  return null;
}

async function q<T = any>(sql: string, params: any[] = []): Promise<T> {
  const inst = await db.getDb();
  if (!inst) throw new Error("DB no disponible");
  return new Promise<T>((resolve, reject) => {
    (inst as any).$client.execute(sql, params, (err: any, r: any) => (err ? reject(err) : resolve(r as T)));
  });
}

export async function ensurePrivateFilesTable(): Promise<void> {
  await q(
    `CREATE TABLE IF NOT EXISTS privateFiles (
       id INT AUTO_INCREMENT PRIMARY KEY,
       token CHAR(48) NOT NULL,
       storageKey VARCHAR(255) NOT NULL,
       mimeType VARCHAR(64) NOT NULL,
       sizeBytes INT NOT NULL DEFAULT 0,
       uploadedBy INT NULL,
       legacyPublicKey VARCHAR(500) NULL,
       createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
       UNIQUE KEY privateFiles_token (token)
     )`
  );
  // 'main' = bucket principal (clave que no sale del servidor);
  // 'private' = bucket privado aparte (R2_PRIVATE_BUCKET_NAME).
  await q("ALTER TABLE privateFiles ADD COLUMN storedIn VARCHAR(16) NOT NULL DEFAULT 'main'").catch(() => {});
}

/** Guarda un documento privado y devuelve la referencia que va a la base. */
export async function savePrivateFile(
  buffer: Buffer,
  mimeType: string,
  uploadedBy: number | null,
  legacyPublicKey: string | null = null
): Promise<string> {
  const token = randomBytes(24).toString("hex");
  const storageKey = `private/${randomUUID()}-${randomUUID()}`;
  const donde = currentPrivateLocation();
  await storagePutPrivate(storageKey, buffer, mimeType, donde);
  await q(
    "INSERT INTO privateFiles (token, storageKey, mimeType, sizeBytes, uploadedBy, legacyPublicKey, storedIn) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [token, storageKey, mimeType, buffer.length, uploadedBy, legacyPublicKey, donde]
  );
  return `/api/files/${token}.${EXT[mimeType] ?? "bin"}`;
}

/**
 * Quien se registra como asesor sube sus documentos antes de tener cuenta.
 * Al crearse la cuenta, esos archivos pasan a ser suyos (solo los que aún
 * no tienen dueño).
 */
export async function claimPrivateFiles(refs: Array<string | null | undefined>, userId: number): Promise<void> {
  const tokens = refs.filter(isPrivateFileRef).map((r) => tokenOf(r)!).filter(Boolean);
  if (tokens.length === 0) return;
  await q(
    `UPDATE privateFiles SET uploadedBy = ? WHERE uploadedBy IS NULL AND token IN (${tokens.map(() => "?").join(",")})`,
    [userId, ...tokens]
  );
}

export function registerPrivateFileRoutes(app: Express): void {
  app.get("/api/files/:name", async (req: Request, res: Response) => {
    try {
      const token = tokenOf(`/api/files/${req.params.name}`);
      if (!token) return res.status(404).json({ error: "Archivo no encontrado" });

      let user: any = null;
      try { user = await sdk.authenticateRequest(req); } catch { user = null; }
      if (!user) return res.status(401).json({ error: "Inicia sesión para ver este documento." });

      const rows = await q<any[]>("SELECT storageKey, mimeType, uploadedBy, storedIn FROM privateFiles WHERE token = ? LIMIT 1", [token]);
      const file = Array.isArray(rows) ? rows[0] : null;
      // Misma respuesta si no existe o si no es suyo: no se confirma a un
      // tercero que el documento existe.
      const permitido = file && (user.role === "admin" || (file.uploadedBy != null && Number(file.uploadedBy) === Number(user.id)));
      if (!permitido) {
        if (file) logSecurityEvent("file_access_denied", { req, userId: Number(user.id) });
        return res.status(404).json({ error: "Archivo no encontrado" });
      }

      const { body, contentLength } = await storageReadPrivate(file.storageKey, file.storedIn === "private" ? "private" : "main");
      res.setHeader("Content-Type", file.mimeType);
      res.setHeader("Content-Disposition", "inline");
      res.setHeader("Cache-Control", "private, no-store");
      if (contentLength != null) res.setHeader("Content-Length", String(contentLength));
      body.on("error", () => { if (!res.headersSent) res.status(502).end(); else res.destroy(); });
      body.pipe(res);
    } catch (err: any) {
      console.error("[Archivos privados] No se pudo entregar:", err?.name, err?.message);
      if (!res.headersSent) res.status(500).json({ error: "No se pudo abrir el documento. Inténtalo de nuevo." });
    }
  });
}

// ─── Documentos antiguos ─────────────────────────────────────────────────────

const LEGACY_COLUMNS: Array<{ table: string; column: string; ownerSql: string }> = [
  { table: "professionals", column: "identityDocUrl", ownerSql: "SELECT t.id, t.identityDocUrl AS url, t.userId AS ownerId FROM professionals t" },
  { table: "professionals", column: "licenseDocument", ownerSql: "SELECT t.id, t.licenseDocument AS url, t.userId AS ownerId FROM professionals t" },
  { table: "professionalClinics", column: "addressProofUrl", ownerSql: "SELECT t.id, t.addressProofUrl AS url, p.userId AS ownerId FROM professionalClinics t JOIN professionals p ON p.id = t.professionalId" },
  { table: "professionalClinics", column: "sanitaryLicenseUrl", ownerSql: "SELECT t.id, t.sanitaryLicenseUrl AS url, p.userId AS ownerId FROM professionalClinics t JOIN professionals p ON p.id = t.professionalId" },
];

/**
 * Pasa a privado los documentos que ya estaban guardados con URL pública:
 * copia el archivo, y solo si la copia se guardó cambia la referencia en la
 * base. NO borra el original público (eso lo decide un administrador desde el
 * panel, ver purgeLegacyPublicCopies). Se puede repetir sin riesgo.
 */
export async function migrateLegacyDocuments(limit = 300): Promise<{ moved: number; failed: number }> {
  let moved = 0;
  let failed = 0;
  for (const c of LEGACY_COLUMNS) {
    let rows: any[] = [];
    try {
      rows = await q<any[]>(`${c.ownerSql} WHERE t.${c.column} LIKE 'http%' LIMIT ${Number(limit)}`);
    } catch (e: any) {
      console.warn(`[Documentos] No se pudo leer ${c.table}.${c.column}:`, e?.message);
      continue;
    }
    for (const row of Array.isArray(rows) ? rows : []) {
      const key = publicKeyFromUrl(row.url);
      if (!key) continue; // no está en nuestro almacenamiento: no se toca
      try {
        const { data, contentType } = await storageReadPublic(key);
        const mime = sniffMime(data) ?? (EXT[contentType] ? contentType : null);
        if (!mime || data.length === 0) { failed++; continue; }
        const ref = await savePrivateFile(data, mime, row.ownerId != null ? Number(row.ownerId) : null, key);
        const r: any = await q(`UPDATE ${c.table} SET ${c.column} = ? WHERE id = ? AND ${c.column} = ?`, [ref, row.id, row.url]);
        if (r?.affectedRows > 0) moved++;
      } catch (e: any) {
        failed++;
        console.warn(`[Documentos] No se pudo pasar a privado ${c.table}#${row.id}.${c.column}:`, e?.name ?? e?.message);
      }
    }
  }
  if (moved || failed) console.log(`[Documentos] Pasados a privado: ${moved}; con error: ${failed}`);
  return { moved, failed };
}

/**
 * Si se configuró un bucket privado aparte después de haber guardado
 * documentos en el principal, los traslada: copia al privado, actualiza la
 * fila y solo entonces quita la copia interna del bucket principal.
 */
export async function relocatePrivateFiles(limit = 500): Promise<{ moved: number; failed: number }> {
  let moved = 0, failed = 0;
  if (currentPrivateLocation() !== "private") return { moved, failed };
  const rows = await q<any[]>(`SELECT id, storageKey, mimeType FROM privateFiles WHERE storedIn = 'main' LIMIT ${Number(limit)}`);
  for (const row of Array.isArray(rows) ? rows : []) {
    try {
      const data = await storageReadPrivateBuffer(row.storageKey, "main");
      if (data.length === 0) { failed++; continue; }
      await storagePutPrivate(row.storageKey, data, row.mimeType, "private");
      const r: any = await q("UPDATE privateFiles SET storedIn = 'private' WHERE id = ? AND storedIn = 'main'", [row.id]);
      if (r?.affectedRows > 0) {
        moved++;
        await storageDeletePrivate(row.storageKey, "main").catch((e: any) =>
          console.warn("[Documentos] Trasladado, pero no se pudo quitar la copia anterior:", e?.name ?? e?.message)
        );
      }
    } catch (e: any) {
      failed++;
      console.warn(`[Documentos] No se pudo trasladar el archivo #${row.id}:`, e?.name ?? e?.message);
    }
  }
  if (moved || failed) console.log(`[Documentos] Trasladados al bucket privado: ${moved}; con error: ${failed}`);
  return { moved, failed };
}

/** ¿Alguna fila sigue apuntando a esta copia pública? */
async function publicKeyStillReferenced(key: string): Promise<boolean> {
  const like = `%${key.replace(/[\\%_]/g, (m) => "\\" + m)}`;
  const checks = [
    "SELECT 1 FROM professionals WHERE identityDocUrl LIKE ? OR licenseDocument LIKE ? OR profilePhoto LIKE ? OR certifications LIKE CONCAT(?, '%') LIMIT 1",
    "SELECT 1 FROM professionalClinics WHERE addressProofUrl LIKE ? OR sanitaryLicenseUrl LIKE ? OR photos LIKE CONCAT(?, '%') LIMIT 1",
    "SELECT 1 FROM users WHERE profileImage LIKE ? LIMIT 1",
  ];
  const params = [[like, like, like, like], [like, like, like], [like]];
  for (let i = 0; i < checks.length; i++) {
    const r = await q<any[]>(checks[i], params[i]);
    if (Array.isArray(r) && r.length > 0) return true;
  }
  return false;
}

export async function countLegacyPublicCopies(): Promise<number> {
  const r = await q<any[]>("SELECT COUNT(*) AS n FROM privateFiles WHERE legacyPublicKey IS NOT NULL");
  return Number(r?.[0]?.n ?? 0);
}

/**
 * Borra del almacenamiento público los originales de los documentos que ya
 * tienen copia privada. Es irreversible, por eso solo se ejecuta cuando un
 * administrador lo confirma en el panel.
 */
export async function purgeLegacyPublicCopies(): Promise<{ deleted: number; kept: number; failed: number }> {
  const rows = await q<any[]>("SELECT id, legacyPublicKey FROM privateFiles WHERE legacyPublicKey IS NOT NULL LIMIT 1000");
  let deleted = 0, kept = 0, failed = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    try {
      if (await publicKeyStillReferenced(row.legacyPublicKey)) { kept++; continue; }
      await storageDeletePublic(row.legacyPublicKey);
      await q("UPDATE privateFiles SET legacyPublicKey = NULL WHERE id = ?", [row.id]);
      deleted++;
    } catch (e: any) {
      failed++;
      console.warn("[Documentos] No se pudo borrar una copia pública:", e?.name ?? e?.message);
    }
  }
  return { deleted, kept, failed };
}
