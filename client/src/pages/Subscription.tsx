import { useState } from "react";
import { Link } from "wouter";
import { differenceInCalendarDays, format } from "date-fns";
import { es } from "date-fns/locale";
import { ArrowRight, CalendarClock, Check, Loader2, ShieldCheck, Sparkles } from "lucide-react";
import DashboardLayout from "../components/DashboardLayout";
import { trpc } from "@/lib/trpc";
import { useAuth } from "@/_core/hooks/useAuth";
import { PRICING, PRICING_DISPLAY } from "@/lib/pricing";
import { startCheckout, type ProductType } from "@/lib/checkout";

const PLANES: {
  id: Extract<ProductType, "plan_basic" | "plan_pro">;
  nombre: string;
  precio: string;
  creditos: number;
  resumen: string;
  beneficios: string[];
}[] = [
  {
    id: "plan_basic",
    nombre: "Plan Básico",
    precio: PRICING_DISPLAY.PLAN_BASIC,
    creditos: PRICING.PLAN_BASIC_MXN,
    resumen: "Para empezar con sesiones básicas a precio de miembro.",
    beneficios: [
      `${PRICING.PLAN_BASIC_MXN.toLocaleString("es-MX")} créditos, vigentes 60 días`,
      `Sesión básica a ${PRICING_DISPLAY.SESSION_BASIC_MEMBER} en lugar de ${PRICING_DISPLAY.SESSION_BASIC}`,
      "Alcanza para 4 sesiones básicas",
    ],
  },
  {
    id: "plan_pro",
    nombre: "Plan Pro",
    precio: PRICING_DISPLAY.PLAN_PRO,
    creditos: PRICING.PLAN_PRO_MXN,
    resumen: "Acceso a especialistas Pro y a todo lo del Plan Básico.",
    beneficios: [
      `${PRICING.PLAN_PRO_MXN.toLocaleString("es-MX")} créditos, vigentes 60 días`,
      `Sesión premium a ${PRICING_DISPLAY.SESSION_PREMIUM_MEMBER} en lugar de ${PRICING_DISPLAY.SESSION_PREMIUM}`,
      `Sesión básica a ${PRICING_DISPLAY.SESSION_BASIC_MEMBER}`,
      "Acceso a especialistas Pro",
    ],
  },
];

/**
 * Mi membresía: qué plan tiene la persona, cuánto le queda y hasta cuándo, y
 * cómo adquirir uno. Una membresía es una compra única: no se renueva sola,
 * así que aquí no hay nada que "cancelar"; termina en la fecha indicada.
 */
export default function SubscriptionPage() {
  const { isAuthenticated } = useAuth();
  const { data: membresia, isLoading } = trpc.user.getSubscription.useQuery(undefined, {
    enabled: isAuthenticated,
  });
  const [comprando, setComprando] = useState<string | null>(null);

  const comprar = async (id: ProductType) => {
    setComprando(id);
    const abierto = await startCheckout(id);
    if (!abierto) setComprando(null);
  };

  const fin = membresia ? new Date(membresia.endDate as any) : null;
  const diasRestantes = fin ? Math.max(0, differenceInCalendarDays(fin, new Date())) : 0;
  const usados = membresia ? membresia.creditsTotal - membresia.creditsRemaining : 0;
  const avance = membresia && membresia.creditsTotal > 0
    ? Math.min(100, Math.round((usados / membresia.creditsTotal) * 100))
    : 0;

  return (
    <DashboardLayout>
      <div className="bg-white min-h-full">
        <div className="max-w-3xl mx-auto w-full px-4 py-6 space-y-6">
          <header>
            <h1 className="text-2xl font-bold text-gray-900" style={{ fontFamily: "Poppins, sans-serif" }}>
              Mi membresía
            </h1>
            <p className="text-sm text-gray-500 mt-1">
              Créditos a precio de miembro, sin renovación automática.
            </p>
          </header>

          {isLoading ? (
            <div className="rounded-2xl border border-gray-100 p-10 flex justify-center" aria-busy="true">
              <Loader2 className="w-5 h-5 animate-spin text-[#5B6A57]" aria-label="Cargando" />
            </div>
          ) : membresia && fin ? (
            <section className="rounded-2xl bg-[#5B6A57] text-white p-6 space-y-5" aria-label="Membresía activa">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <p className="text-[11px] uppercase tracking-widest text-[#c5d0c2]">Membresía activa</p>
                  <p className="text-2xl font-bold mt-1" style={{ fontFamily: "Poppins, sans-serif" }}>
                    {membresia.planName}
                  </p>
                </div>
                <span className="inline-flex items-center gap-1 rounded-full bg-white/15 px-2.5 py-1 text-xs font-medium">
                  <ShieldCheck className="w-3.5 h-3.5" /> Activa
                </span>
              </div>

              <div>
                <div className="flex items-baseline justify-between text-sm">
                  <span>
                    <strong className="text-lg">{membresia.creditsRemaining.toLocaleString("es-MX")}</strong>{" "}
                    <span className="text-[#c5d0c2]">de {membresia.creditsTotal.toLocaleString("es-MX")} créditos disponibles</span>
                  </span>
                </div>
                <div
                  className="mt-2 h-2 rounded-full bg-white/20 overflow-hidden"
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={avance}
                  aria-label="Créditos usados de tu membresía"
                >
                  <div className="h-full rounded-full bg-white" style={{ width: `${avance}%` }} />
                </div>
              </div>

              <div className="flex items-start gap-2.5 rounded-xl bg-white/10 p-3 text-sm">
                <CalendarClock className="w-4 h-4 mt-0.5 flex-shrink-0" />
                <p className="leading-snug">
                  Vigente hasta el <strong>{format(fin, "d 'de' MMMM 'de' yyyy", { locale: es })}</strong>
                  {" · "}
                  {diasRestantes === 0 ? "termina hoy" : diasRestantes === 1 ? "queda 1 día" : `quedan ${diasRestantes} días`}.
                  <span className="block text-[#dfe6dc] mt-0.5">
                    No se renueva ni genera cobros automáticos. Te avisaremos 5 días antes de que termine.
                  </span>
                </p>
              </div>

              <Link
                href="/especialidades"
                className="inline-flex items-center justify-center gap-2 rounded-xl bg-white text-[#3f4b3c] font-semibold text-sm h-11 px-5 hover:bg-[#f3f6f2] transition-colors"
              >
                Agendar una sesión <ArrowRight className="w-4 h-4" />
              </Link>
            </section>
          ) : (
            <section className="rounded-2xl border border-dashed border-gray-200 p-6 text-center space-y-2">
              <div className="w-11 h-11 rounded-xl bg-[#eef2ec] mx-auto flex items-center justify-center">
                <Sparkles className="w-5 h-5 text-[#5B6A57]" />
              </div>
              <p className="font-semibold text-gray-900">Aún no tienes una membresía</p>
              <p className="text-sm text-gray-500 max-w-sm mx-auto">
                Con una membresía cada sesión te cuesta menos. También puedes comprar sesiones sueltas desde tu{" "}
                <Link href="/wallet" className="text-[#5B6A57] font-medium underline underline-offset-2">wallet</Link>.
              </p>
            </section>
          )}

          <section className="space-y-3" aria-label="Planes">
            <h2 className="text-base font-semibold text-gray-900" style={{ fontFamily: "Poppins, sans-serif" }}>
              {membresia ? "Agregar más créditos" : "Elige tu membresía"}
            </h2>
            <div className="grid gap-3 sm:grid-cols-2">
              {PLANES.map((plan) => {
                const esActual = membresia?.plan === plan.id;
                return (
                  <article
                    key={plan.id}
                    className={`rounded-2xl border p-5 flex flex-col gap-4 ${
                      plan.id === "plan_pro" ? "border-[#5B6A57]" : "border-gray-200"
                    }`}
                  >
                    <div>
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="font-semibold text-gray-900">{plan.nombre}</h3>
                        {esActual && (
                          <span className="text-[11px] font-medium rounded-full bg-[#eef2ec] text-[#3f4b3c] px-2 py-0.5">
                            Tu plan
                          </span>
                        )}
                      </div>
                      <p className="mt-1">
                        <span className="text-2xl font-bold text-gray-900">{plan.precio}</span>{" "}
                        <span className="text-sm text-gray-500">MXN · pago único</span>
                      </p>
                      <p className="text-sm text-gray-500 mt-1">{plan.resumen}</p>
                    </div>
                    <ul className="space-y-1.5 text-sm text-gray-700 flex-1">
                      {plan.beneficios.map((b) => (
                        <li key={b} className="flex items-start gap-2">
                          <Check className="w-4 h-4 mt-0.5 text-[#5B6A57] flex-shrink-0" />
                          <span>{b}</span>
                        </li>
                      ))}
                    </ul>
                    <button
                      onClick={() => comprar(plan.id)}
                      disabled={comprando !== null}
                      className={`h-11 rounded-xl text-sm font-semibold transition-colors disabled:opacity-60 ${
                        plan.id === "plan_pro"
                          ? "bg-[#5B6A57] text-white hover:bg-[#4d5b4a]"
                          : "border border-[#5B6A57] text-[#3f4b3c] hover:bg-[#f3f6f2]"
                      }`}
                    >
                      {comprando === plan.id ? "Abriendo pago seguro…" : `Adquirir ${plan.nombre}`}
                    </button>
                  </article>
                );
              })}
            </div>
            <p className="text-xs text-gray-500 leading-relaxed">
              Pago seguro con Stripe en pesos mexicanos. Los créditos vencen a los 60 días naturales de la
              compra, son personales y no canjeables por dinero. Si compras de nuevo antes de que termine tu
              membresía, los créditos nuevos se suman a los que ya tienes.
            </p>
          </section>
        </div>
      </div>
    </DashboardLayout>
  );
}
