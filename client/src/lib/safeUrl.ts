/**
 * Enlaces que vienen de usuarios (documentos, mapas, banners, certificados).
 * Solo se permiten direcciones web, correo y rutas internas: un enlace
 * "javascript:…" ejecutaría código en la sesión de quien lo pulse.
 */
export function safeHref(url: string | null | undefined): string | undefined {
  if (!url) return undefined;
  const u = String(url).trim();
  if (/^https?:\/\//i.test(u) || /^mailto:/i.test(u) || /^\/(?!\/)/.test(u)) return u;
  return undefined;
}
