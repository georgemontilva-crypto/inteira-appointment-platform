/**
 * Mudanza del almacenamiento público (fotos, banners, videos) a otro bucket,
 * que puede estar en otra cuenta de Cloudflare.
 *
 *  1. Copiar: lee cada archivo del bucket actual y lo escribe en el nuevo.
 *     No borra ni modifica nada del origen. Se puede repetir: lo ya copiado
 *     se salta.
 *  2. Cambiar: comprueba que el bucket nuevo se ve desde internet, manda las
 *     subidas nuevas al destino, copia lo que haya llegado entretanto y
 *     reescribe en la base las direcciones viejas por las nuevas.
 *
 * El bucket anterior queda intacto como respaldo.
 */
import { GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand } from "@aws-sdk/client-s3";
import * as db from "./db";
import { migrateLegacyDocuments } from "./privateFiles";
import { isStorageSwitched, newPublicStore, oldPublicStore, setStorageSwitched, type PublicStore } from "./storage";

const SWITCH_KEY = "storage_switched";
const CONCURRENCY = 4;

type Phase = "idle" | "copying" | "copied" | "switching" | "switched" | "error";
const state = {
  phase: "idle" as Phase,
  total: 0,
  copied: 0,
  skipped: 0,
  failed: 0,
  rewritten: 0,
  lastError: null as string | null,
  finishedAt: null as number | null,
};

async function q<T = any>(sql: string, params: any[] = []): Promise<T> {
  const inst = await db.getDb();
  if (!inst) throw new Error("DB no disponible");
  return new Promise<T>((resolve, reject) => {
    (inst as any).$client.execute(sql, params, (err: any, r: any) => (err ? reject(err) : resolve(r as T)));
  });
}

const BIG_BYTES = 20 * 1024 * 1024;
let colaGrandes: Promise<void> = Promise.resolve();
/** Espera su turno y devuelve la función que lo libera. */
function tomarTurnoGrande(): Promise<() => void> {
  let liberar!: () => void;
  const anterior = colaGrandes;
  colaGrandes = new Promise<void>((r) => { liberar = r; });
  return anterior.then(() => liberar);
}

const encodeKey = (key: string) => key.split("/").map(encodeURIComponent).join("/");

/** Carga el interruptor al arrancar. */
export async function loadStorageSwitch(): Promise<void> {
  const dest = newPublicStore();
  if (!dest) return;
  const rows = await q<any[]>("SELECT `value` FROM siteConfig WHERE `key` = ? LIMIT 1", [SWITCH_KEY]).catch(() => []);
  const guardado = Array.isArray(rows) ? rows[0]?.value : null;
  if (guardado && guardado === dest.publicUrl) {
    setStorageSwitched(true);
    state.phase = "switched";
    console.log("[Almacenamiento] Las subidas van al bucket nuevo.");
  }
}

export function getStorageMigrationStatus() {
  const dest = newPublicStore();
  return {
    configured: !!dest,
    switched: isStorageSwitched(),
    fromUrl: oldPublicStore().publicUrl,
    toUrl: dest?.publicUrl ?? null,
    ...state,
  };
}

/** Claves que no se copian: documentos privados y sus originales públicos. */
async function keysToSkip(): Promise<Set<string>> {
  const rows = await q<any[]>("SELECT legacyPublicKey FROM privateFiles WHERE legacyPublicKey IS NOT NULL").catch(() => []);
  return new Set((Array.isArray(rows) ? rows : []).map((r) => String(r.legacyPublicKey)));
}

async function listAll(store: PublicStore): Promise<Array<{ key: string; size: number }>> {
  const out: Array<{ key: string; size: number }> = [];
  let token: string | undefined;
  do {
    const page = await store.client.send(new ListObjectsV2Command({ Bucket: store.bucket, ContinuationToken: token, MaxKeys: 1000 }));
    for (const o of page.Contents ?? []) if (o.Key) out.push({ key: o.Key, size: Number(o.Size ?? 0) });
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return out;
}

async function copyOne(src: PublicStore, dst: PublicStore, key: string, size: number): Promise<"copied" | "skipped"> {
  try {
    const head = await dst.client.send(new HeadObjectCommand({ Bucket: dst.bucket, Key: key }));
    if (Number(head.ContentLength ?? -1) === size) return "skipped";
  } catch {
    // no existe en el destino: se copia
  }
  // Se lee completo y se escribe de una vez (igual que una subida normal):
  // enviar el archivo como flujo usa un formato que no todos los servicios
  // guardan bien. Los archivos grandes pasan de uno en uno para no llenar
  // la memoria del servidor.
  const grande = size > BIG_BYTES;
  const liberar = grande ? await tomarTurnoGrande() : null;
  try {
    const obj = await src.client.send(new GetObjectCommand({ Bucket: src.bucket, Key: key }));
    const data = Buffer.from(await (obj.Body as any).transformToByteArray());
    if (data.length !== size) throw new Error(`lectura incompleta (${data.length} de ${size} bytes)`);
    await dst.client.send(new PutObjectCommand({
      Bucket: dst.bucket,
      Key: key,
      Body: data,
      ContentType: obj.ContentType,
      CacheControl: obj.CacheControl,
    }));
    // Se confirma que el destino quedó con el mismo tamaño.
    const hecho = await dst.client.send(new HeadObjectCommand({ Bucket: dst.bucket, Key: key }));
    if (Number(hecho.ContentLength ?? -1) !== size) throw new Error("el archivo copiado no tiene el mismo tamaño");
  } finally {
    liberar?.();
  }
  return "copied";
}

async function copyPass(): Promise<string[]> {
  const src = oldPublicStore();
  const dst = newPublicStore();
  if (!dst) throw new Error("Faltan las variables R2_NEW_* del almacenamiento nuevo.");
  if (!src.publicUrl) throw new Error("Falta R2_PUBLIC_URL del almacenamiento actual.");
  if (src.publicUrl === dst.publicUrl) throw new Error("El almacenamiento nuevo tiene la misma dirección pública que el actual.");

  // Primero, los documentos de identidad que aún tengan enlace público pasan
  // a privado: así no se copian al bucket público nuevo.
  await migrateLegacyDocuments().catch((e: any) => console.warn("[Almacenamiento] documentos:", e?.message));
  const saltar = await keysToSkip();
  const todos = (await listAll(src)).filter((o) => !o.key.startsWith("private/") && !saltar.has(o.key));
  state.total = todos.length;
  state.copied = 0; state.skipped = 0; state.failed = 0; state.lastError = null;

  const presentes: string[] = [];
  let i = 0;
  const worker = async () => {
    while (i < todos.length) {
      const o = todos[i++];
      try {
        const r = await copyOne(src, dst, o.key, o.size);
        if (r === "copied") state.copied++; else state.skipped++;
        presentes.push(o.key);
      } catch (e: any) {
        state.failed++;
        state.lastError = `${o.key}: ${e?.name ?? e?.message ?? "error"}`;
        console.warn("[Almacenamiento] No se pudo copiar", o.key, e?.name ?? e?.message);
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return presentes;
}

export function startStorageCopy(): void {
  if (state.phase === "copying" || state.phase === "switching") return;
  if (isStorageSwitched()) throw new Error("La mudanza ya se completó.");
  state.phase = "copying";
  state.finishedAt = null;
  copyPass()
    .then(() => { state.phase = state.failed > 0 ? "error" : "copied"; })
    .catch((e: any) => { state.phase = "error"; state.lastError = e?.message ?? String(e); })
    .finally(() => { state.finishedAt = Date.now(); });
}

/** ¿El bucket nuevo se ve desde internet? Prueba con archivos ya copiados. */
async function checkPublicAccess(dst: PublicStore, keys: string[]): Promise<void> {
  const muestra = keys.slice(0, 3);
  if (muestra.length === 0) return;
  for (const key of muestra) {
    const url = `${dst.publicUrl}/${encodeKey(key)}`;
    let status = 0;
    try {
      const r = await fetch(url, { method: "GET", headers: { Range: "bytes=0-0" } });
      status = r.status;
    } catch {
      status = 0;
    }
    if (status !== 200 && status !== 206) {
      throw new Error(
        `El bucket nuevo no se puede abrir desde internet (${url} respondió ${status || "sin conexión"}). ` +
        "Revisa el acceso público o el dominio del bucket y la variable R2_NEW_PUBLIC_URL. No se cambió nada."
      );
    }
  }
}

async function rewriteUrls(from: string, to: string): Promise<number> {
  const cols = await q<any[]>(
    `SELECT c.TABLE_NAME AS t, c.COLUMN_NAME AS col, c.DATA_TYPE AS tipo
       FROM information_schema.COLUMNS c
       JOIN information_schema.TABLES tb ON tb.TABLE_SCHEMA = c.TABLE_SCHEMA AND tb.TABLE_NAME = c.TABLE_NAME
      WHERE c.TABLE_SCHEMA = DATABASE() AND tb.TABLE_TYPE = 'BASE TABLE'
        AND c.DATA_TYPE IN ('char','varchar','tinytext','text','mediumtext','longtext','json')`
  );
  const like = `%${from.replace(/[\\%_]/g, (m) => "\\" + m)}%`;
  let total = 0;
  for (const c of Array.isArray(cols) ? cols : []) {
    const t = "`" + String(c.t).replace(/`/g, "") + "`";
    const col = "`" + String(c.col).replace(/`/g, "") + "`";
    const esJson = String(c.tipo).toLowerCase() === "json";
    const sql = esJson
      ? `UPDATE ${t} SET ${col} = CAST(REPLACE(CAST(${col} AS CHAR), ?, ?) AS JSON) WHERE CAST(${col} AS CHAR) LIKE ?`
      : `UPDATE ${t} SET ${col} = REPLACE(${col}, ?, ?) WHERE ${col} LIKE ?`;
    try {
      const r: any = await q(sql, [from, to, like]);
      total += Number(r?.affectedRows ?? 0);
    } catch (e: any) {
      if (esJson) {
        // Una columna JSON que no se deja reescribir no detiene la mudanza.
        console.warn("[Almacenamiento] Columna JSON sin actualizar:", c.t, c.col, e?.message);
        continue;
      }
      state.lastError = `${c.t}.${c.col}: ${e?.message ?? "error"}`;
      console.warn("[Almacenamiento] No se pudo reescribir", c.t, c.col, e?.message);
      throw new Error(`No se pudieron actualizar las direcciones en ${c.t}.${c.col}. Vuelve a pulsar el botón para reintentar.`);
    }
  }
  return total;
}

export function startStorageSwitch(): void {
  if (state.phase === "copying" || state.phase === "switching") return;
  const dst = newPublicStore();
  if (!dst) throw new Error("Faltan las variables R2_NEW_* del almacenamiento nuevo.");
  const src = oldPublicStore();
  state.phase = "switching";
  state.finishedAt = null;
  (async () => {
    // 1. Todo copiado y visible antes de tocar nada.
    const presentes = await copyPass();
    if (state.failed > 0) throw new Error(`Quedaron ${state.failed} archivos sin copiar. Repite la copia antes de cambiar.`);
    await checkPublicAccess(dst, presentes);
    // 2. Las subidas nuevas van ya al destino.
    await q("INSERT INTO siteConfig (`key`, `value`) VALUES (?, ?) ON DUPLICATE KEY UPDATE `value` = VALUES(`value`)", [SWITCH_KEY, dst.publicUrl]);
    setStorageSwitched(true);
    // 3. Lo que se haya subido al origen mientras tanto.
    await copyPass();
    if (state.failed > 0) throw new Error(`Quedaron ${state.failed} archivos sin copiar. Vuelve a pulsar el botón para reintentar.`);
    // 4. Las direcciones guardadas pasan al dominio nuevo.
    state.rewritten = await rewriteUrls(src.publicUrl, dst.publicUrl);
    state.phase = "switched";
    console.log(`[Almacenamiento] Mudanza completa. Direcciones actualizadas: ${state.rewritten}`);
  })()
    .catch((e: any) => { state.phase = "error"; state.lastError = e?.message ?? String(e); })
    .finally(() => { state.finishedAt = Date.now(); });
}
