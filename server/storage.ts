import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import type { Readable } from "node:stream";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { ENV } from './_core/env';

// Las versiones recientes del SDK añaden sumas de comprobación que no todos
// los servicios compatibles con S3 aceptan igual. Se calculan solo cuando la
// operación las exige, la opción más compatible.
const R2_COMPAT = {
  requestChecksumCalculation: "WHEN_REQUIRED",
  responseChecksumValidation: "WHEN_REQUIRED",
} as const;

function getR2Client(): S3Client {
  const accountId = ENV.r2AccountId;
  const accessKeyId = ENV.r2AccessKeyId;
  const secretAccessKey = ENV.r2SecretAccessKey;

  if (!accountId || !accessKeyId || !secretAccessKey) {
    throw new Error("R2 credentials missing: set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY");
  }

  return new S3Client({
    region: "auto",
    ...R2_COMPAT,
    endpoint: ENV.r2Endpoint || `https://${accountId}.r2.cloudflarestorage.com`,
    forcePathStyle: !!ENV.r2Endpoint,
    credentials: { accessKeyId, secretAccessKey },
  });
}

// ─── Almacenamiento público: el actual y, durante una mudanza, el nuevo ───────

export type PublicStore = { client: S3Client; bucket: string; publicUrl: string };

export function oldPublicStore(): PublicStore {
  return {
    client: getR2Client(),
    bucket: ENV.r2BucketName ?? "inteira-media",
    publicUrl: (ENV.r2PublicUrl ?? "").replace(/\/+$/, ""),
  };
}

/** El destino de la mudanza, o null si no están las cinco variables R2_NEW_*. */
export function newPublicStore(): PublicStore | null {
  const { r2NewAccountId: a, r2NewAccessKeyId: k, r2NewSecretAccessKey: s, r2NewBucketName: b, r2NewPublicUrl: u } = ENV;
  if (!(a && k && s && b && u)) return null;
  return {
    bucket: b,
    publicUrl: u.replace(/\/+$/, ""),
    client: new S3Client({
      region: "auto",
      ...R2_COMPAT,
      endpoint: ENV.r2Endpoint || `https://${a}.r2.cloudflarestorage.com`,
      forcePathStyle: !!ENV.r2Endpoint,
      credentials: { accessKeyId: k, secretAccessKey: s },
    }),
  };
}

// Tras "cambiar al almacenamiento nuevo" las subidas van al destino. El
// interruptor se guarda en la base y se carga al arrancar.
let switchedToNew = false;
export function setStorageSwitched(v: boolean): void { switchedToNew = v; }
export function isStorageSwitched(): boolean { return switchedToNew && !!newPublicStore(); }

function activePublicStore(): PublicStore {
  return (switchedToNew && newPublicStore()) || oldPublicStore();
}

export async function storagePut(
  relKey: string,
  data: Buffer | Uint8Array | string,
  contentType = "application/octet-stream"
): Promise<{ key: string; url: string }> {
  const { client, bucket, publicUrl } = activePublicStore();
  const body = typeof data === "string" ? Buffer.from(data, "base64") : data;

  await client.send(new PutObjectCommand({
    Bucket: bucket,
    Key: relKey,
    Body: body,
    ContentType: contentType,
  }));

  const url = publicUrl
    ? `${publicUrl}/${relKey}`
    : `https://${bucket}.r2.cloudflarestorage.com/${relKey}`;

  return { key: relKey, url };
}

export async function storageGet(relKey: string): Promise<{ key: string; url: string }> {
  const { client, bucket, publicUrl } = activePublicStore();

  if (publicUrl) {
    return { key: relKey, url: `${publicUrl}/${relKey}` };
  }

  const url = await getSignedUrl(client, new GetObjectCommand({ Bucket: bucket, Key: relKey }), { expiresIn: 3600 });
  return { key: relKey, url };
}

// ─── Archivos privados (documentos de identidad, comprobantes) ───────────────
// No tienen URL pública: solo el servidor los lee, y los entrega por
// /api/files/<token> después de comprobar quién los pide.

const publicBucket = () => ENV.r2BucketName ?? "inteira-media";

/** Dónde está guardado un archivo privado. */
export type PrivateLocation = "main" | "private";

/**
 * ¿Hay un bucket privado aparte? Puede estar en la misma cuenta (solo
 * R2_PRIVATE_BUCKET_NAME) o en otra (además, las tres R2_PRIVATE_* de acceso).
 */
function separatePrivateBucket(): { bucket: string; otherAccount: boolean } | null {
  const bucket = ENV.r2PrivateBucketName;
  if (!bucket) return null;
  const { r2PrivateAccountId: a, r2PrivateAccessKeyId: k, r2PrivateSecretAccessKey: s } = ENV;
  const algunas = !!(a || k || s);
  const todas = !!(a && k && s);
  if (algunas && !todas) {
    throw new Error(
      "Bucket privado en otra cuenta: faltan variables. Se necesitan R2_PRIVATE_ACCOUNT_ID, R2_PRIVATE_ACCESS_KEY_ID y R2_PRIVATE_SECRET_ACCESS_KEY juntas."
    );
  }
  if (!todas && bucket === publicBucket()) return null;
  return { bucket, otherAccount: todas };
}

/** Dónde se guardan ahora los archivos privados nuevos. */
export function currentPrivateLocation(): PrivateLocation {
  return separatePrivateBucket() ? "private" : "main";
}

function privateTarget(location: PrivateLocation): { client: S3Client; bucket: string } {
  if (location === "main") return { client: getR2Client(), bucket: publicBucket() };
  const sep = separatePrivateBucket();
  if (!sep) throw new Error("Este documento está en el bucket privado, pero R2_PRIVATE_BUCKET_NAME ya no está configurado.");
  if (!sep.otherAccount) return { client: getR2Client(), bucket: sep.bucket };
  return {
    bucket: sep.bucket,
    client: new S3Client({
      region: "auto",
      ...R2_COMPAT,
      endpoint: ENV.r2Endpoint || `https://${ENV.r2PrivateAccountId}.r2.cloudflarestorage.com`,
      forcePathStyle: !!ENV.r2Endpoint,
      credentials: { accessKeyId: ENV.r2PrivateAccessKeyId, secretAccessKey: ENV.r2PrivateSecretAccessKey },
    }),
  };
}

export async function storagePutPrivate(key: string, data: Buffer, contentType: string, location: PrivateLocation): Promise<void> {
  const { client, bucket } = privateTarget(location);
  await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: data, ContentType: contentType }));
}

export async function storageReadPrivate(key: string, location: PrivateLocation): Promise<{ body: Readable; contentLength?: number }> {
  const { client, bucket } = privateTarget(location);
  const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  return { body: out.Body as Readable, contentLength: out.ContentLength };
}

export async function storageReadPrivateBuffer(key: string, location: PrivateLocation): Promise<Buffer> {
  const { client, bucket } = privateTarget(location);
  const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  return Buffer.from(await (out.Body as any).transformToByteArray());
}

export async function storageDeletePrivate(key: string, location: PrivateLocation): Promise<void> {
  const { client, bucket } = privateTarget(location);
  await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
}

/** Clave dentro del bucket público a partir de su URL, o null si no es nuestra. */
export function publicKeyFromUrl(url: string | null | undefined): string | null {
  const base = (ENV.r2PublicUrl ?? "").replace(/\/+$/, "");
  if (!base || !url || !url.startsWith(base + "/")) return null;
  const key = url.slice(base.length + 1).split(/[?#]/)[0];
  try { return key ? decodeURIComponent(key) : null; } catch { return null; }
}

export async function storageReadPublic(key: string): Promise<{ data: Buffer; contentType: string }> {
  const out = await getR2Client().send(new GetObjectCommand({ Bucket: publicBucket(), Key: key }));
  const bytes = await (out.Body as any).transformToByteArray();
  return { data: Buffer.from(bytes), contentType: out.ContentType ?? "application/octet-stream" };
}

export async function storageDeletePublic(key: string): Promise<void> {
  await getR2Client().send(new DeleteObjectCommand({ Bucket: publicBucket(), Key: key }));
}

/**
 * Dirección pública de un archivo en el almacenamiento que esté en uso: el
 * actual o, tras la mudanza, el nuevo. Las imágenes fijas del sitio (logo,
 * carrusel, portada) se piden por /media/<ruta> y el servidor las manda aquí,
 * así ninguna dirección de bucket queda escrita en el código.
 */
export function publicMediaUrl(key: string): string | null {
  const { publicUrl } = activePublicStore();
  if (!publicUrl) return null;
  return `${publicUrl}/${key.split("/").map(encodeURIComponent).join("/")}`;
}
