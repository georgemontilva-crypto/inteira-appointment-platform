export const ENV = {
  appId: process.env.VITE_APP_ID ?? "",
  cookieSecret: process.env.JWT_SECRET ?? "",
  databaseUrl: process.env.DATABASE_URL ?? "",
  oAuthServerUrl: process.env.OAUTH_SERVER_URL ?? "",
  ownerOpenId: process.env.OWNER_OPEN_ID ?? "",
  isProduction: process.env.NODE_ENV === "production",
  forgeApiUrl: process.env.BUILT_IN_FORGE_API_URL ?? "",
  forgeApiKey: process.env.BUILT_IN_FORGE_API_KEY ?? "",
  r2AccountId: process.env.R2_ACCOUNT_ID ?? "",
  r2AccessKeyId: process.env.R2_ACCESS_KEY_ID ?? "",
  r2SecretAccessKey: process.env.R2_SECRET_ACCESS_KEY ?? "",
  r2BucketName: process.env.R2_BUCKET_NAME ?? "inteira-media",
  r2PublicUrl: process.env.R2_PUBLIC_URL ?? "",
  // Dirección del sitio para enlaces e imágenes en los correos.
  appUrl: (process.env.APP_URL ?? "https://inteira.app").replace(/\/+$/, ""),
  // Bucket SIN acceso público para documentos de identidad y comprobantes.
  // Si no se define, se usa el mismo bucket con claves que nunca salen del servidor.
  r2PrivateBucketName: process.env.R2_PRIVATE_BUCKET_NAME ?? "",
  // Opcionales: si el bucket privado vive en OTRA cuenta de Cloudflare, sus
  // propias credenciales. Si faltan, se usan las de la cuenta principal.
  r2PrivateAccountId: process.env.R2_PRIVATE_ACCOUNT_ID ?? "",
  r2PrivateAccessKeyId: process.env.R2_PRIVATE_ACCESS_KEY_ID ?? "",
  r2PrivateSecretAccessKey: process.env.R2_PRIVATE_SECRET_ACCESS_KEY ?? "",
  // Mudanza del almacenamiento público a otro bucket o cuenta. Se definen las
  // cinco juntas; la copia y el cambio se lanzan desde el panel de admin.
  r2NewAccountId: process.env.R2_NEW_ACCOUNT_ID ?? "",
  r2NewAccessKeyId: process.env.R2_NEW_ACCESS_KEY_ID ?? "",
  r2NewSecretAccessKey: process.env.R2_NEW_SECRET_ACCESS_KEY ?? "",
  r2NewBucketName: process.env.R2_NEW_BUCKET_NAME ?? "",
  r2NewPublicUrl: process.env.R2_NEW_PUBLIC_URL ?? "",
  // Solo para pruebas locales con un servidor compatible con S3.
  r2Endpoint: process.env.R2_ENDPOINT ?? "",
  resendApiKey: process.env.RESEND_API_KEY ?? "",
  fromEmail: process.env.FROM_EMAIL ?? "Inteira <noreply@inteira.mx>",
};
