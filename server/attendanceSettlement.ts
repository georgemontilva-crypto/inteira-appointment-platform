// server/attendanceSettlement.ts
// Aplica el resultado de asistencia de una cita online: mueve el dinero,
// cierra la sala y avisa a las dos partes. Lo usan el cron, los reportes
// manuales (cliente / asesor) y la revisión del admin, para que una misma
// regla no tenga tres implementaciones distintas.
//
//   ambos presentes   → la sesión sigue; al terminar se liquida 70/30
//   asesor ausente    → 100% reintegrado al cliente (15 días) + cargo de $100 al asesor
//   cliente ausente   → se cobra como cita realizada: 70% asesor, 30% Inteira
//   ambos ausentes    → se respetan las dos penalizaciones: el cliente pierde
//                        sus créditos, el asesor paga $100 y no cobra nada;
//                        todo queda a favor de Inteira
//   sin pruebas claras→ revisión manual, sin mover dinero

import {
  GRACE_MINUTES,
  PROFESSIONAL_PENALTY_MXN,
  REFUND_CREDIT_DAYS,
} from "@shared/policies";
import {
  MIN_OVERLAP_MINUTES,
  computeOverlapMinutes,
  decideAttendance,
  decideGrace,
  loadPresenceDetailed,
} from "./attendance";

export type FinalOutcome =
  | "held"
  | "professional_absent"
  | "user_absent"
  | "both_absent"
  | "needs_review"
  | "refund";

export type SettlementRow = {
  id: number;
  userId: number;
  professionalId: number;
  appointmentDate: Date | string;
  durationMinutes: number | null;
  status: string;
  videoCallId: string | null;
  userJoinedAt: Date | string | null;
  professionalJoinedAt: Date | string | null;
  timezoneOffset: number | null;
  attendanceOutcome: string | null;
  tier: string | null;
  profUserId: number;
  userEmail: string | null;
  userName: string | null;
  profEmail: string | null;
  profName: string | null;
};

export const SETTLEMENT_SELECT = `
  SELECT a.id, a.userId, a.professionalId, a.appointmentDate, a.durationMinutes, a.status,
         a.videoCallId, a.userJoinedAt, a.professionalJoinedAt, a.timezoneOffset, a.attendanceOutcome,
         p.tier, p.userId AS profUserId,
         u.email AS userEmail, u.name AS userName,
         pu.email AS profEmail, pu.name AS profName
    FROM appointments a
    JOIN professionals p ON p.id = a.professionalId
    JOIN \`users\` u ON u.id = a.userId
    JOIN \`users\` pu ON pu.id = p.userId`;

const OPEN_STATUSES = "('scheduled', 'in_progress', 'pending_review')";

function exec(client: any, sql: string, params: any[] = []): Promise<any> {
  return new Promise<any>((resolve, reject) => {
    client.execute(sql, params, (err: any, results: any) => (err ? reject(err) : resolve(results)));
  });
}

async function getClient(): Promise<any | null> {
  const { getDb } = await import("./db");
  const db = await getDb();
  return db ? (db as any).$client : null;
}

export async function loadSettlementRow(appointmentId: number): Promise<SettlementRow | null> {
  const client = await getClient();
  if (!client) return null;
  const rows = await exec(client, `${SETTLEMENT_SELECT} WHERE a.id = ? LIMIT 1`, [appointmentId]);
  return Array.isArray(rows) && rows[0] ? (rows[0] as SettlementRow) : null;
}

/**
 * Toma la cita para un resultado. Solo un proceso puede hacerlo: si otro ya
 * la tomó (cron en paralelo, doble clic), `affectedRows` es 0 y no se mueve
 * dinero. `from` es el estado de asistencia del que se parte.
 */
async function claim(
  client: any,
  appointmentId: number,
  from: null | "needs_review" | "both_present",
  set: { outcome: string; note?: string | null; status?: string; extraSql?: string; extraParams?: any[] }
): Promise<boolean> {
  const fromSql = from === null ? "attendanceOutcome IS NULL" : "attendanceOutcome = ?";
  const params: any[] = [set.outcome, set.note ? set.note.slice(0, 255) : null];
  let sql = `UPDATE appointments
                SET attendanceOutcome = ?, attendanceDecidedAt = NOW(), attendanceNote = ?, updatedAt = NOW()`;
  if (set.status) { sql += ", status = ?"; params.push(set.status); }
  if (set.extraSql) { sql += `, ${set.extraSql}`; params.push(...(set.extraParams ?? [])); }
  sql += ` WHERE id = ? AND ${fromSql} AND status IN ${OPEN_STATUSES}`;
  params.push(appointmentId);
  if (from !== null) params.push(from);
  const r = await exec(client, sql, params);
  return Number(r?.affectedRows ?? 0) > 0;
}

async function closeRoom(row: SettlementRow): Promise<void> {
  if (!row.videoCallId) return;
  const { deleteVideoCallRoom } = await import("./videocall");
  await deleteVideoCallRoom(row.videoCallId).catch(() => {});
}

function base(row: SettlementRow, who: "user" | "professional") {
  return {
    to: (who === "user" ? row.userEmail : row.profEmail) ?? "",
    name: (who === "user" ? row.userName : row.profName) ?? (who === "user" ? "Usuario" : "Especialista"),
    appointmentId: row.id,
    userId: who === "user" ? row.userId : row.profUserId,
    appointmentDate: new Date(row.appointmentDate),
    timezoneOffsetMinutes: row.timezoneOffset ?? -360,
  };
}

function fechaCorta(row: SettlementRow): string {
  const local = new Date(new Date(row.appointmentDate).getTime() + (row.timezoneOffset ?? -360) * 60000);
  const fecha = local.toLocaleDateString("es-MX", { day: "numeric", month: "long", timeZone: "UTC" });
  const hora = local.toLocaleTimeString("es-MX", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" });
  return `${fecha} a las ${hora}`;
}

function quiet<T>(p: Promise<T>): void {
  p.catch((e: any) => console.error("[Asistencia] aviso:", e?.message));
}

/** Cargo de $100 al asesor + aviso de pendiente si no alcanzó el saldo. */
async function penalizeProfessional(row: SettlementRow, reason: string) {
  const { chargeProfessionalPenalty } = await import("./professionalWallet");
  const { createNotification } = await import("./notifications");
  const penalty = await chargeProfessionalPenalty(row.professionalId, PROFESSIONAL_PENALTY_MXN, {
    appointmentId: row.id,
    penaltyType: "no_show",
    reason,
  });
  if (penalty.created && penalty.pending > 0) {
    const { sendPendingChargeNotice } = await import("./email");
    if (row.profEmail) quiet(sendPendingChargeNotice({ ...base(row, "professional"), pending: penalty.pending, reason }));
    quiet(createNotification({
      userId: row.profUserId,
      type: "warning",
      title: "Pago pendiente",
      message: `No había saldo suficiente en tu wallet. Tienes un pago pendiente de $${penalty.pending} MXN por la cita del ${fechaCorta(row)} (${reason}). Se descontará de tus próximas ganancias.`,
      link: "/panel-profesional#ganancias",
      audience: "professional",
    }));
  }
  return penalty;
}

// ─── Resultados ──────────────────────────────────────────────────────────────

async function applyProfessionalAbsent(client: any, row: SettlementRow, from: null | "needs_review", note?: string) {
  const ok = await claim(client, row.id, from, {
    outcome: "professional_absent",
    note,
    status: "canceled",
    extraSql: "canceledBy = 'professional', canceledAt = NOW(), cancellationReason = ?, penaltyAmount = ?, penaltyType = 'no_show'",
    extraParams: ["El profesional no se presentó a la sesión", PROFESSIONAL_PENALTY_MXN],
  });
  if (!ok) return false;

  const { refundCreditsWithExpiry } = await import("./credits");
  const { createNotification } = await import("./notifications");
  const email = await import("./email");

  const refund = await refundCreditsWithExpiry(row.userId, row.id, {
    days: REFUND_CREDIT_DAYS,
    note: "el profesional no se presentó",
  });
  const penalty = await penalizeProfessional(row, "no te conectaste a la cita");
  await closeRoom(row);

  if (row.userEmail) quiet(email.sendProfessionalNoShowToClient({ ...base(row, "user"), refunded: refund.refunded, expiresAt: refund.expiresAt }));
  if (row.profEmail) quiet(email.sendProfessionalNoShowToProfessional({
    ...base(row, "professional"), clientName: row.userName ?? "tu cliente", charged: penalty.charged, pending: penalty.pending,
  }));
  quiet(createNotification({
    userId: row.userId,
    type: "refund",
    title: "💰 Créditos reintegrados",
    message: `El profesional no se conectó a tu cita del ${fechaCorta(row)}. Reintegramos ${refund.refunded} créditos a tu cuenta; puedes usarlos durante ${REFUND_CREDIT_DAYS} días.`,
    link: "/wallet",
    audience: "user",
  }));
  quiet(createNotification({
    userId: row.profUserId,
    type: "no_show",
    title: "⚠️ No te conectaste a una cita",
    message: `Registramos que no te conectaste a la cita con ${row.userName ?? "tu cliente"} del ${fechaCorta(row)}. Se descontaron $${PROFESSIONAL_PENALTY_MXN} MXN de tu wallet.${penalty.pending > 0 ? ` Quedó un pago pendiente de $${penalty.pending} MXN.` : ""} Si consideras que hubo un error, contáctanos.`,
    link: "/panel-profesional#ganancias",
    audience: "professional",
  }));
  console.log(`[Asistencia] cita ${row.id}: asesor ausente → reintegro ${refund.refunded}, cargo ${penalty.charged} (+${penalty.pending} pendiente)`);
  return true;
}

async function applyUserAbsent(client: any, row: SettlementRow, from: null | "needs_review", note?: string) {
  const ok = await claim(client, row.id, from, { outcome: "user_absent", note, status: "no-show" });
  if (!ok) return false;

  const { confirmCredits, getAppointmentBilling } = await import("./credits");
  const { creditProfessionalEarning } = await import("./professionalWallet");
  const { createNotification } = await import("./notifications");
  const email = await import("./email");

  const billing = await getAppointmentBilling(row.id);
  await confirmCredits(row.id);
  const { netAmount } = await creditProfessionalEarning(
    row.professionalId, row.id, (row.tier ?? "basic") as "basic" | "pro",
    billing.sessionType, billing.pricingType
  );
  await closeRoom(row);

  if (row.userEmail) quiet(email.sendClientNoShowToClient(base(row, "user")));
  if (row.profEmail) quiet(email.sendClientNoShowToProfessional({ ...base(row, "professional"), clientName: row.userName ?? "Tu cliente" }));
  quiet(createNotification({
    userId: row.userId,
    type: "no_show",
    title: "⚠️ No registramos tu conexión",
    message: `No registramos tu conexión a la cita del ${fechaCorta(row)}. La sesión se cerró y se aplicó la política de no-show. Si consideras que hubo un error, contáctanos.`,
    link: "/citas",
    audience: "user",
  }));
  quiet(createNotification({
    userId: row.profUserId,
    type: "new_earning",
    title: "Tu cliente no se conectó",
    message: `${row.userName ?? "Tu cliente"} no se conectó a la cita del ${fechaCorta(row)}. La sesión se cerró y el pago se procesó conforme a la política de no-show: se acreditaron $${netAmount} MXN a tu wallet.`,
    link: "/panel-profesional#ganancias",
    audience: "professional",
  }));
  console.log(`[Asistencia] cita ${row.id}: cliente ausente → asesor recibe ${netAmount}`);
  return true;
}

async function applyBothAbsent(client: any, row: SettlementRow, from: null | "needs_review", note?: string) {
  const ok = await claim(client, row.id, from, {
    outcome: "both_absent",
    note,
    status: "no-show",
    extraSql: "penaltyAmount = ?, penaltyType = 'no_show'",
    extraParams: [PROFESSIONAL_PENALTY_MXN],
  });
  if (!ok) return false;

  const { confirmCredits, getAppointmentBilling } = await import("./credits");
  const { recordSpecialEarning } = await import("./professionalWallet");
  const { createNotification } = await import("./notifications");
  const email = await import("./email");

  // Cliente: política de no-show, sus créditos se consumen.
  const billing = await getAppointmentBilling(row.id);
  await confirmCredits(row.id);
  // Asesor: no cobra; el precio completo queda registrado a favor de Inteira.
  await recordSpecialEarning(row.professionalId, row.id, "platform_only", billing.credits);
  // Asesor: además paga su penalización por no presentarse.
  const penalty = await penalizeProfessional(row, "no te conectaste a la cita");
  await closeRoom(row);

  if (row.userEmail) quiet(email.sendClientNoShowToClient(base(row, "user")));
  if (row.profEmail) quiet(email.sendProfessionalNoShowToProfessional({
    ...base(row, "professional"), clientName: row.userName ?? "tu cliente",
    charged: penalty.charged, pending: penalty.pending, bothAbsent: true,
  }));
  quiet(createNotification({
    userId: row.userId,
    type: "no_show",
    title: "⚠️ No registramos tu conexión",
    message: `No registramos tu conexión a la cita del ${fechaCorta(row)}. La sesión se cerró y se aplicó la política de no-show. Si consideras que hubo un error, contáctanos.`,
    link: "/citas",
    audience: "user",
  }));
  quiet(createNotification({
    userId: row.profUserId,
    type: "no_show",
    title: "⚠️ No te conectaste a una cita",
    message: `Registramos que no te conectaste a la cita con ${row.userName ?? "tu cliente"} del ${fechaCorta(row)}. Se descontaron $${PROFESSIONAL_PENALTY_MXN} MXN de tu wallet.${penalty.pending > 0 ? ` Quedó un pago pendiente de $${penalty.pending} MXN.` : ""} Tu cliente tampoco se conectó; la sesión no generó pago.`,
    link: "/panel-profesional#ganancias",
    audience: "professional",
  }));
  console.log(`[Asistencia] cita ${row.id}: ambos ausentes → ${billing.credits} + cargo ${PROFESSIONAL_PENALTY_MXN} a favor de Inteira`);
  return true;
}

async function applyNeedsReview(client: any, row: SettlementRow, from: null | "both_present", reason: string) {
  const ok = await claim(client, row.id, from, { outcome: "needs_review", note: reason, status: "pending_review" });
  if (ok) console.warn(`[Asistencia] cita ${row.id} a revisión manual: ${reason}`);
  return ok;
}

/** La sesión ocurrió: se cierra, se consumen los créditos y se paga 70/30. */
async function applyHeld(client: any, row: SettlementRow, from: null | "needs_review" | "both_present", note?: string) {
  const ok = await claim(client, row.id, from, { outcome: "held", note });
  if (!ok) return false;

  // Si el cliente ya salió y la cita espera su reseña, ese flujo (reseña o
  // cierre automático a las 8 h) es el que paga. No se paga aquí también.
  // Venir de la revisión del admin sí liquida de una vez.
  if (row.status === "pending_review" && from !== "needs_review") return true;

  const r = await exec(
    client,
    `UPDATE appointments SET status = 'completed', updatedAt = NOW() WHERE id = ? AND status IN ${OPEN_STATUSES}`,
    [row.id]
  );
  if (Number(r?.affectedRows ?? 0) === 0) return true;

  const { confirmCredits, getAppointmentBilling } = await import("./credits");
  const { creditProfessionalEarning } = await import("./professionalWallet");
  const { createNotification } = await import("./notifications");
  const billing = await getAppointmentBilling(row.id);
  await confirmCredits(row.id);
  const { netAmount } = await creditProfessionalEarning(
    row.professionalId, row.id, (row.tier ?? "basic") as "basic" | "pro",
    billing.sessionType, billing.pricingType
  );
  quiet(createNotification({
    userId: row.profUserId,
    type: "new_earning",
    title: "Asesoría completada",
    message: `Se acreditaron $${netAmount} MXN a tu wallet por la cita del ${fechaCorta(row)}.`,
    link: "/panel-profesional#ganancias",
    audience: "professional",
  }));
  console.log(`[Asistencia] cita ${row.id}: realizada → asesor recibe ${netAmount}`);
  return true;
}

/** Falla de la plataforma (decisión del admin): reembolso completo, sin cargos. */
async function applyPlatformRefund(client: any, row: SettlementRow, note?: string) {
  const ok = await claim(client, row.id, "needs_review", {
    outcome: "refund",
    note,
    status: "canceled",
    extraSql: "canceledBy = 'admin', canceledAt = NOW(), cancellationReason = ?",
    extraParams: [note?.trim() || "Sesión no realizada por un problema de la plataforma"],
  });
  if (!ok) return false;
  const { refundCredits } = await import("./credits");
  const { createNotification } = await import("./notifications");
  const refunded = await refundCredits(row.userId, row.id, "sesión no realizada");
  await closeRoom(row);
  quiet(createNotification({
    userId: row.userId,
    type: "refund",
    title: "💰 Créditos devueltos",
    message: `Revisamos tu cita del ${fechaCorta(row)} y te devolvimos ${refunded} créditos.`,
    link: "/wallet",
    audience: "user",
  }));
  return true;
}

// ─── Evaluación ──────────────────────────────────────────────────────────────

/**
 * Revisión a los 10 minutos del inicio: quién se conectó. Devuelve el
 * resultado aplicado, "retry" si hay que volver a intentar en un minuto, o
 * null si la cita ya no estaba pendiente de evaluar.
 */
export async function evaluateGrace(row: SettlementRow, now: Date = new Date()): Promise<string | null> {
  const client = await getClient();
  if (!client) return null;
  if (row.attendanceOutcome) return null;

  const deadline = new Date(new Date(row.appointmentDate).getTime() + GRACE_MINUTES * 60000);
  if (now.getTime() < deadline.getTime()) return null;

  const presence = await loadPresenceDetailed(client, row.id, row.videoCallId ?? null);
  const hasPresence = (role: string) => presence.rows.some((r) => r.role === role);
  const verdict = decideGrace({
    rows: presence.rows,
    remoteOk: presence.remoteOk,
    hasRoom: Boolean(row.videoCallId),
    // "Pulsó Entrar" = la app registró la llegada pero no hay sesión en Daily.
    userClickedJoin: Boolean(row.userJoinedAt) && !hasPresence("user"),
    professionalClickedJoin: Boolean(row.professionalJoinedAt) && !hasPresence("professional"),
    minutesPastDeadline: (now.getTime() - deadline.getTime()) / 60000,
  });

  switch (verdict.outcome) {
    case "retry":
      return "retry";
    case "both_present": {
      const ok = await claim(client, row.id, null, { outcome: "both_present" });
      return ok ? "both_present" : null;
    }
    case "professional_absent":
      return (await applyProfessionalAbsent(client, row, null)) ? "professional_absent" : null;
    case "user_absent":
      return (await applyUserAbsent(client, row, null)) ? "user_absent" : null;
    case "both_absent":
      return (await applyBothAbsent(client, row, null)) ? "both_absent" : null;
    case "needs_review":
      return (await applyNeedsReview(client, row, null, verdict.reason)) ? "needs_review" : null;
  }
}

/**
 * Cierre de una cita a la que ambos se conectaron: si coincidieron el mínimo
 * de minutos se da por realizada; si no, la revisa una persona.
 */
export async function evaluateEnd(row: SettlementRow): Promise<string | null> {
  const client = await getClient();
  if (!client) return null;
  if (row.attendanceOutcome !== "both_present") return null;

  const sessionEnd = new Date(new Date(row.appointmentDate).getTime() + (row.durationMinutes ?? 60) * 60000);
  const presence = await loadPresenceDetailed(client, row.id, row.videoCallId ?? null, { forceRemote: true });
  const identified = presence.rows.filter((r) => r.role !== "unknown");
  const overlap = computeOverlapMinutes(identified, sessionEnd);

  if (overlap >= MIN_OVERLAP_MINUTES) {
    return (await applyHeld(client, row, "both_present", `coincidieron ${overlap.toFixed(1)} min`)) ? "held" : null;
  }
  const reason = `ambos entraron pero solo coincidieron ${overlap.toFixed(1)} min`;
  return (await applyNeedsReview(client, row, "both_present", reason)) ? "needs_review" : null;
}

/**
 * Citas antiguas sin evaluar (anteriores a estas reglas o que el servidor no
 * alcanzó a revisar a tiempo). Nunca se penaliza en automático a destiempo:
 * solo se da por realizada con prueba clara; todo lo demás va a revisión.
 */
export async function evaluateLegacy(row: SettlementRow): Promise<string | null> {
  const client = await getClient();
  if (!client) return null;
  if (row.attendanceOutcome) return null;
  const sessionEnd = new Date(new Date(row.appointmentDate).getTime() + (row.durationMinutes ?? 60) * 60000);
  const presence = await loadPresenceDetailed(client, row.id, row.videoCallId ?? null, { forceRemote: true });
  const verdict = decideAttendance(presence.rows, sessionEnd);
  if (verdict.outcome === "held") {
    return (await applyHeld(client, row, null, `coincidieron ${verdict.overlapMinutes.toFixed(1)} min`)) ? "held" : null;
  }
  const reason =
    verdict.outcome === "inconclusive" ? verdict.reason
    : verdict.outcome === "professional_absent" ? "sin registro del asesor (cita antigua)"
    : "sin registro del cliente (cita antigua)";
  return (await applyNeedsReview(client, row, null, reason)) ? "needs_review" : null;
}

/** Decisión del admin sobre una cita en revisión. */
export async function resolveReview(
  row: SettlementRow,
  decision: "held" | "professional_absent" | "user_absent" | "both_absent" | "refund",
  note?: string
): Promise<boolean> {
  const client = await getClient();
  if (!client) return false;
  const tag = `Resuelto por el admin${note?.trim() ? `: ${note.trim()}` : ""}`;
  switch (decision) {
    case "held": return applyHeld(client, row, "needs_review", tag);
    case "professional_absent": return applyProfessionalAbsent(client, row, "needs_review", tag);
    case "user_absent": return applyUserAbsent(client, row, "needs_review", tag);
    case "both_absent": return applyBothAbsent(client, row, "needs_review", tag);
    case "refund": return applyPlatformRefund(client, row, note);
  }
}
