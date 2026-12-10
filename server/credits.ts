/**
 * credits.ts — Inteira Credit Wallet Engine
 *
 * Business rules:
 * - Each purchase (plan or individual session) creates a CreditBatch with expiresAt = now + 60 days.
 * - Consumption is FIFO: oldest non-expired batch first.
 * - Credits are RESERVED on booking, CONFIRMED on review/no-show, REFUNDED on cancellation.
 * - Credit value: 1 MXN = 1 credit.
 *   · Sesión Básica   = 350 credits
 *   · Sesión Premium  = 1,500 credits
 *   · Plan Básico     = 980 credits / month
 *   · Plan Pro        = 2,500 credits / month
 */

import { getDb } from "./db";

// ─── Constants ────────────────────────────────────────────────────────────────

export const CREDIT_COSTS = {
  individual_basic:   350,
  individual_premium: 1500,
  plan_basic:         980,
  plan_pro:           2500,
  // Discounted session cost for users with an active plan membership
  member_basic:       245,
  member_premium:     1250,
} as const;

export type CreditSource = keyof typeof CREDIT_COSTS;

/** Nombre que ve la persona en su historial, en vez del identificador interno. */
const SOURCE_NAMES: Record<string, string> = {
  individual_basic: "Sesión Básica",
  individual_premium: "Sesión Premium",
  plan_basic: "Plan Básico",
  plan_pro: "Plan Pro",
  member_basic: "Sesión Básica",
  member_premium: "Sesión Premium",
};

const SIXTY_DAYS_MS = 60 * 24 * 60 * 60 * 1000;

function expiresAt60(): Date {
  return new Date(Date.now() + SIXTY_DAYS_MS);
}

function toMysqlDatetime(d: Date): string {
  return d.toISOString().slice(0, 19).replace("T", " ");
}

// ─── Core Functions ───────────────────────────────────────────────────────────

/**
 * Get the total available credit balance for a user.
 * Available = SUM(remaining - reservedAmount) for active non-expired batches.
 */
export async function getUserCreditBalance(userId: number): Promise<number> {
  const db = await getDb();
  if (!db) return 0;
  const client = (db as any).$client;

  const rows = await new Promise<any[]>((resolve, reject) => {
    client.execute(
      `SELECT COALESCE(SUM(GREATEST(0, remaining - reservedAmount)), 0) AS balance
       FROM creditBatches
       WHERE userId = ? AND remaining > 0 AND expiredEarly = 0 AND expiresAt > NOW()`,
      [userId],
      (err: any, results: any) => {
        if (err) reject(err);
        else resolve(Array.isArray(results) ? results : []);
      }
    );
  });

  return Number(rows[0]?.balance ?? 0);
}

/**
 * Get all active credit batches for a user, ordered oldest first (FIFO).
 */
export async function getActiveBatches(userId: number) {
  const db = await getDb();
  if (!db) return [];
  const client = (db as any).$client;

  return new Promise<any[]>((resolve, reject) => {
    client.execute(
      `SELECT * FROM creditBatches
       WHERE userId = ? AND remaining > 0 AND expiredEarly = 0 AND expiresAt > NOW()
       ORDER BY expiresAt ASC`,
      [userId],
      (err: any, results: any) => {
        if (err) reject(err);
        else resolve(Array.isArray(results) ? results : []);
      }
    );
  });
}

/**
 * Get all batches for a user (including expired/consumed), for wallet history.
 */
export async function getAllBatches(userId: number) {
  const db = await getDb();
  if (!db) return [];
  const client = (db as any).$client;

  return new Promise<any[]>((resolve, reject) => {
    client.execute(
      `SELECT * FROM creditBatches WHERE userId = ? ORDER BY createdAt ASC`,
      [userId],
      (err: any, results: any) => {
        if (err) reject(err);
        else resolve(Array.isArray(results) ? results : []);
      }
    );
  });
}

/**
 * Add a new credit batch for a user (called on plan purchase or individual session purchase).
 * Returns the created batch id.
 */
export async function addCreditBatch(
  userId: number,
  source: CreditSource,
  customAmount?: number,
  /**
   * Sesión de Stripe que paga este lote. Es la llave de idempotencia de una
   * compra: si ya existe un lote con esa sesión, no se crea otro y se devuelve
   * el existente.
   */
  stripeSessionId?: string | null
): Promise<number> {
  const amount = customAmount ?? CREDIT_COSTS[source];
  const expires = expiresAt60();
  const expiresStr = toMysqlDatetime(expires);

  const db = await getDb();
  if (!db) throw new Error("Database unavailable");
  const client = (db as any).$client;

  if (stripeSessionId) {
    const previo = await new Promise<any[]>((resolve, reject) => {
      client.execute(
        "SELECT id FROM creditBatches WHERE stripeSessionId = ? LIMIT 1",
        [stripeSessionId],
        (err: any, r: any) => (err ? reject(err) : resolve(Array.isArray(r) ? r : []))
      );
    });
    if (previo[0]) return Number(previo[0].id);
  }

  const batchId = await new Promise<number>((resolve, reject) => {
    client.execute(
      `INSERT INTO creditBatches (userId, amount, remaining, reservedAmount, source, expiresAt, expiredEarly, stripeSessionId)
       VALUES (?, ?, ?, 0, ?, ?, 0, ?)`,
      [userId, amount, amount, source, expiresStr, stripeSessionId ?? null],
      (err: any, result: any) => {
        if (err) reject(err);
        else resolve(Number(result?.insertId ?? 0));
      }
    );
  }).catch(async (err: any) => {
    // Dos procesos acreditando la misma sesión a la vez: el índice único
    // deja pasar solo a uno; el otro devuelve el lote ya creado.
    if (stripeSessionId && /Duplicate entry/i.test(err?.message ?? "")) {
      const existente = await new Promise<any[]>((resolve) => {
        client.execute(
          "SELECT id FROM creditBatches WHERE stripeSessionId = ? LIMIT 1",
          [stripeSessionId],
          (_e: any, r: any) => resolve(Array.isArray(r) ? r : [])
        );
      });
      if (existente[0]) return -Number(existente[0].id);
    }
    throw err;
  });
  // Un id negativo significa "ya existía": no se registra otra compra.
  if (batchId < 0) return -batchId;

  await new Promise<void>((resolve, reject) => {
    client.execute(
      `INSERT INTO creditTransactions (userId, batchId, delta, reason, description)
       VALUES (?, ?, ?, 'purchase', ?)`,
      [userId, batchId, amount, `Compra: ${SOURCE_NAMES[source] ?? "créditos"} (${amount} créditos, vigentes hasta el ${expires.toLocaleDateString("es-MX", { day: "numeric", month: "long", year: "numeric", timeZone: "America/Mexico_City" })})`],
      (err: any) => { if (err) reject(err); else resolve(); }
    );
  });

  return batchId;
}

/**
 * Consume credits using FIFO policy (legacy — use reserveCredits for new bookings).
 * Returns true if successful, false if insufficient balance.
 */
export async function consumeCredits(
  userId: number,
  amount: number,
  reason: "consume" | "refund",
  appointmentId?: number,
  description?: string
): Promise<{ success: boolean; consumed: number; insufficient?: boolean }> {
  const db = await getDb();
  if (!db) return { success: false, consumed: 0, insufficient: false };
  const client = (db as any).$client;

  const balance = await getUserCreditBalance(userId);
  if (balance < amount) {
    return { success: false, consumed: 0, insufficient: true };
  }

  const batches = await getActiveBatches(userId);
  let remaining = amount;

  for (const batch of batches) {
    if (remaining <= 0) break;
    const available = batch.remaining - (batch.reservedAmount ?? 0);
    const toConsume = Math.min(available, remaining);
    if (toConsume <= 0) continue;

    await new Promise<void>((resolve, reject) => {
      client.execute(
        `UPDATE creditBatches SET remaining = remaining - ? WHERE id = ?`,
        [toConsume, batch.id],
        (err: any) => { if (err) reject(err); else resolve(); }
      );
    });

    await new Promise<void>((resolve, reject) => {
      client.execute(
        `INSERT INTO creditTransactions (userId, batchId, delta, reason, appointmentId, description)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [userId, batch.id, -toConsume, reason, appointmentId ?? null, description ?? `Consumo de ${toConsume} créditos`],
        (err: any) => { if (err) reject(err); else resolve(); }
      );
    });

    remaining -= toConsume;
  }

  return { success: true, consumed: amount - remaining };
}

/**
 * Reserve credits (FIFO) — increments reservedAmount without decrementing remaining.
 * Call confirmCredits() to finalize or refundCredits() to undo.
 */
export async function reserveCredits(
  userId: number,
  amount: number,
  appointmentId: number,
  description?: string
): Promise<{ success: boolean; reserved: number; insufficient?: boolean }> {
  console.log("[reserveCredits] userId:", userId, "amount:", amount, "appointmentId:", appointmentId);
  const db = await getDb();
  if (!db) return { success: false, reserved: 0, insufficient: false };
  const client = (db as any).$client;

  const balance = await getUserCreditBalance(userId);
  console.log("[reserveCredits] balance:", balance, "needed:", amount);
  if (balance < amount) {
    console.log("[reserveCredits] insufficient balance, aborting");
    return { success: false, reserved: 0, insufficient: true };
  }

  const batches = await new Promise<any[]>((resolve, reject) => {
    client.execute(
      `SELECT * FROM creditBatches
       WHERE userId = ? AND (remaining - reservedAmount) > 0 AND expiredEarly = 0 AND expiresAt > NOW()
       ORDER BY expiresAt ASC`,
      [userId],
      (err: any, results: any) => {
        if (err) reject(err);
        else resolve(Array.isArray(results) ? results : []);
      }
    );
  });
  console.log("[reserveCredits] batches found:", batches.length);

  let toReserve = amount;

  for (const batch of batches) {
    if (toReserve <= 0) break;
    const available = batch.remaining - (batch.reservedAmount ?? 0);
    const reserveFromBatch = Math.min(available, toReserve);
    if (reserveFromBatch <= 0) continue;

    await new Promise<void>((resolve, reject) => {
      client.execute(
        `UPDATE creditBatches SET reservedAmount = reservedAmount + ? WHERE id = ?`,
        [reserveFromBatch, batch.id],
        (err: any) => {
          if (err) reject(err);
          else {
            console.log("[reserveCredits] batch updated:", batch.id, "reservedAmount +", reserveFromBatch);
            resolve();
          }
        }
      );
    });

    await new Promise<void>((resolve, reject) => {
      client.execute(
        `INSERT INTO creditTransactions (userId, batchId, delta, reason, appointmentId, description)
         VALUES (?, ?, ?, 'reserved', ?, ?)`,
        [userId, batch.id, -reserveFromBatch, appointmentId, description ?? `Reserva de ${reserveFromBatch} créditos`],
        (err: any) => { if (err) reject(err); else resolve(); }
      );
    });

    toReserve -= reserveFromBatch;
  }

  console.log("[reserveCredits] done, total reserved:", amount - toReserve);
  return { success: true, reserved: amount - toReserve };
}

/**
 * Confirm reserved credits — converts 'reserved' transactions to 'consumed'
 * and decrements remaining + reservedAmount from batches.
 * No BEGIN/COMMIT — TiDB serverless does not support explicit transactions via this client.
 * Idempotent: guard via WHERE reason='reserved' on the UPDATE.
 */
export async function confirmCredits(appointmentId: number): Promise<void> {
  const db = await getDb();
  if (!db) return;
  const client = (db as any).$client;

  const exec = (sql: string, params: any[] = []) =>
    new Promise<any>((resolve, reject) => {
      client.execute(sql, params, (err: any, results: any) => {
        if (err) reject(err); else resolve(results);
      });
    });

  // Idempotency guard: if no reserved transactions exist, already confirmed (or never reserved)
  const reservedTxs: any[] = await exec(
    `SELECT * FROM creditTransactions WHERE reason = 'reserved' AND appointmentId = ?`,
    [appointmentId]
  ).then((r: any) => (Array.isArray(r) ? r : []));

  if (reservedTxs.length === 0) return;

  for (const tx of reservedTxs) {
    const toConsume = Math.abs(tx.delta);

    // WHERE reason='reserved' is the DB-level idempotency guard:
    // a concurrent call that already flipped this row to 'consumed' will get affectedRows=0
    const result = await exec(
      `UPDATE creditTransactions SET reason = 'consumed' WHERE id = ? AND reason = 'reserved'`,
      [tx.id]
    );
    if ((result as any)?.affectedRows === 0) {
      console.warn(`[confirmCredits] tx ${tx.id} already consumed — skipping batch update`);
      continue;
    }

    await exec(
      `UPDATE creditBatches
       SET remaining = remaining - ?, reservedAmount = GREATEST(0, reservedAmount - ?)
       WHERE id = ?`,
      [toConsume, toConsume, tx.batchId]
    );
  }
}

/**
 * Refund reserved credits — releases the reservation without consuming.
 * Decrements reservedAmount and inserts a positive 'refund' transaction.
 * No BEGIN/COMMIT — TiDB serverless does not support explicit transactions via this client.
 * Idempotent: guard via WHERE reason='reserved' on the UPDATE.
 */
export async function refundCredits(
  userId: number,
  appointmentId: number,
  note?: string
): Promise<number> {
  const db = await getDb();
  if (!db) return 0;
  const client = (db as any).$client;

  const exec = (sql: string, params: any[] = []) =>
    new Promise<any>((resolve, reject) => {
      client.execute(sql, params, (err: any, results: any) => {
        if (err) reject(err); else resolve(results);
      });
    });

  // Refund both states:
  //  · 'reserved' — never charged, just release the hold.
  //  · 'consumed' — already charged (user clicked "Unirse", or cron confirmed it).
  //    This is the case that used to silently no-op, so a professional no-show
  //    after the user joined produced NO refund row in the wallet history.
  const txs: any[] = await exec(
    `SELECT * FROM creditTransactions
     WHERE reason IN ('reserved', 'consumed') AND appointmentId = ?`,
    [appointmentId]
  ).then((r: any) => (Array.isArray(r) ? r : []));

  if (txs.length === 0) {
    console.warn(`[refundCredits] nothing to refund for appointment ${appointmentId}`);
    return 0;
  }

  const label = note ?? `cita #${appointmentId}`;
  let totalRefunded = 0;

  for (const tx of txs) {
    const toRefund = Math.abs(tx.delta);
    const wasConsumed = tx.reason === "consumed";

    // DB-level idempotency guard: a concurrent call that already flipped this
    // row gets affectedRows = 0 and is skipped.
    const result = await exec(
      `UPDATE creditTransactions SET reason = 'refunded' WHERE id = ? AND reason = ?`,
      [tx.id, tx.reason]
    );
    if ((result as any)?.affectedRows === 0) {
      console.warn(`[refundCredits] tx ${tx.id} already refunded — skipping`);
      continue;
    }

    if (wasConsumed) {
      // Money already left the batch — put it back.
      await exec(
        `UPDATE creditBatches SET remaining = remaining + ? WHERE id = ?`,
        [toRefund, tx.batchId]
      );
    } else {
      // Only held — release the hold.
      await exec(
        `UPDATE creditBatches SET reservedAmount = GREATEST(0, reservedAmount - ?) WHERE id = ?`,
        [toRefund, tx.batchId]
      );
    }

    await exec(
      `INSERT INTO creditTransactions (userId, batchId, delta, reason, appointmentId, description)
       VALUES (?, ?, ?, 'refund', ?, ?)`,
      [userId, tx.batchId, toRefund, appointmentId, `Reembolso de ${toRefund} créditos (${label})`]
    );

    totalRefunded += toRefund;
  }

  console.log(`[refundCredits] appointment ${appointmentId}: refunded ${totalRefunded} credits`);
  return totalRefunded;
}

/**
 * Reintegro con vigencia propia (reglas de no-show y cancelación tardía).
 *
 * A diferencia de refundCredits, que solo suelta la reserva en el lote
 * original, aquí los créditos de la cita salen del lote original y lo que se
 * reintegra entra en un lote NUEVO que vence a los `days` días. Si `charge`
 * es mayor que cero, esa parte no se reintegra (cargo por cancelar tarde).
 *
 * Idempotente: cada movimiento de la cita se voltea a 'refunded' con un
 * UPDATE condicionado; una segunda llamada no encuentra nada que reintegrar.
 */
export async function refundCreditsWithExpiry(
  userId: number,
  appointmentId: number,
  opts: { days: number; charge?: number; note?: string; chargeNote?: string }
): Promise<{ total: number; refunded: number; charged: number; expiresAt: Date | null }> {
  const nothing = { total: 0, refunded: 0, charged: 0, expiresAt: null };
  const db = await getDb();
  if (!db) return nothing;
  const client = (db as any).$client;

  const exec = (sql: string, params: any[] = []) =>
    new Promise<any>((resolve, reject) => {
      client.execute(sql, params, (err: any, results: any) => {
        if (err) reject(err); else resolve(results);
      });
    });

  const txs: any[] = await exec(
    `SELECT * FROM creditTransactions
     WHERE reason IN ('reserved', 'consumed') AND appointmentId = ?`,
    [appointmentId]
  ).then((r: any) => (Array.isArray(r) ? r : []));
  if (txs.length === 0) return nothing;

  let total = 0;
  for (const tx of txs) {
    const amount = Math.abs(tx.delta);
    const result = await exec(
      `UPDATE creditTransactions SET reason = 'refunded' WHERE id = ? AND reason = ?`,
      [tx.id, tx.reason]
    );
    if ((result as any)?.affectedRows === 0) continue;
    if (tx.reason === "reserved") {
      // Solo estaban apartados: ahora salen del lote original.
      await exec(
        `UPDATE creditBatches
            SET remaining = GREATEST(0, remaining - ?), reservedAmount = GREATEST(0, reservedAmount - ?)
          WHERE id = ?`,
        [amount, amount, tx.batchId]
      );
    }
    total += amount;
  }
  if (total === 0) return nothing;

  const charged = Math.min(Math.max(0, Math.round(opts.charge ?? 0)), total);
  const refunded = total - charged;
  const label = opts.note ?? `cita #${appointmentId}`;

  // El cargo no lleva movimiento propio: los créditos de la cita ya salieron
  // completos (movimiento original) y lo que vuelve es el reintegro, así que la
  // diferencia entre ambos ES el cargo. Un tercer movimiento lo contaría doble
  // en el historial de la wallet. Queda descrito en el reintegro.
  const chargeLabel = charged > 0 ? `; ${opts.chargeNote ?? `cargo de $${charged}`}` : "";

  let expiresAt: Date | null = null;
  if (refunded > 0) {
    expiresAt = new Date(Date.now() + opts.days * 24 * 60 * 60 * 1000);
    const ins = await exec(
      `INSERT INTO creditBatches (userId, amount, remaining, reservedAmount, source, expiresAt, expiredEarly)
       VALUES (?, ?, ?, 0, 'refund', ?, 0)`,
      [userId, refunded, refunded, toMysqlDatetime(expiresAt)]
    );
    await exec(
      `INSERT INTO creditTransactions (userId, batchId, delta, reason, appointmentId, description)
       VALUES (?, ?, ?, 'refund', ?, ?)`,
      [
        userId, Number(ins?.insertId ?? 0) || null, refunded, appointmentId,
        `Reintegro de ${refunded} créditos (${label}${chargeLabel}), vigentes ${opts.days} días`.slice(0, 255),
      ]
    );
  }

  console.log(`[refundCreditsWithExpiry] cita ${appointmentId}: reintegro ${refunded}, cargo ${charged}`);
  return { total, refunded, charged, expiresAt };
}

/**
 * Expire all remaining credits for a user immediately (called when subscription is cancelled).
 */
export async function expireAllCredits(userId: number): Promise<number> {
  const db = await getDb();
  if (!db) return 0;
  const client = (db as any).$client;

  const batches = await getActiveBatches(userId);
  let totalExpired = 0;

  for (const batch of batches) {
    if (batch.remaining > 0) {
      totalExpired += batch.remaining;

      await new Promise<void>((resolve) => {
        client.execute(
          `UPDATE creditBatches SET remaining = 0, reservedAmount = 0, expiredEarly = 1 WHERE id = ?`,
          [batch.id],
          (err: any) => { if (err) console.error("[expireAllCredits] update:", err?.message); resolve(); }
        );
      });

      await new Promise<void>((resolve) => {
        client.execute(
          `INSERT INTO creditTransactions (userId, batchId, delta, reason, description)
           VALUES (?, ?, ?, 'expire', ?)`,
          [userId, batch.id, -batch.remaining, `Créditos expirados por cancelación de suscripción`],
          (err: any) => { if (err) console.error("[expireAllCredits] insert:", err?.message); resolve(); }
        );
      });
    }
  }

  return totalExpired;
}

/**
 * Get the next expiration date (the soonest expiring active batch).
 */
export async function getNextExpirationDate(userId: number): Promise<Date | null> {
  const db = await getDb();
  if (!db) return null;
  const client = (db as any).$client;

  const rows = await new Promise<any[]>((resolve, reject) => {
    client.execute(
      `SELECT MIN(expiresAt) AS nextExpiry FROM creditBatches
       WHERE userId = ? AND remaining > 0 AND expiredEarly = 0 AND expiresAt > NOW()`,
      [userId],
      (err: any, results: any) => {
        if (err) reject(err);
        else resolve(Array.isArray(results) ? results : []);
      }
    );
  });

  const val = rows[0]?.nextExpiry;
  return val ? new Date(val) : null;
}

/**
 * Deriva el tipo de sesión y de precio de una cita a partir de los créditos
 * realmente cobrados.
 *
 * NO usar `durationMinutes > 60` para esto: básica y premium duran ambas 60
 * minutos, así que esa comparación nunca es verdadera y toda sesión premium
 * liquidada por el cron se pagaba como básica.
 *
 * Montos: individual_basic=350, individual_premium=1500,
 *         member_basic=245,    member_premium=1250.
 */
export async function getAppointmentBilling(appointmentId: number): Promise<{
  credits: number;
  sessionType: "basic" | "premium";
  pricingType: "individual" | "member";
}> {
  const fallback = {
    credits: CREDIT_COSTS.individual_basic,
    sessionType: "basic" as const,
    pricingType: "individual" as const,
  };

  const db = await getDb();
  if (!db) return fallback;
  const client = (db as any).$client;

  const exec = (sql: string, params: any[]) =>
    new Promise<any[]>((resolve) => {
      client.execute(sql, params, (err: any, results: any) => {
        if (err) {
          console.error("[getAppointmentBilling]", err?.message);
          resolve([]);
        } else resolve(Array.isArray(results) ? results : []);
      });
    });

  const [creditRows, apptRows] = await Promise.all([
    exec(
      // Lo vigente (apartado o consumido) manda; si no hay, lo que se
      // reintegró. Sumar todo junto duplicaba el costo de una cita que se
      // canceló y se volvió a activar.
      `SELECT COALESCE(
                NULLIF(SUM(CASE WHEN reason IN ('reserved', 'consumed') THEN ABS(delta) ELSE 0 END), 0),
                SUM(CASE WHEN reason = 'refunded' THEN ABS(delta) ELSE 0 END),
                0) AS total
       FROM creditTransactions
       WHERE appointmentId = ? AND reason IN ('reserved', 'consumed', 'refunded')`,
      [appointmentId]
    ),
    exec(`SELECT pricingType FROM appointments WHERE id = ? LIMIT 1`, [appointmentId]),
  ]);

  const credits = Number(creditRows[0]?.total ?? 0);
  if (credits <= 0) return fallback;

  // 1250 es el premium más barato (con precio de miembro); 350 el básico más caro.
  const sessionType: "basic" | "premium" =
    credits >= CREDIT_COSTS.member_premium ? "premium" : "basic";

  const stored = apptRows[0]?.pricingType;
  const pricingType: "individual" | "member" =
    stored === "member" || stored === "individual"
      ? stored
      : credits === CREDIT_COSTS.member_basic || credits === CREDIT_COSTS.member_premium
        ? "member"
        : "individual";

  return { credits, sessionType, pricingType };
}

/**
 * Get recent credit transactions for a user (last 50).
 */
export async function getCreditTransactions(userId: number) {
  const db = await getDb();
  if (!db) return [];
  const client = (db as any).$client;

  return new Promise<any[]>((resolve, reject) => {
    client.execute(
      `SELECT * FROM creditTransactions WHERE userId = ? ORDER BY createdAt DESC LIMIT 50`,
      [userId],
      (err: any, results: any) => {
        if (err) reject(err);
        else resolve(Array.isArray(results) ? results : []);
      }
    );
  });
}

/**
 * Expire all batches that have passed their expiresAt date.
 * Called by the server cron job every hour.
 */
export async function expireTimedOutBatches(): Promise<number> {
  const db = await getDb();
  if (!db) return 0;
  const client = (db as any).$client;

  const expiredBatches = await new Promise<any[]>((resolve, reject) => {
    client.execute(
      `SELECT id, userId, remaining FROM creditBatches
       WHERE remaining > 0 AND expiredEarly = 0 AND expiresAt < NOW()`,
      [],
      (err: any, results: any) => {
        if (err) reject(err);
        else resolve(Array.isArray(results) ? results : []);
      }
    );
  });

  if (expiredBatches.length === 0) return 0;

  for (const batch of expiredBatches) {
    await new Promise<void>((resolve) => {
      client.execute(
        `UPDATE creditBatches SET remaining = 0, reservedAmount = 0, expiredEarly = 0 WHERE id = ?`,
        [batch.id],
        (err: any) => { if (err) console.error("[expireTimedOutBatches] update:", err?.message); resolve(); }
      );
    });

    await new Promise<void>((resolve) => {
      client.execute(
        `INSERT INTO creditTransactions (userId, batchId, delta, reason, description)
         VALUES (?, ?, ?, 'expire', ?)`,
        [batch.userId, batch.id, -batch.remaining, `Créditos expirados automáticamente (60 días)`],
        (err: any) => { if (err) console.error("[expireTimedOutBatches] insert:", err?.message); resolve(); }
      );
    });
  }

  console.log(`[Credits] Expired ${expiredBatches.length} batch(es) automatically.`);
  return expiredBatches.length;
}
