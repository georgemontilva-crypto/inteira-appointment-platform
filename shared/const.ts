export const COOKIE_NAME = "app_session_id";
export const ONE_YEAR_MS = 1000 * 60 * 60 * 24 * 365;
/** Duración de una sesión. Se renueva sola mientras la cuenta se use. */
export const SESSION_MS = 1000 * 60 * 60 * 24 * 30;
/** Pasado este tiempo desde que se emitió, la sesión se reemite al usarse. */
export const SESSION_RENEW_AFTER_MS = 1000 * 60 * 60 * 24;
export const AXIOS_TIMEOUT_MS = 30_000;
export const UNAUTHED_ERR_MSG = 'Please login (10001)';
export const NOT_ADMIN_ERR_MSG = 'You do not have required permission (10002)';
