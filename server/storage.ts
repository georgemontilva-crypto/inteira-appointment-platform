import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import type { Readable } from "node:stream";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { ENV } from './_core/env';

function getR2Client(): S3Client {
  const accountId = ENV.r2AccountId;
  const accessKeyId = ENV.r2AccessKeyId;
  const secretAccessKey = ENV.r2SecretAccessKey;

  if (!accountId || !accessKeyId || !secretAccessKey) {
    throw new Error("R2 credentials missing: set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY");
  }

  return new S3Client({
    region: "auto",
    endpoint: ENV.r2Endpoint || `https://${accountId}.r2.cloudflarestorage.com`,
    forcePathStyle: !!ENV.r2Endpoint,
    credentials: { accessKeyId, secretAccessKey },
  });
}

export async function storagePut(
  relKey: string,
  data: Buffer | Uint8Array | string,
  contentType = "application/octet-stream"
): Promise<{ key: string; url: string }> {
  const client = getR2Client();
  const bucket = ENV.r2BucketName ?? "inteira-media";
  const publicUrl = ENV.r2PublicUrl;

  const body = typeof data === "string" ? Buffer.from(data, "base64") : data;

  await client.send(new PutObjectCommand({
    Bucket: bucket,
    Key: relKey,
    Body: body,
    ContentType: contentType,
  }));

  const url = publicUrl
    ? `${publicUrl.replace(/\/+$/, "")}/${relKey}`
    : `https://${bucket}.r2.cloudflarestorage.com/${relKey}`;

  return { key: relKey, url };
}

export async function storageGet(relKey: string): Promise<{ key: string; url: string }> {
  const client = getR2Client();
  const bucket = ENV.r2BucketName ?? "inteira-media";
  const publicUrl = ENV.r2PublicUrl;

  if (publicUrl) {
    return { key: relKey, url: `${publicUrl.replace(/\/+$/, "")}/${relKey}` };
  }

  const url = await getSignedUrl(client, new GetObjectCommand({ Bucket: bucket, Key: relKey }), { expiresIn: 3600 });
  return { key: relKey, url };
}

// ─── Archivos privados (documentos de identidad, comprobantes) ───────────────
// No tienen URL pública: solo el servidor los lee, y los entrega por
// /api/files/<token> después de comprobar quién los pide.

const publicBucket = () => ENV.r2BucketName ?? "inteira-media";
const privateBucket = () => ENV.r2PrivateBucketName || publicBucket();

export async function storagePutPrivate(key: string, data: Buffer, contentType: string): Promise<void> {
  await getR2Client().send(new PutObjectCommand({
    Bucket: privateBucket(),
    Key: key,
    Body: data,
    ContentType: contentType,
  }));
}

export async function storageReadPrivate(key: string): Promise<{ body: Readable; contentLength?: number }> {
  const out = await getR2Client().send(new GetObjectCommand({ Bucket: privateBucket(), Key: key }));
  return { body: out.Body as Readable, contentLength: out.ContentLength };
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
