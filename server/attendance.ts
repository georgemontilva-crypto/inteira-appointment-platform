// server/attendance.ts
// Decide si una cita realmente ocurrió, a partir de la presencia real en la
// sala de Daily. No basta con "entró": ambas partes tienen que haber coincidido
// dentro de la sala durante un mínimo de tiempo.

import { fetchRoomPresenceResult, parseParticipantId } from "./videocall";

/** Minutos que ambas partes deben coincidir para dar la cita por ocurrida. */
export const MIN_OVERLAP_MINUTES = 5;

export type AttendanceVerdict =
  | { outcome: "held"; overlapMinutes: number }
  | { outcome: "professional_absent" }
  | { outcome: "user_absent" }
  | { outcome: "inconclusive"; reason: string };

interface PresenceRow {
  role: "user" | "professional" | "unknown";
  joinedAt: Date;
  leftAt: Date | null;
}

/**
 * Minutos en que al menos un intervalo de cada rol se solapan.
 * Una sesión sin `leftAt` se considera abierta hasta `fallbackEnd`.
 */
export function computeOverlapMinutes(
  rows: PresenceRow[],
  fallbackEnd: Date
): number {
  const toRanges = (role: "user" | "professional") =>
    rows
      .filter((r) => r.role === role)
      .map((r) => ({
        start: r.joinedAt.getTime(),
        end: (r.leftAt ?? fallbackEnd).getTime(),
      }))
      .filter((r) => r.end > r.start);

  const userRanges = toRanges("user");
  const profRanges = toRanges("professional");
  if (userRanges.length === 0 || profRanges.length === 0) return 0;

  let totalMs = 0;
  for (const u of userRanges) {
    for (const p of profRanges) {
      const overlap = Math.min(u.end, p.end) - Math.max(u.start, p.start);
      if (overlap > 0) totalMs += overlap;
    }
  }
  return totalMs / 60000;
}

export type PresenceLoad = {
  rows: PresenceRow[];
  /**
   * true  = Daily respondió (su lista ya está combinada en `rows`)
   * false = se le preguntó y no respondió
   * null  = no hizo falta preguntarle
   */
  remoteOk: boolean | null;
};

/**
 * Lee la presencia guardada por los webhooks y la completa preguntándole a
 * Daily. Se le pregunta cuando falta alguno de los dos roles o cuando se pide
 * con `forceRemote` (al cierre, para tener las horas de salida reales aunque
 * los webhooks no estén configurados).
 */
export async function loadPresenceDetailed(
  client: any,
  appointmentId: number,
  roomName: string | null,
  opts: { forceRemote?: boolean } = {}
): Promise<PresenceLoad> {
  const exec = (sql: string, params: any[] = []) =>
    new Promise<any[]>((resolve) => {
      client.execute(sql, params, (err: any, results: any) => {
        if (err) {
          console.error("[Attendance] query error:", err?.message);
          resolve([]);
        } else resolve(Array.isArray(results) ? results : []);
      });
    });
  const toSql = (d: Date) => d.toISOString().slice(0, 19).replace("T", " ");

  const stored = await exec(
    "SELECT role, joinedAt, leftAt FROM callPresence WHERE appointmentId = ?",
    [appointmentId]
  );

  const rows: PresenceRow[] = stored.map((r: any) => ({
    role: r.role,
    joinedAt: new Date(r.joinedAt),
    leftAt: r.leftAt ? new Date(r.leftAt) : null,
  }));

  const haveBothRoles =
    rows.some((r) => r.role === "user") && rows.some((r) => r.role === "professional");

  if (!roomName || (haveBothRoles && !opts.forceRemote)) {
    return { rows, remoteOk: null };
  }

  // Reconciliación: puede haberse perdido un webhook (deploy, caída
  // momentánea) o no estar configurado. Se le pregunta a Daily directamente.
  const remote = await fetchRoomPresenceResult(roomName);
  if (!remote.ok) return { rows, remoteOk: false };

  let added = 0;
  for (const p of remote.participants) {
    const identity = parseParticipantId(p.userId);
    const role = identity?.role ?? "unknown";
    const known = rows.find(
      (r) => r.role === role && Math.abs(r.joinedAt.getTime() - p.joinedAt.getTime()) < 5000
    );
    if (known) {
      // Misma sesión: se queda con la hora de salida más completa.
      if (p.leftAt && (!known.leftAt || p.leftAt.getTime() > known.leftAt.getTime())) {
        known.leftAt = p.leftAt;
      }
    } else {
      rows.push({ role, joinedAt: p.joinedAt, leftAt: p.leftAt });
      added++;
    }
    await new Promise<void>((resolve) => {
      client.execute(
        `INSERT INTO callPresence
           (appointmentId, roomName, role, participantId, sessionId, joinedAt, leftAt, source)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'reconciliation')
         ON DUPLICATE KEY UPDATE leftAt = VALUES(leftAt)`,
        [
          appointmentId,
          roomName,
          role,
          p.userId ?? null,
          `recon-${appointmentId}-${p.userId ?? "anon"}-${p.joinedAt.getTime()}`,
          toSql(p.joinedAt),
          p.leftAt ? toSql(p.leftAt) : null,
        ],
        () => resolve()
      );
    });
  }
  if (added > 0) {
    console.log(`[Attendance] cita ${appointmentId}: reconciliadas ${added} sesiones desde Daily`);
  }

  return { rows, remoteOk: true };
}

/** Compatibilidad: solo las filas. */
export async function loadPresence(
  client: any,
  appointmentId: number,
  roomName: string | null
): Promise<PresenceRow[]> {
  return (await loadPresenceDetailed(client, appointmentId, roomName)).rows;
}

// ─── Decisión a los 10 minutos ───────────────────────────────────────────────

export type GraceVerdict =
  | { outcome: "both_present" }
  | { outcome: "professional_absent" }
  | { outcome: "user_absent" }
  | { outcome: "both_absent" }
  | { outcome: "needs_review"; reason: string }
  | { outcome: "retry"; reason: string };

/** Tras este tiempo sin respuesta de Daily ya no se reintenta: va a revisión. */
export const REMOTE_RETRY_WINDOW_MINUTES = 20;

/**
 * Decide, cumplido el plazo de conexión, quién se presentó: ambos, uno o
 * ninguno.
 *
 * Una ausencia solo se da por cierta —y solo entonces se cobra o se penaliza—
 * cuando no puede deberse a la plataforma:
 *   1. la cita tenía sala,
 *   2. Daily respondió y confirma que esa persona no estuvo en la sala, y
 *   3. esa persona tampoco pulsó "Entrar" en la app (si lo pulsó y Daily no
 *      la registró, algo falló en el camino: lo revisa una persona).
 * Si falta alguna de esas pruebas, la cita va a revisión sin mover dinero.
 */
export function decideGrace(input: {
  rows: PresenceRow[];
  remoteOk: boolean | null;
  hasRoom: boolean;
  userClickedJoin: boolean;
  professionalClickedJoin: boolean;
  /** Minutos transcurridos desde que venció el plazo de conexión. */
  minutesPastDeadline: number;
}): GraceVerdict {
  const profIn = input.rows.some((r) => r.role === "professional");
  const userIn = input.rows.some((r) => r.role === "user");
  if (profIn && userIn) return { outcome: "both_present" };

  if (!input.hasRoom) {
    return { outcome: "needs_review", reason: "la cita no tenía sala de video" };
  }
  if (input.rows.some((r) => r.role === "unknown")) {
    return { outcome: "needs_review", reason: "hubo participantes sin identificar en la sala" };
  }
  if (input.remoteOk !== true) {
    if (input.minutesPastDeadline < REMOTE_RETRY_WINDOW_MINUTES) {
      return { outcome: "retry", reason: "Daily no respondió; se reintenta" };
    }
    return { outcome: "needs_review", reason: "no se pudo confirmar la asistencia con Daily" };
  }
  if (!profIn && input.professionalClickedJoin) {
    return { outcome: "needs_review", reason: "el asesor pulsó Entrar pero Daily no registró su conexión" };
  }
  if (!userIn && input.userClickedJoin) {
    return { outcome: "needs_review", reason: "el cliente pulsó Entrar pero Daily no registró su conexión" };
  }

  if (!profIn && !userIn) return { outcome: "both_absent" };
  if (!profIn) return { outcome: "professional_absent" };
  return { outcome: "user_absent" };
}

export function decideAttendance(
  rows: PresenceRow[],
  fallbackEnd: Date
): AttendanceVerdict {
  const identified = rows.filter((r) => r.role !== "unknown");

  // Sin ningún dato no se asume nada: puede que el webhook no esté configurado
  // todavía, o que la sala se haya usado sin tokens de identidad.
  if (identified.length === 0) {
    return {
      outcome: "inconclusive",
      reason: rows.length > 0
        ? "hubo participantes pero ninguno identificado"
        : "sin registro de presencia",
    };
  }

  const profPresent = identified.some((r) => r.role === "professional");
  const userPresent = identified.some((r) => r.role === "user");

  if (!profPresent && !userPresent) {
    return { outcome: "inconclusive", reason: "sin roles reconocidos" };
  }
  if (!profPresent) return { outcome: "professional_absent" };
  if (!userPresent) return { outcome: "user_absent" };

  const overlapMinutes = computeOverlapMinutes(identified, fallbackEnd);
  if (overlapMinutes >= MIN_OVERLAP_MINUTES) {
    return { outcome: "held", overlapMinutes };
  }

  // Ambos entraron pero nunca coincidieron lo suficiente: no se castiga a
  // nadie automáticamente, lo revisa una persona.
  return {
    outcome: "inconclusive",
    reason: `ambos entraron pero solo coincidieron ${overlapMinutes.toFixed(1)} min`,
  };
}
