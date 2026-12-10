import { getDb } from "./db";

/**
 * Reparto único de la plataforma: 70% para el profesional, 30% para Inteira.
 * Se aplica al acreditar la ganancia, sobre el bruto de la sesión, sin importar
 * el tier ni si el precio fue individual o de miembro. El retiro sale completo:
 * NO se vuelve a descontar nada al retirar.
 */
export const PLATFORM_COMMISSION_RATE = 0.30;
export const PROFESSIONAL_SHARE_RATE = 1 - PLATFORM_COMMISSION_RATE;

/** @deprecated Se mantiene solo para código que aún lo importe. Todos los tiers usan 30%. */
export const PROFESSIONAL_COMMISSIONS: Record<"basic" | "pro", number> = {
  basic: PLATFORM_COMMISSION_RATE,
  pro:   PLATFORM_COMMISSION_RATE,
};

// Gross session amounts in MXN — individual (non-member) pricing
export const GROSS_AMOUNT_BASIC   = 350;
export const GROSS_AMOUNT_PREMIUM = 1500;

// Gross session amounts for member-priced sessions
export const GROSS_AMOUNT_BASIC_MEMBER   = 245;
export const GROSS_AMOUNT_PREMIUM_MEMBER = 1250;

// Fixed professional earning for member-priced sessions (no tier % applied)
export const PROFESSIONAL_EARNING_BASIC_MEMBER   = 147;
export const PROFESSIONAL_EARNING_PREMIUM_MEMBER = 750;

export async function creditProfessionalEarning(
  professionalId: number,
  appointmentId: number,
  tier: "basic" | "pro",
  sessionType: "basic" | "premium" = "basic",
  pricingType: "individual" | "member" = "individual"
): Promise<{ netAmount: number; commissionAmount: number }> {
  const db = await getDb();
  if (!db) throw new Error("DB not available");

  let grossAmount: number;
  let commissionAmount: number;
  let netAmount: number;
  let commissionRate: number;

  // Mismo reparto para todos: 70/30 sobre el bruto de la sesión.
  commissionRate = PLATFORM_COMMISSION_RATE;
  if (pricingType === "member") {
    grossAmount = sessionType === "premium" ? GROSS_AMOUNT_PREMIUM_MEMBER : GROSS_AMOUNT_BASIC_MEMBER;
  } else {
    grossAmount = sessionType === "premium" ? GROSS_AMOUNT_PREMIUM : GROSS_AMOUNT_BASIC;
  }
  commissionAmount = Math.round(grossAmount * commissionRate * 100) / 100;
  netAmount = Math.round((grossAmount - commissionAmount) * 100) / 100;

  const client = (db as any).$client;

  // La fila de ganancia es la llave de idempotencia (appointmentId es único):
  // solo si se insertó de verdad se acredita la wallet. Antes un segundo
  // llamado ignoraba el duplicado y volvía a sumar el saldo.
  const inserted = await new Promise<boolean>((resolve, reject) => {
    client.execute(
      `INSERT INTO professionalEarnings
         (professionalId, appointmentId, grossAmount, commissionRate, commissionAmount, netAmount, status)
       VALUES (?, ?, ?, ?, ?, ?, 'credited')`,
      [professionalId, appointmentId, grossAmount, commissionRate, commissionAmount, netAmount],
      (err: any, r: any) => {
        if (err) {
          if (/Duplicate/i.test(String(err?.message ?? err))) return resolve(false);
          return reject(err);
        }
        resolve(Number(r?.affectedRows ?? 0) > 0);
      }
    );
  });
  if (!inserted) {
    console.warn(`[wallet] cita ${appointmentId} ya tenía ganancia registrada; no se acredita de nuevo`);
    return { netAmount, commissionAmount };
  }

  await new Promise<void>((resolve, reject) => {
    client.execute(
      `INSERT INTO professionalWallet (professionalId, balance, pendingWithdrawal, totalEarned, totalWithdrawn)
       VALUES (?, ?, 0, ?, 0)
       ON DUPLICATE KEY UPDATE
         balance     = balance     + VALUES(balance),
         totalEarned = totalEarned + VALUES(totalEarned)`,
      [professionalId, netAmount, netAmount],
      (err: any) => { if (err) reject(err); else resolve(); }
    );
  });

  // Con saldo nuevo se cobran primero los cargos que estaban pendientes.
  const collected = await collectPendingPenalties(professionalId).catch((e: any) => {
    console.error("[wallet] collectPendingPenalties:", e?.message);
    return 0;
  });
  notifyIfWithdrawalAvailable(professionalId, netAmount - collected).catch(() => {});

  return { netAmount, commissionAmount };
}

/**
 * Avisa al asesor (correo + notificación) cuando su saldo alcanza el mínimo
 * de cobro. Solo al cruzar el umbral, no en cada ganancia.
 */
async function notifyIfWithdrawalAvailable(professionalId: number, added: number): Promise<void> {
  if (added <= 0) return;
  const db = await getDb();
  if (!db) return;
  const client = (db as any).$client;
  const { MIN_WITHDRAWAL_MXN } = await import("@shared/policies");
  const rows = await walletExec(
    client,
    `SELECT w.balance, w.pendingWithdrawal, u.id AS userId, u.email, u.name
       FROM professionalWallet w
       JOIN professionals p ON p.id = w.professionalId
       JOIN \`users\` u ON u.id = p.userId
      WHERE w.professionalId = ? LIMIT 1`,
    [professionalId]
  );
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row) return;
  const available = parseFloat(row.balance ?? "0") - parseFloat(row.pendingWithdrawal ?? "0");
  if (available < MIN_WITHDRAWAL_MXN || available - added >= MIN_WITHDRAWAL_MXN) return;

  const { createNotification } = await import("./notifications");
  const { sendWithdrawalAvailableEmail } = await import("./email");
  await createNotification({
    userId: row.userId,
    type: "info",
    title: "Tu saldo está disponible para solicitar un cobro",
    message: `Tu saldo disponible ya es de $${MIN_WITHDRAWAL_MXN} MXN o más. Puedes solicitar el cobro desde tu panel; la opción está disponible los lunes.`,
    link: "/panel-profesional#ganancias",
    audience: "professional",
  }).catch(() => {});
  if (row.email) {
    await sendWithdrawalAvailableEmail({ to: row.email, name: row.name ?? "Especialista", userId: row.userId }).catch(() => {});
  }
}

function walletExec(client: any, sql: string, params: any[] = []): Promise<any> {
  return new Promise<any>((resolve, reject) => {
    client.execute(sql, params, (err: any, results: any) => (err ? reject(err) : resolve(results)));
  });
}

/**
 * Registra un ingreso de la cita que NO pasa por el reparto 70/30:
 *  · `platform_only`: todo el precio queda a favor de Inteira (ninguno de los
 *    dos se presentó). El asesor recibe 0.
 *  · `fixed_to_professional`: monto fijo íntegro al asesor (los $100 del
 *    cliente que canceló tarde).
 * Idempotente por cita, igual que creditProfessionalEarning.
 */
export async function recordSpecialEarning(
  professionalId: number,
  appointmentId: number,
  kind: "platform_only" | "fixed_to_professional",
  amount: number
): Promise<{ netAmount: number; commissionAmount: number; inserted: boolean }> {
  const db = await getDb();
  if (!db) throw new Error("DB not available");
  const client = (db as any).$client;
  const netAmount = kind === "fixed_to_professional" ? amount : 0;
  const commissionAmount = kind === "platform_only" ? amount : 0;
  const commissionRate = kind === "platform_only" ? 1 : 0;

  let inserted = true;
  try {
    await walletExec(
      client,
      `INSERT INTO professionalEarnings
         (professionalId, appointmentId, grossAmount, commissionRate, commissionAmount, netAmount, status)
       VALUES (?, ?, ?, ?, ?, ?, 'credited')`,
      [professionalId, appointmentId, amount, commissionRate, commissionAmount, netAmount]
    );
  } catch (err: any) {
    if (!/Duplicate/i.test(String(err?.message ?? err))) throw err;
    inserted = false;
  }
  if (inserted && netAmount > 0) {
    await walletExec(
      client,
      `INSERT INTO professionalWallet (professionalId, balance, pendingWithdrawal, totalEarned, totalWithdrawn)
       VALUES (?, ?, 0, ?, 0)
       ON DUPLICATE KEY UPDATE
         balance     = balance     + VALUES(balance),
         totalEarned = totalEarned + VALUES(totalEarned)`,
      [professionalId, netAmount, netAmount]
    );
    await collectPendingPenalties(professionalId).catch(() => {});
  }
  return { netAmount, commissionAmount, inserted };
}

/**
 * Descuenta de la wallet hasta `amount`, sin tocar lo que está apartado en
 * una solicitud de retiro. Devuelve lo que realmente se descontó.
 */
async function takeFromWallet(client: any, professionalId: number, amount: number): Promise<number> {
  await walletExec(
    client,
    `INSERT IGNORE INTO professionalWallet (professionalId, balance, pendingWithdrawal, totalEarned, totalWithdrawn)
     VALUES (?, 0, 0, 0, 0)`,
    [professionalId]
  );
  // Dos intentos por si otro movimiento cambia el saldo entre leer y descontar.
  for (let attempt = 0; attempt < 2; attempt++) {
    const rows = await walletExec(
      client,
      "SELECT balance, pendingWithdrawal FROM professionalWallet WHERE professionalId = ? LIMIT 1",
      [professionalId]
    );
    const row = Array.isArray(rows) ? rows[0] : null;
    const available = Math.max(0, Math.floor(parseFloat(row?.balance ?? "0") - parseFloat(row?.pendingWithdrawal ?? "0")));
    const take = Math.min(available, amount);
    if (take <= 0) return 0;
    const r = await walletExec(
      client,
      `UPDATE professionalWallet SET balance = balance - ?
        WHERE professionalId = ? AND balance - pendingWithdrawal >= ?`,
      [take, professionalId, take]
    );
    if (Number(r?.affectedRows ?? 0) > 0) return take;
  }
  return 0;
}

export type PenaltyResult = {
  /** Monto total del cargo */
  amount: number;
  /** Lo que se descontó ahora de la wallet */
  charged: number;
  /** Lo que quedó como pago pendiente */
  pending: number;
  /** false si la cita ya tenía este cargo (no se cobró dos veces) */
  created: boolean;
};

/**
 * Cargo al asesor (no presentarse, cancelar tarde). Descuenta primero el saldo
 * disponible; lo que falte queda como pago pendiente y se cobra solo de sus
 * siguientes ganancias. Un solo cargo por cita y tipo.
 */
export async function chargeProfessionalPenalty(
  professionalId: number,
  amount: number,
  opts: { appointmentId?: number | null; penaltyType?: string; reason?: string } = {}
): Promise<PenaltyResult> {
  const db = await getDb();
  if (!db) return { amount, charged: 0, pending: amount, created: false };
  const client = (db as any).$client;
  const penaltyType = opts.penaltyType ?? "late";

  if (opts.appointmentId) {
    const prev = await walletExec(
      client,
      "SELECT amount, collectedAmount FROM professionalPenalties WHERE appointmentId = ? AND penaltyType = ? LIMIT 1",
      [opts.appointmentId, penaltyType]
    );
    if (Array.isArray(prev) && prev[0]) {
      const a = Number(prev[0].amount), c = Number(prev[0].collectedAmount ?? 0);
      return { amount: a, charged: c, pending: Math.max(0, a - c), created: false };
    }
  }

  const ins = await walletExec(
    client,
    `INSERT INTO professionalPenalties (professionalId, appointmentId, amount, penaltyType, reason, status, collectedAmount)
     VALUES (?, ?, ?, ?, ?, 'pending', 0)`,
    [professionalId, opts.appointmentId ?? null, amount, penaltyType, (opts.reason ?? "").slice(0, 255) || null]
  );
  const penaltyId = Number(ins?.insertId ?? 0);

  const charged = await takeFromWallet(client, professionalId, amount);
  if (charged > 0) {
    await walletExec(
      client,
      `UPDATE professionalPenalties
          SET collectedAmount = ?, status = IF(? >= amount, 'collected', 'pending')
        WHERE id = ?`,
      [charged, charged, penaltyId]
    );
  }
  return { amount, charged, pending: amount - charged, created: true };
}

/** Cobra, del saldo disponible, los cargos que quedaron pendientes (los más viejos primero). */
export async function collectPendingPenalties(professionalId: number): Promise<number> {
  const db = await getDb();
  if (!db) return 0;
  const client = (db as any).$client;
  const rows = await walletExec(
    client,
    `SELECT id, amount, collectedAmount FROM professionalPenalties
      WHERE professionalId = ? AND status = 'pending' AND collectedAmount < amount
      ORDER BY id ASC`,
    [professionalId]
  );
  let total = 0;
  for (const p of Array.isArray(rows) ? rows : []) {
    const owed = Number(p.amount) - Number(p.collectedAmount ?? 0);
    if (owed <= 0) continue;
    const took = await takeFromWallet(client, professionalId, owed);
    if (took <= 0) break;
    await walletExec(
      client,
      `UPDATE professionalPenalties
          SET status = IF(collectedAmount + ? >= amount, 'collected', 'pending'),
              collectedAmount = collectedAmount + ?
        WHERE id = ?`,
      [took, took, p.id]
    );
    total += took;
  }
  return total;
}

/** Total que el asesor debe por cargos aún no cobrados. */
export async function getPendingPenaltyTotal(professionalId: number): Promise<number> {
  const db = await getDb();
  if (!db) return 0;
  const rows = await walletExec(
    (db as any).$client,
    `SELECT COALESCE(SUM(amount - collectedAmount), 0) AS owed FROM professionalPenalties
      WHERE professionalId = ? AND status = 'pending'`,
    [professionalId]
  ).catch(() => []);
  return Number((Array.isArray(rows) ? rows[0]?.owed : 0) ?? 0);
}

/** Cargos del asesor (para su historial y para el admin). */
export async function getProfessionalPenalties(professionalId: number) {
  const db = await getDb();
  if (!db) return [];
  const rows = await walletExec(
    (db as any).$client,
    `SELECT pp.id, pp.appointmentId, pp.amount, pp.collectedAmount, pp.penaltyType, pp.reason, pp.status, pp.createdAt,
            a.appointmentDate
       FROM professionalPenalties pp
       LEFT JOIN appointments a ON a.id = pp.appointmentId
      WHERE pp.professionalId = ?
      ORDER BY pp.createdAt DESC LIMIT 100`,
    [professionalId]
  ).catch(() => []);
  return Array.isArray(rows) ? rows : [];
}

export async function getProfessionalWallet(professionalId: number) {
  const db = await getDb();
  if (!db) return null;
  const client = (db as any).$client;

  const exec = (sql: string, params: any[] = []) =>
    new Promise<any>((resolve, reject) => {
      client.execute(sql, params, (err: any, results: any) => {
        if (err) reject(err); else resolve(results);
      });
    });

  // Ensure a wallet row always exists — create with zeros if missing
  await exec(
    `INSERT IGNORE INTO professionalWallet (professionalId, balance, pendingWithdrawal, totalEarned, totalWithdrawn)
     VALUES (?, 0, 0, 0, 0)`,
    [professionalId]
  );

  const rows = await exec(
    "SELECT * FROM professionalWallet WHERE professionalId = ? LIMIT 1",
    [professionalId]
  );
  return Array.isArray(rows) ? rows[0] ?? null : null;
}

export async function getProfessionalEarningsHistory(professionalId: number) {
  const db = await getDb();
  if (!db) return [];
  const client = (db as any).$client;
  return new Promise<any[]>((resolve) => {
    client.execute(
      `SELECT pe.*, a.appointmentDate, a.status AS appointmentStatus, a.attendanceOutcome, a.modality
       FROM professionalEarnings pe
       LEFT JOIN appointments a ON pe.appointmentId = a.id
       WHERE pe.professionalId = ?
       ORDER BY pe.createdAt DESC
       LIMIT 50`,
      [professionalId],
      (err: any, results: any) => {
        if (err) { console.error("[wallet] earningsHistory error:", err?.message); resolve([]); }
        else resolve(Array.isArray(results) ? results : []);
      }
    );
  });
}

export async function getProfessionalWithdrawals(professionalId: number) {
  const db = await getDb();
  if (!db) return [];
  const client = (db as any).$client;
  return new Promise<any[]>((resolve) => {
    client.execute(
      `SELECT * FROM withdrawalRequests WHERE professionalId = ? ORDER BY createdAt DESC`,
      [professionalId],
      (err: any, results: any) => {
        if (err) { console.error("[wallet] withdrawals error:", err?.message); resolve([]); }
        else resolve(Array.isArray(results) ? results : []);
      }
    );
  });
}

export async function createWithdrawalRequest(
  professionalId: number,
  amount: number,
  clabe: string | null,
  paymentMethod?: string,
  paymentDetails?: string,
  notes?: string,
): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("DB not available");
  const client = (db as any).$client;

  // Insert the withdrawal request
  await new Promise<void>((resolve, reject) => {
    client.execute(
      `INSERT INTO withdrawalRequests (professionalId, amount, clabe, paymentMethod, paymentDetails, notes, status, requestedAt)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', NOW())`,
      [professionalId, amount, clabe ?? null, paymentMethod ?? null, paymentDetails ?? null, notes ?? null],
      (err: any) => { if (err) reject(err); else resolve(); }
    );
  });

  // Reflect the pending amount in the wallet so the UI can show it
  await new Promise<void>((resolve, reject) => {
    client.execute(
      `UPDATE professionalWallet SET pendingWithdrawal = pendingWithdrawal + ? WHERE professionalId = ?`,
      [amount, professionalId],
      (err: any) => { if (err) reject(err); else resolve(); }
    );
  });
}

export async function approveWithdrawalRequest(withdrawalId: number, paymentProof?: string): Promise<{ professionalId: number; amount: number }> {
  const db = await getDb();
  if (!db) throw new Error("DB not available");
  const client = (db as any).$client;

  const exec = (sql: string, params: any[] = []) =>
    new Promise<any>((resolve, reject) => {
      client.execute(sql, params, (err: any, results: any) => {
        if (err) reject(err); else resolve(results);
      });
    });

  // Read row before opening transaction
  const row = await exec(
    "SELECT id, professionalId, amount, status FROM withdrawalRequests WHERE id = ? LIMIT 1",
    [withdrawalId]
  ).then((r: any) => (Array.isArray(r) ? r[0] ?? null : null));

  if (!row) throw new Error("Withdrawal request not found");
  if (row.status !== "pending") throw new Error(`Withdrawal already ${row.status}`);

  const amount = parseFloat(row.amount);

  // Guard against concurrent approval: only update if still pending
  const updateResult = await exec(
    `UPDATE withdrawalRequests SET status='paid', processedAt=NOW(), updatedAt=NOW()${paymentProof ? ", paymentProof=?" : ""} WHERE id=? AND status='pending'`,
    paymentProof ? [paymentProof, withdrawalId] : [withdrawalId]
  );
  if ((updateResult as any)?.affectedRows === 0) {
    throw new Error("Withdrawal already processed by another request");
  }

  // El saldo pudo bajar desde que se pidió el retiro (una penalización, por
  // ejemplo). Antes se descontaba "hasta cero" y el retiro quedaba pagado por
  // el importe completo: Inteira pagaba de más. Ahora solo se descuenta si el
  // saldo alcanza; si no, la solicitud vuelve a quedar pendiente.
  const debito = await exec(
    `UPDATE professionalWallet
     SET balance = balance - ?,
         totalWithdrawn = totalWithdrawn + ?,
         pendingWithdrawal = 0
     WHERE professionalId = ? AND balance >= ?`,
    [amount, amount, row.professionalId, amount]
  );
  if ((debito as any)?.affectedRows === 0) {
    await exec(
      "UPDATE withdrawalRequests SET status='pending', processedAt=NULL, updatedAt=NOW() WHERE id=? AND status='paid'",
      [withdrawalId]
    );
    const w = await exec("SELECT balance FROM professionalWallet WHERE professionalId = ? LIMIT 1", [row.professionalId])
      .then((r: any) => (Array.isArray(r) ? r[0] ?? null : null));
    const saldo = parseFloat(w?.balance ?? "0");
    throw new Error(
      `El saldo del asesor ($${saldo.toFixed(2)} MXN) ya no cubre este retiro de $${amount.toFixed(2)} MXN. No lo pagues: recházalo para que pida uno nuevo por su saldo actual.`
    );
  }

  return { professionalId: row.professionalId, amount };
}

export async function rejectWithdrawalRequest(
  withdrawalId: number,
  adminNote?: string
): Promise<{ professionalId: number; amount: number }> {
  const db = await getDb();
  if (!db) throw new Error("DB not available");
  const client = (db as any).$client;

  const exec = (sql: string, params: any[] = []) =>
    new Promise<any>((resolve, reject) => {
      client.execute(sql, params, (err: any, results: any) => {
        if (err) reject(err); else resolve(results);
      });
    });

  // Read row before opening transaction
  const row = await exec(
    "SELECT id, professionalId, amount, status FROM withdrawalRequests WHERE id = ? LIMIT 1",
    [withdrawalId]
  ).then((r: any) => (Array.isArray(r) ? r[0] ?? null : null));

  if (!row) throw new Error("Withdrawal request not found");
  if (row.status !== "pending") throw new Error(`Withdrawal already ${row.status}`);

  const amount = parseFloat(row.amount);

  // Guard against concurrent rejection/approval: only update if still pending
  const updateResult = await exec(
    "UPDATE withdrawalRequests SET status='rejected', processedAt=NOW(), updatedAt=NOW(), notes=COALESCE(CONCAT(COALESCE(notes,''), ?), notes) WHERE id=? AND status='pending'",
    [adminNote ? `\n[Admin] ${adminNote}` : "", withdrawalId]
  );
  if ((updateResult as any)?.affectedRows === 0) {
    throw new Error("Withdrawal already processed by another request");
  }

  // Wallet balance is NOT touched — the money never left.
  // Clear the pending amount since the request is no longer active.
  await exec(
    `UPDATE professionalWallet SET pendingWithdrawal = GREATEST(0, pendingWithdrawal - ?) WHERE professionalId = ?`,
    [amount, row.professionalId]
  );

  return { professionalId: row.professionalId, amount };
}
