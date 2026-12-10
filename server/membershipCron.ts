// server/membershipCron.ts
// Avisa (correo + notificación) cuando a una membresía le quedan 5 días.
// Una membresía es una compra de plan: sus créditos vencen a los 60 días y no
// se renueva sola, así que "terminar" es la fecha de vencimiento de ese lote.

export const MEMBERSHIP_NOTICE_DAYS = 5;

const PLAN_NAMES: Record<string, string> = {
  plan_basic: "Plan Básico",
  plan_pro: "Plan Pro",
};

export async function runMembershipExpiryNotices(): Promise<number> {
  const { getDb } = await import("./db");
  const db = await getDb();
  if (!db) return 0;
  const client = (db as any).$client;
  const exec = (sql: string, params: any[] = []) =>
    new Promise<any>((resolve, reject) => {
      client.execute(sql, params, (err: any, r: any) => (err ? reject(err) : resolve(r)));
    });

  const rows: any[] = await exec(
    `SELECT b.id, b.userId, b.source, b.remaining, b.expiresAt, u.email, u.name
       FROM creditBatches b
       JOIN \`users\` u ON u.id = b.userId
      WHERE b.source IN ('plan_basic', 'plan_pro')
        AND b.expiredEarly = 0 AND b.remaining > 0 AND b.membershipCanceledAt IS NULL
        AND b.expiresAt > NOW()
        AND b.expiresAt <= DATE_ADD(NOW(), INTERVAL ? DAY)
        AND b.expiryNoticeSentAt IS NULL`,
    [MEMBERSHIP_NOTICE_DAYS]
  ).then((r) => (Array.isArray(r) ? r : [])).catch((e: any) => {
    console.error("[Membresía] select:", e?.message);
    return [];
  });

  let sent = 0;
  for (const row of rows) {
    // Se marca primero: si dos procesos coinciden, solo uno envía.
    const claim = await exec(
      "UPDATE creditBatches SET expiryNoticeSentAt = NOW() WHERE id = ? AND expiryNoticeSentAt IS NULL",
      [row.id]
    ).catch(() => null);
    if (!claim || Number(claim.affectedRows ?? 0) === 0) continue;

    const planName = PLAN_NAMES[row.source] ?? "tu membresía";
    const expiresAt = new Date(row.expiresAt);
    const { createNotification } = await import("./notifications");
    const { sendMembershipExpiringEmail } = await import("./email");
    await createNotification({
      userId: row.userId,
      type: "warning",
      title: "Tu membresía está por terminar",
      message: `Faltan ${MEMBERSHIP_NOTICE_DAYS} días para que termine tu membresía ${planName}. Te quedan ${row.remaining} créditos; úsalos antes del ${expiresAt.toLocaleDateString("es-MX", { day: "numeric", month: "long", timeZone: "America/Mexico_City" })}.`,
      link: "/suscripcion",
      audience: "user",
    }).catch(() => {});
    if (row.email) {
      await sendMembershipExpiringEmail({
        to: row.email,
        name: row.name ?? "Usuario",
        userId: row.userId,
        planName,
        remaining: Number(row.remaining),
        expiresAt,
      }).catch(() => {});
    }
    sent++;
  }
  if (sent > 0) console.log(`[Membresía] ${sent} aviso(s) de vencimiento enviados`);
  return sent;
}
