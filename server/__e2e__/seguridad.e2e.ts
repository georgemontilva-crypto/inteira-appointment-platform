/**
 * Pruebas de las protecciones que viven dentro de la API (no necesitan el
 * servidor HTTP): rutas de admin, validación de enlaces, pagos no cobrados,
 * comprobantes de retiro y escapado de correos.
 *
 * Mismo entorno que flujo.e2e.ts (MySQL local con las migraciones aplicadas):
 *   DATABASE_URL=… STRIPE_SECRET_KEY=sk_test_x STRIPE_WEBHOOK_SECRET=whsec_x \
 *   npx tsx server/__e2e__/seguridad.e2e.ts
 */
import express from "express";
import type { AddressInfo } from "node:net";
import Stripe from "stripe";

// Correo: se captura lo que se mandaría al proveedor en vez de enviarlo.
process.env.RESEND_API_KEY = "re_prueba";
const correos: any[] = [];
const fetchReal = globalThis.fetch;
globalThis.fetch = (async (url: any, init?: any) => {
  if (String(url).includes("api.resend.com")) {
    correos.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ id: "x" }), { status: 200 });
  }
  return fetchReal(url, init);
}) as any;

let fallos = 0;
let total = 0;
function check(paso: string, ok: boolean, detalle?: any) {
  total++;
  if (!ok) fallos++;
  console.log(`${ok ? "✅" : "❌"} ${paso}${!ok && detalle !== undefined ? "  → " + JSON.stringify(detalle) : ""}`);
}
async function codigo(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
    return "OK";
  } catch (e: any) {
    return e?.code ?? e?.message ?? "ERROR";
  }
}

async function main() {
  const db = await import("../db");
  const { appRouter } = await import("../routers");
  const { registerStripeRoutes } = await import("../stripe");
  const email = await import("../email");

  const conn = await db.getDb();
  const client = (conn as any).$client;
  const q = (sql: string, p: any[] = []) =>
    new Promise<any>((res, rej) => client.execute(sql, p, (e: any, r: any) => (e ? rej(e) : res(r))));

  const marca = Date.now();
  const nuevo = async (nombre: string, role: string) => {
    const r = await q("INSERT INTO users (openId, name, email, loginMethod, role) VALUES (?, ?, ?, 'email', ?)", [
      `sec-${nombre}-${marca}`, nombre, `${nombre.toLowerCase()}-${marca}@prueba.test`, role,
    ]);
    const [u] = await q("SELECT * FROM users WHERE id = ?", [r.insertId]);
    return u;
  };
  const usuario = await nuevo("Curioso", "user");
  const asesor = await nuevo("Asesor", "professional");
  const admin = await nuevo("Jefa", "admin");
  const llamar = (user: any) =>
    appRouter.createCaller({ user, req: { headers: {}, ip: "127.0.0.1" } as any, res: { cookie() {}, clearCookie() {} } as any }) as any;

  // ── 1. Rutas de administración ─────────────────────────────────────────────
  const procs = Object.keys((appRouter as any)._def.procedures as Record<string, unknown>);
  const deAdmin = procs.filter(
    (p) =>
      p.startsWith("admin.") ||
      ["specialty.create", "specialty.delete", "specialty.updateIcon", "specialty.updateDescription", "specialty.updateImage",
       "subscriptionPlan.create", "subscriptionPlan.update", "subscriptionPlan.delete", "subscriptionPlan.recoverStripePayment"].includes(p)
  );
  const llamarRuta = (user: any, ruta: string) => {
    const [grupo, nombre] = ruta.split(".");
    return llamar(user)[grupo][nombre]({});
  };
  const abiertas: string[] = [];
  for (const ruta of deAdmin) {
    for (const quien of [usuario, asesor, null]) {
      const r = await codigo(() => llamarRuta(quien, ruta));
      const esperado = quien ? "FORBIDDEN" : "UNAUTHORIZED";
      if (r !== esperado) abiertas.push(`${ruta} (${quien?.role ?? "sin sesión"}: ${r})`);
    }
  }
  check(`Admin: las ${deAdmin.length} rutas de administración rechazan a usuarios, asesores y visitantes`, abiertas.length === 0, abiertas);
  await new Promise((r) => setTimeout(r, 800)); // el registro se escribe sin bloquear la respuesta
  const [intentos] = await q("SELECT COUNT(*) n FROM securityEvents WHERE type='admin_forbidden' AND userId IN (?, ?)", [usuario.id, asesor.id]);
  check("Admin: cada intento queda registrado como actividad sospechosa", Number(intentos.n) === deAdmin.length * 2, intentos);

  // ── 2. Enlaces peligrosos ──────────────────────────────────────────────────
  check(
    "Enlaces: un banner con enlace javascript: se rechaza",
    (await codigo(() => llamar(admin).admin.createBanner({ imageUrl: "https://cdn.prueba.test/a.webp", linkUrl: "javascript:alert(1)" }))) === "BAD_REQUEST"
  );
  check(
    "Enlaces: una imagen con data:text/html se rechaza",
    (await codigo(() => llamar(admin).admin.createBanner({ imageUrl: "data:text/html,<script>alert(1)</script>" }))) === "BAD_REQUEST"
  );
  check(
    "Enlaces: un enlace interno (/explorar) sí se acepta",
    (await codigo(() => llamar(admin).admin.createBanner({ imageUrl: "https://cdn.prueba.test/a.webp", linkUrl: "/explorar" }))) === "OK"
  );
  await q("DELETE FROM eventBanners WHERE imageUrl = 'https://cdn.prueba.test/a.webp'").catch(() => {});

  // ── 3. Contraseñas ─────────────────────────────────────────────────────────
  let corta = "OK";
  try {
    await llamar(null).professional.registerNew({ fullName: "X", email: `corta-${marca}@prueba.test`, password: "1234567" } as any);
  } catch (e: any) {
    corta = String(e?.message ?? "");
  }
  check("Registro: una contraseña de menos de 8 caracteres se rechaza", corta.includes("al menos 8 caracteres"), corta.slice(0, 120));

  // ── 4. Comprobante de retiro ──────────────────────────────────────────────
  const exe = await codigo(() =>
    llamar(admin).admin.approveWithdrawal({ withdrawalId: 1, attachmentBase64: "TVqQ", attachmentName: "pago.exe", attachmentMimeType: "application/x-msdownload" })
  );
  check("Retiros: un comprobante .exe se rechaza", exe === "BAD_REQUEST", exe);
  const enorme = await codigo(() =>
    llamar(admin).admin.approveWithdrawal({ withdrawalId: 1, attachmentBase64: "A".repeat(14_000_001), attachmentName: "pago.pdf", attachmentMimeType: "application/pdf" })
  );
  check("Retiros: un comprobante de más de 10 MB se rechaza", enorme === "BAD_REQUEST", enorme);

  // ── 5. Pagos ───────────────────────────────────────────────────────────────
  const app = express();
  registerStripeRoutes(app);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const stripe = new Stripe("sk_test_dummy");
  const saldo = async () => Number((await llamar(usuario).user.getWallet()).balance);
  const antes = await saldo();
  const evento = (pago: string) =>
    JSON.stringify({
      id: `evt_sec_${pago}_${marca}`,
      type: "checkout.session.completed",
      data: { object: { id: `cs_sec_${pago}_${marca}`, object: "checkout.session", amount_total: 50000, currency: "mxn", payment_status: pago,
        metadata: { userId: String(usuario.id), productType: "individual_basic", credits: "350" } } },
    });
  const enviar = (payload: string, firma?: string) =>
    fetchReal(`${base}/api/stripe/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(firma ? { "stripe-signature": firma } : {}) },
      body: payload,
    });
  const sinFirma = await enviar(evento("paid"));
  check("Pagos: un aviso de Stripe sin firma se rechaza", sinFirma.status === 400, sinFirma.status);
  const p = evento("unpaid");
  await enviar(p, stripe.webhooks.generateTestHeaderString({ payload: p, secret: process.env.STRIPE_WEBHOOK_SECRET! }));
  await new Promise((r) => setTimeout(r, 400));
  check("Pagos: un pago firmado pero no cobrado no da créditos", (await saldo()) === antes, { antes, despues: await saldo() });
  server.close();

  // ── 6. Correos ─────────────────────────────────────────────────────────────
  await email.sendProfessionalApproval({
    professionalEmail: "o'neil&co@prueba.test",
    professionalName: '<a href="https://estafa.test">Pulsa aquí</a><img src=x onerror=alert(1)>',
    specialty: "Psicología",
    approved: false,
    rejectionReason: "<script>alert(1)</script>",
  });
  const c = correos.at(-1);
  check(
    "Correos: el HTML que escribe un usuario llega como texto, no como enlace o script",
    !!c && !c.html.includes('<a href="https://estafa.test"') && !c.html.includes("<img src=x") && !c.html.includes("<script>") && c.html.includes("&lt;script&gt;"),
    c ? c.html.slice(0, 200) : "sin correo"
  );
  check("Correos: la dirección del destinatario no se altera", c?.to?.[0] === "o'neil&co@prueba.test", c?.to);

  console.log(`\n${total - fallos}/${total} pruebas OK`);
  process.exit(fallos ? 1 : 0);
}

main().catch((e) => {
  console.error("Error de las pruebas:", e);
  process.exit(1);
});
