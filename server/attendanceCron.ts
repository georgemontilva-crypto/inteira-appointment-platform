/**
 * Cron de asistencia: activa las citas que empiezan, decide qué pasó con cada
 * una (realizada, asesor ausente, cliente ausente, ambos ausentes, revisión),
 * cobra o reintegra, paga al asesor y cierra las que esperaban reseña.
 *
 * Vive aparte de server/_core/index.ts para poder ejecutarlo en pruebas; el
 * servidor lo programa cada minuto.
 */
let running = false;
export async function runAttendanceCron(): Promise<void> {
  // Una sola pasada a la vez: si la anterior sigue en curso, esta se salta.
  if (running) return;
  running = true;
  try {
    await runAttendanceCronOnce();
  } finally {
    running = false;
  }
}

async function runAttendanceCronOnce(): Promise<void> {
  try {
    const { getDb } = await import("./db");
    const db = await getDb();
    if (!db) return;
    const client = (db as any).$client;

    // Check 0: activar in_progress para citas que comenzaron hace menos de 55 min
    await new Promise<void>((resolve) => {
      client.execute(
        `UPDATE appointments SET status = 'in_progress', updatedAt = NOW()
         WHERE status = 'scheduled'
         AND appointmentDate <= NOW()
         AND DATE_ADD(appointmentDate, INTERVAL 55 MINUTE) > NOW()`,
        [],
        (err: any, result: any) => {
          if (err) console.error("[Cron] in_progress update error:", err?.message);
          else if (result?.affectedRows > 0) console.log(`[Cron] ${result.affectedRows} cita(s) → in_progress`);
          resolve();
        }
      );
    });

    // Check 1: asistencia de las citas online (ver attendanceSettlement.ts).
    //   a) A los 10 minutos del inicio se revisa quién se conectó: ambos, uno
    //      o ninguno, y se aplica la regla de cada caso.
    //   b) Al terminar, las citas con ambos presentes se liquidan 70/30.
    //   c) Lo que quedó sin evaluar de antes va a revisión, sin penalizar.
    {
      const { GRACE_MINUTES } = await import("@shared/policies");
      const { SETTLEMENT_SELECT, evaluateGrace, evaluateEnd, evaluateLegacy } = await import("./attendanceSettlement");
      const select = (where: string, params: any[] = []) =>
        new Promise<any[]>((resolve) => {
          client.execute(`${SETTLEMENT_SELECT} WHERE ${where}`, params, (err: any, results: any) => {
            if (err) { console.error("[Cron] asistencia select:", err?.message); resolve([]); }
            else resolve(Array.isArray(results) ? results : []);
          });
        });

      // a) Plazo de conexión vencido (se da 1 minuto extra para que lleguen
      //    los webhooks) y la cita es de las últimas 6 horas.
      const enPlazo = await select(
        `a.modality = 'online'
           AND a.attendanceOutcome IS NULL
           AND a.status IN ('scheduled', 'in_progress', 'pending_review')
           AND DATE_ADD(a.appointmentDate, INTERVAL ? MINUTE) < NOW()
           AND DATE_ADD(a.appointmentDate, INTERVAL 6 HOUR) > NOW()`,
        [GRACE_MINUTES + 1]
      );
      for (const row of enPlazo) {
        try { await evaluateGrace(row); }
        catch (e: any) { console.error(`[Cron] asistencia cita ${row.id}:`, e?.message); }
      }

      // b) Ambos se conectaron y la sesión ya terminó (5 minutos de margen).
      const terminadas = await select(
        `a.modality = 'online'
           AND a.attendanceOutcome = 'both_present'
           AND a.status IN ('scheduled', 'in_progress', 'pending_review')
           AND DATE_ADD(a.appointmentDate, INTERVAL (COALESCE(a.durationMinutes, 60) + 5) MINUTE) < NOW()`
      );
      for (const row of terminadas) {
        try { await evaluateEnd(row); }
        catch (e: any) { console.error(`[Cron] cierre cita ${row.id}:`, e?.message); }
      }

      // c) Sin evaluar y con más de 6 horas.
      const antiguas = await select(
        `a.modality = 'online'
           AND a.attendanceOutcome IS NULL
           AND a.status IN ('scheduled', 'in_progress', 'pending_review')
           AND DATE_ADD(a.appointmentDate, INTERVAL 6 HOUR) <= NOW()`
      );
      for (const row of antiguas) {
        try { await evaluateLegacy(row); }
        catch (e: any) { console.error(`[Cron] cita antigua ${row.id}:`, e?.message); }
      }
    }

    // Check presencial. La videollamada no deja rastro de una cita en
    // consultorio: la prueba es el código que el cliente le da al asesor.
    //   · con llegada registrada → al terminar la sesión se completa y se paga
    //   · sin llegada, 3 h después del inicio → revisión (sin pago automático;
    //     el asesor aún puede registrar el código hasta 24 h después)
    {
      const { creditProfessionalEarning } = await import("./professionalWallet");
      const { confirmCredits, getAppointmentBilling } = await import("./credits");
      const { createNotification } = await import("./notifications");

      const conLlegada = await new Promise<any[]>((resolve) => {
        client.execute(
          `SELECT a.id, a.professionalId, a.userId, p.tier, p.userId AS profUserId
             FROM appointments a
             JOIN professionals p ON p.id = a.professionalId
            WHERE a.modality = 'in_person'
              AND a.checkedInAt IS NOT NULL
              AND a.status IN ('scheduled', 'in_progress', 'pending_review')
              AND DATE_ADD(a.appointmentDate, INTERVAL a.durationMinutes MINUTE) < NOW()`,
          [],
          (err: any, r: any) => {
            if (err) { console.error("[Cron] presencial con llegada:", err?.message); resolve([]); }
            else resolve(Array.isArray(r) ? r : []);
          }
        );
      });
      for (const row of conLlegada) {
        try {
          const cambio = await new Promise<number>((resolve) => {
            client.execute(
              `UPDATE appointments SET status = 'completed', updatedAt = NOW()
                WHERE id = ? AND status IN ('scheduled', 'in_progress', 'pending_review')`,
              [row.id],
              (err: any, r: any) => {
                if (err) { console.error("[Cron] presencial completed:", err?.message); resolve(0); }
                else resolve(Number(r?.affectedRows ?? 0));
              }
            );
          });
          // Si otro proceso ya la cerró, no se paga dos veces.
          if (cambio === 0) continue;
          await confirmCredits(row.id).catch(() => {});
          const billing = await getAppointmentBilling(row.id);
          await creditProfessionalEarning(
            row.professionalId, row.id,
            (row.tier ?? "basic") as "basic" | "pro",
            billing.sessionType, billing.pricingType
          ).catch(() => {});
          createNotification({
            userId: row.userId,
            type: "info",
            title: "¡Tu sesión terminó!",
            message: "Cuéntanos cómo te fue con tu especialista.",
            link: "/citas",
            audience: "user",
          }).catch(() => {});
          console.log(`[Cron] Cita presencial ${row.id} completada (llegada registrada)`);
        } catch (e: any) {
          console.error(`[Cron] presencial ${row.id}:`, e?.message);
        }
      }

      const sinLlegada = await new Promise<any[]>((resolve) => {
        client.execute(
          `SELECT a.id, a.userId, p.userId AS profUserId
             FROM appointments a
             JOIN professionals p ON p.id = a.professionalId
            WHERE a.modality = 'in_person'
              AND a.checkedInAt IS NULL
              AND a.status IN ('scheduled', 'in_progress')
              AND DATE_ADD(a.appointmentDate, INTERVAL 3 HOUR) < NOW()`,
          [],
          (err: any, r: any) => {
            if (err) { console.error("[Cron] presencial sin llegada:", err?.message); resolve([]); }
            else resolve(Array.isArray(r) ? r : []);
          }
        );
      });
      for (const row of sinLlegada) {
        await new Promise<void>((resolve) => {
          client.execute(
            `UPDATE appointments SET status = 'pending_review', updatedAt = NOW()
              WHERE id = ? AND status IN ('scheduled', 'in_progress')`,
            [row.id],
            (err: any) => { if (err) console.error("[Cron] presencial a revision:", err?.message); resolve(); }
          );
        });
        createNotification({
          userId: row.profUserId,
          type: "info",
          title: "📍 Falta registrar una llegada",
          message: "No registraste el código de una cita presencial. Hazlo en las próximas 24 horas para que se libere tu pago.",
          link: "/panel-profesional",
          audience: "professional",
        }).catch(() => {});
        console.warn(`[Cron] Cita presencial ${row.id} sin llegada registrada → revisión`);
      }
    }

    // Check 2: auto-completar pending_review con más de 8 horas sin calificar.
    // Solo las que tienen prueba de haber ocurrido (ambos coincidieron en la
    // sala, o llegada registrada en presencial). Antes una cita a la que no
    // entró nadie caía aquí y a las 8 horas se le pagaba al asesor.
    const pendingRows = await new Promise<any[]>((resolve) => {
      client.execute(
        `SELECT a.id, a.professionalId, a.userId AS clientUserId, a.durationMinutes, p.tier, p.userId AS profUserId
         FROM appointments a
         JOIN professionals p ON p.id = a.professionalId
         WHERE a.status = 'pending_review'
         AND (
              (a.modality = 'in_person' AND a.checkedInAt IS NOT NULL)
           OR (a.modality = 'online' AND a.attendanceOutcome = 'held')
         )
         AND DATE_ADD(a.updatedAt, INTERVAL 8 HOUR) < NOW()`,
        [],
        (err: any, results: any) => {
          if (err) { console.error("[Cron] auto-complete select error:", err?.message); resolve([]); }
          else resolve(Array.isArray(results) ? results : []);
        }
      );
    });

    if (pendingRows.length > 0) {
      console.log(`[Cron] auto-complete: ${pendingRows.length} pending_review → completing`);
      const { creditProfessionalEarning } = await import("./professionalWallet");
      const { createNotification } = await import("./notifications");
      const { confirmCredits, getAppointmentBilling: getBilling } = await import("./credits");

      for (const row of pendingRows) {
        try {
          await new Promise<void>((resolve) => {
            client.execute(
              `INSERT IGNORE INTO reviews (userId, professionalId, appointmentId, rating, comment, isVerified, createdAt, updatedAt)
               VALUES (?, ?, ?, 5, 'Completada automáticamente', 0, NOW(), NOW())`,
              [row.clientUserId, row.professionalId, row.id],
              (err: any) => { if (err) console.error("[Cron] auto-review insert:", err?.message); resolve(); }
            );
          });
          await confirmCredits(row.id).catch(() => {});
          await new Promise<void>((resolve) => {
            client.execute(
              "UPDATE appointments SET status = 'completed', updatedAt = NOW() WHERE id = ?",
              [row.id],
              (err: any) => { if (err) console.error("[Cron] auto-complete update:", err?.message); resolve(); }
            );
          });
          const billing = await getBilling(row.id);
          const { netAmount } = await creditProfessionalEarning(
            row.professionalId, row.id, (row.tier ?? "basic") as "basic" | "pro",
            billing.sessionType, billing.pricingType
          );
          createNotification({
            userId: row.profUserId,
            type: "new_earning",
            title: "Asesoría completada automáticamente",
            message: `Una asesoría fue completada automáticamente. Se acreditaron $${netAmount} MXN a tu wallet.`,
            link: "/profesional/wallet",
            audience: "professional",
          }).catch(() => {});
        } catch (rowErr: any) {
          console.error(`[Cron] auto-complete row ${row.id} error:`, rowErr?.message);
        }
      }
    }
  } catch(e: any) {
    console.error("[Cron] auto-noshow exception:", e?.message);
  }
}
