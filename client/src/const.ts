export { COOKIE_NAME, ONE_YEAR_MS } from "@shared/const";

/**
 * Genera la URL de la página de login.
 * Redirige a /login que muestra el botón de Google OAuth.
 */
export const getLoginUrl = (returnTo?: string) => {
  if (typeof window === "undefined") return "/login";
  // Se conserva el hash: varios correos apuntan a secciones como
  // /panel-profesional#ganancias, y sin el hash la persona cae en el panel
  // general y parece que el link del correo no funcionó.
  const target = returnTo ?? window.location.pathname + window.location.hash;
  // Solo redirigir a rutas internas seguras
  const safeReturn =
    target.startsWith("/") && !target.startsWith("/login") ? target : "/dashboard";
  if (safeReturn === "/dashboard") return "/login";
  return `/login?returnTo=${encodeURIComponent(safeReturn)}`;
};

/**
 * Devuelve el destino solo si es una ruta interna del sitio; si no, cadena
 * vacía. El destino tras iniciar sesión llega en la dirección (?returnTo=…) y
 * lo puede escribir cualquiera: sin este filtro un enlace podía mandar a otro
 * sitio o ejecutar código ("javascript:…") con la sesión de la persona.
 */
export function safeInternalPath(target: string | null | undefined): string {
  if (!target) return "";
  if (!target.startsWith("/") || target.startsWith("//") || target.includes("\\")) return "";
  try {
    const url = new URL(target, window.location.origin);
    if (url.origin !== window.location.origin) return "";
    return url.pathname + url.search + url.hash;
  } catch {
    return "";
  }
}
