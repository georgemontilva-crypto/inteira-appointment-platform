/**
 * Reglas de negocio de citas: asistencia, cancelaciones, cargos y retiros.
 * Un solo lugar para los números, compartido por servidor y cliente.
 */

/** Minutos desde el inicio para conectarse; después la sesión se cierra. */
export const GRACE_MINUTES = 10;

/** Horas antes de la cita a partir de las cuales cancelar genera cargo. */
export const LATE_CANCEL_HOURS = 4;

/** Cargo al asesor por no presentarse o por cancelar tarde (MXN). */
export const PROFESSIONAL_PENALTY_MXN = 100;

/** Cargo al cliente por cancelar tarde (MXN); el resto se reintegra en créditos. */
export const CLIENT_LATE_CANCEL_FEE_MXN = 100;

/** Días de vigencia de los créditos reintegrados por estas reglas. */
export const REFUND_CREDIT_DAYS = 15;

/** Retiro mínimo del asesor (MXN). */
export const MIN_WITHDRAWAL_MXN = 500;

/** Día en que se puede solicitar el cobro: 1 = lunes (hora del centro de México). */
export const WITHDRAWAL_WEEKDAY = 1;

/** Desfase fijo del centro de México respecto a UTC, en minutos (sin horario de verano). */
export const MEXICO_UTC_OFFSET_MINUTES = -360;

/** Edad mínima para crear una cuenta. */
export const MIN_AGE_YEARS = 18;

export const SUPPORT_EMAIL = "soporte@inteira.mx";

/** ¿Hoy es día de cobro? Se evalúa en la hora del centro de México. */
export function isWithdrawalDay(now: Date = new Date()): boolean {
  const local = new Date(now.getTime() + MEXICO_UTC_OFFSET_MINUTES * 60_000);
  return local.getUTCDay() === WITHDRAWAL_WEEKDAY;
}

/** Edad cumplida a la fecha `now`, a partir de una fecha AAAA-MM-DD. */
export function ageFromBirthDate(birthDate: string, now: Date = new Date()): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(birthDate);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return null;
  let age = now.getUTCFullYear() - y;
  const beforeBirthday =
    now.getUTCMonth() < mo - 1 || (now.getUTCMonth() === mo - 1 && now.getUTCDate() < d);
  if (beforeBirthday) age -= 1;
  return age;
}
