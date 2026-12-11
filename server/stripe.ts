/**
 * stripe.ts — Integración de Stripe para Inteira
 *
 * Flujo:
 * 1. Frontend llama a /api/stripe/create-checkout con el producto a comprar
 * 2. Backend crea una Stripe Checkout Session y devuelve la URL
 * 3. Usuario completa el pago en Stripe
 * 4. Stripe envía un webhook a /api/stripe/webhook
 * 5. Backend verifica el webhook y acredita los créditos al usuario
 *
 * IMPORTANTE: registerStripeRoutes() se llama ANTES de express.json() en index.ts.
 * Por eso cada ruta necesita su propio middleware de body parsing:
 *   - create-checkout: express.json()  (necesita el body parseado)
 *   - webhook:         express.raw()   (necesita el body sin parsear para verificar firma HMAC)
 */

import { logSecurityEvent } from "./_core/security";
import Stripe from "stripe";
import express from "express";
import type { Express, Request, Response } from "express";
import * as db from "./db";
import { CREDIT_COSTS, addCreditBatch, type CreditSource } from "./credits";
import { processPayment } from "./paymentProcessor";
import { sdk } from "./_core/sdk";

// ─── Configuración ────────────────────────────────────────────────────────────

export function getStripe(): Stripe {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new Error("STRIPE_SECRET_KEY no está configurado");
  return new Stripe(key, { apiVersion: "2026-02-25.clover" });
}

type PurchasableCreditSource = "individual_basic" | "individual_premium" | "plan_basic" | "plan_pro";

// Precios en centavos de MXN (1 crédito = 1 MXN)
// member_basic / member_premium are booking-only discounts — not Stripe products
const PRODUCT_PRICES: Record<PurchasableCreditSource, { amount: number; name: string; description: string }> = {
  individual_basic: {
    amount: 35000,       // $350 MXN en centavos
    name: "Sesión Básica",
    description: "350 créditos · Válidos por 60 días",
  },
  individual_premium: {
    amount: 150000,      // $1,500 MXN en centavos
    name: "Sesión Premium",
    description: "1,500 créditos · Válidos por 60 días",
  },
  plan_basic: {
    amount: 98000,       // $980 MXN en centavos
    name: "Plan Básico",
    description: "980 créditos mensuales · Válidos por 60 días",
  },
  plan_pro: {
    amount: 250000,      // $2,500 MXN en centavos
    name: "Plan Pro",
    description: "2,500 créditos mensuales · Válidos por 60 días",
  },
};

// ─── Registro de rutas Express ────────────────────────────────────────────────

export function registerStripeRoutes(app: Express) {

  // ── Crear sesión de Checkout ─────────────────────────────────────────────────
  // express.json() inline porque esta ruta se registra antes del middleware global
  app.post("/api/stripe/create-checkout", express.json(), async (req: Request, res: Response) => {
    try {
      let sessionUser;
      try {
        sessionUser = await sdk.authenticateRequest(req);
      } catch {
        return res.status(401).json({ error: "No autenticado" });
      }
      const userId = sessionUser.id;

      const stripe = getStripe();
      const { productType, discountCode } = req.body as { productType: CreditSource; discountCode?: string };

      if (!productType) {
        return res.status(400).json({ error: "productType es requerido" });
      }

      const product = PRODUCT_PRICES[productType as PurchasableCreditSource];
      if (!product) {
        return res.status(400).json({ error: "Tipo de producto inválido" });
      }

      // ── Apply discount code if provided ────────────────────────────────────
      let finalAmount = product.amount; // centavos
      let discountCodeId: number | null = null;

      if (discountCode) {
        const dbConn = await db.getDb();
        if (dbConn) {
          const client = (dbConn as any).$client;
          const row = await new Promise<any>((resolve) => {
            client.execute(
              `SELECT id, type, value, maxUses, usedCount, expiresAt, isActive
               FROM discountCodes WHERE code = ? LIMIT 1`,
              [discountCode.toUpperCase().trim()],
              (err: any, results: any) => resolve(Array.isArray(results) ? results[0] ?? null : null)
            );
          });

          const isValid = row &&
            row.isActive &&
            !(row.expiresAt && new Date(row.expiresAt) < new Date()) &&
            !(row.maxUses !== null && Number(row.usedCount) >= Number(row.maxUses));

          if (isValid) {
            const discountCents = row.type === "percentage"
              ? Math.round(product.amount * Number(row.value) / 100)
              : Math.round(Number(row.value) * 100);
            finalAmount = Math.max(product.amount - discountCents, 1000); // mínimo $10 MXN (exigido por Stripe)
            discountCodeId = row.id;
          }
        }
      }

      const proto = req.headers["x-forwarded-proto"] ?? req.protocol;
      const host = req.headers["x-forwarded-host"] ?? req.headers.host;
      const baseUrl = `${proto}://${host}`;

      const session = await stripe.checkout.sessions.create({
        payment_method_types: ["card"],
        line_items: [
          {
            price_data: {
              currency: "mxn",
              product_data: {
                name: product.name,
                description: product.description,
              },
              unit_amount: finalAmount,
            },
            quantity: 1,
          },
        ],
        mode: "payment",
        success_url: `${baseUrl}/wallet?payment=success&session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${baseUrl}/wallet?payment=cancelled`,
        metadata: {
          userId: String(userId),
          productType,
          credits: String(CREDIT_COSTS[productType]),
          ...(discountCodeId !== null ? { discountCodeId: String(discountCodeId) } : {}),
        },
        locale: "es",
      });

      return res.json({ url: session.url, sessionId: session.id });
    } catch (err) {
      console.error("[Stripe] Error creando checkout:", err);
      return res.status(500).json({ error: "Error al crear la sesión de pago" });
    }
  });

  // ── Webhook de Stripe ────────────────────────────────────────────────────────
  // express.raw() preserva el body como Buffer para verificar la firma HMAC de Stripe
  async function webhookHandler(req: Request, res: Response) {
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
    const signature = req.headers["stripe-signature"] as string;

    let event: Stripe.Event;

    try {
      const stripe = getStripe();
      // Siempre con firma: antes, si el servidor no corría en modo
      // "production", aceptaba eventos sin firmar y cualquiera podía
      // inventarse un pago.
      if (!webhookSecret || !signature) {
        logSecurityEvent("webhook_bad_signature", { req, detail: webhookSecret ? "stripe sin firma" : "STRIPE_WEBHOOK_SECRET no configurada" });
        return res.status(400).json({ error: "Webhook signature required" });
      }
      // req.body es un Buffer gracias a express.raw()
      event = stripe.webhooks.constructEvent(req.body, signature, webhookSecret);
    } catch (err: any) {
      logSecurityEvent("webhook_bad_signature", { req, detail: "stripe firma inválida" });
      return res.status(400).json({ error: "Webhook signature inválida" });
    }

    // Procesar eventos
    if (event.type === "checkout.session.completed") {
      const session = event.data.object as Stripe.Checkout.Session;
      await handleSuccessfulPayment(session);
    }

    return res.json({ received: true });
  }

  app.post("/api/webhook/stripe", express.raw({ type: "application/json" }), webhookHandler);
  app.post("/api/stripe/webhook", express.raw({ type: "application/json" }), webhookHandler);

  // (Se quitó /api/stripe/recover-credits: daba créditos con una contraseña
  // fija que estuvo escrita en el código y es visible en el historial público
  // del repositorio. Para acreditar un pago que no llegó, el admin usa
  // "Recuperar pago" con el ID de la sesión de Stripe, que se verifica contra
  // Stripe antes de acreditar.)
}

// ─── Lógica de pago exitoso ───────────────────────────────────────────────────

async function handleSuccessfulPayment(session: Stripe.Checkout.Session) {

  // Solo pagos cobrados. Con métodos de pago diferidos la sesión puede
  // completarse sin cobro todavía.
  if (session.payment_status && session.payment_status !== "paid") {
    console.warn("[Stripe] Sesión completada sin cobro; no se acreditan créditos:", session.id);
    return;
  }
  const { userId, productType, credits } = session.metadata ?? {};
  if (!userId || !productType || !credits) {
    console.error("[Stripe] Metadata incompleta:", session.metadata);
    return;
  }

  const userIdNum = parseInt(userId);
  const creditsNum = parseInt(credits);

  try {
    const db = await (await import("./db")).getDb();
    if (!db) throw new Error("DB not available");
    const client = (db as any).$client;

    // INSERT en cola
    await new Promise<void>((resolve, reject) => {
      client.execute(
        "INSERT INTO paymentQueue (stripeSessionId, userId, productType, credits, amount, currency, status) VALUES (?, ?, ?, ?, ?, ?, 'pending') ON DUPLICATE KEY UPDATE updatedAt=NOW()",
        [session.id, userIdNum, productType, creditsNum, String((session.amount_total ?? 0) / 100), (session.currency ?? "mxn").toUpperCase()],
        (err: any) => { if (err) return reject(err); resolve(); }
      );
    });

    // Procesar directamente con stripeSessionId + datos como fallback
    const { processPayment } = await import("./paymentProcessor");
    await processPayment(session.id, {
      userId: userIdNum,
      productType,
      credits: creditsNum,
      amount: String((session.amount_total ?? 0) / 100),
      currency: (session.currency ?? "mxn").toUpperCase(),
    });
    console.log(`[Stripe] ✅ ${creditsNum} créditos procesados para userId=${userIdNum}`);

    // Increment discount code usage if applicable
    if (session.metadata?.discountCodeId) {
      const dcId = parseInt(session.metadata.discountCodeId);
      client.execute(
        `UPDATE discountCodes SET usedCount = usedCount + 1 WHERE id = ?`,
        [dcId],
        (err: any) => {
          if (err) console.error("[Stripe] discountCode usedCount increment failed:", err?.message);
          else console.log(`[Stripe] discountCode id=${dcId} usedCount incremented`);
        }
      );
    }

  } catch (err: any) {
    console.error("[Stripe] ❌ Error:", err?.message);
  }
}
