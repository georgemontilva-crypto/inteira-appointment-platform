import { format } from "date-fns";
import { es } from "date-fns/locale";
import { AlertTriangle, RefreshCw, ShieldCheck } from "lucide-react";
import { trpc } from "@/lib/trpc";

/** Nombre legible de cada tipo de evento. */
const TIPOS: Record<string, string> = {
  login_failed: "Contraseña incorrecta",
  login_locked: "Cuenta bloqueada por intentos",
  otp_failed: "Código incorrecto",
  otp_locked: "Códigos anulados por intentos",
  rate_limited: "Límite de peticiones alcanzado",
  csrf_blocked: "Petición desde otro sitio bloqueada",
  admin_forbidden: "Intento de entrar al admin sin permiso",
  upload_rejected: "Archivo rechazado",
  webhook_bad_signature: "Aviso de pago sin firma válida",
  file_access_denied: "Documento privado sin permiso",
  config_warning: "Configuración",
};

/**
 * Actividad sospechosa: lo que el servidor bloqueó o detectó. Si una misma
 * conexión acumula 10 eventos en 15 minutos, los administradores reciben un
 * aviso en la campana.
 */
export default function SecurityPanel() {
  const { data, isLoading, refetch, isFetching } = trpc.admin.getSecurityOverview.useQuery(undefined, {
    refetchInterval: 60_000,
  });

  return (
    <div className="space-y-5 max-w-4xl">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold" style={{ fontFamily: "Poppins, sans-serif" }}>Seguridad</h2>
          <p className="text-sm text-muted-foreground mt-0.5">
            Lo que el sistema bloqueó o detectó. Con 10 eventos de una misma conexión en 15 minutos te llega un aviso.
          </p>
        </div>
        <button
          onClick={() => refetch()}
          disabled={isFetching}
          className="flex-shrink-0 h-9 px-3 rounded-lg border border-border text-sm flex items-center gap-1.5 hover:bg-muted disabled:opacity-60"
        >
          <RefreshCw className={`w-4 h-4 ${isFetching ? "animate-spin" : ""}`} />
          Actualizar
        </button>
      </div>

      {(data?.avisosConfiguracion?.length ?? 0) > 0 && (
        <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4 space-y-1.5" role="alert">
          <p className="text-sm font-semibold text-amber-900 flex items-center gap-2">
            <AlertTriangle className="w-4 h-4" /> Revisa la configuración del servidor
          </p>
          <ul className="text-sm text-amber-900 list-disc pl-5 space-y-0.5">
            {data!.avisosConfiguracion.map((a) => <li key={a}>{a}</li>)}
          </ul>
        </div>
      )}

      <div className="grid sm:grid-cols-2 gap-3">
        <div className="rounded-2xl border border-border bg-white p-4">
          <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-2">Últimas 24 horas</p>
          {isLoading ? (
            <div className="h-16 bg-muted animate-pulse rounded-lg" />
          ) : (data?.resumen24h.length ?? 0) === 0 ? (
            <p className="text-sm text-muted-foreground flex items-center gap-2"><ShieldCheck className="w-4 h-4 text-emerald-600" /> Sin eventos.</p>
          ) : (
            <ul className="space-y-1.5 text-sm">
              {data!.resumen24h.map((r) => (
                <li key={r.type} className="flex justify-between gap-3">
                  <span>{TIPOS[r.type] ?? r.type}</span>
                  <span className="font-semibold tabular-nums">{r.n}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="rounded-2xl border border-border bg-white p-4">
          <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-2">Conexiones con más eventos (24 h)</p>
          {(data?.ipsFrecuentes.length ?? 0) === 0 ? (
            <p className="text-sm text-muted-foreground">Ninguna.</p>
          ) : (
            <ul className="space-y-1.5 text-sm">
              {data!.ipsFrecuentes.map((r) => (
                <li key={r.ip} className="flex justify-between gap-3">
                  <span className="font-mono text-xs break-all">{r.ip}</span>
                  <span className="font-semibold tabular-nums">{r.n}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      <div className="rounded-2xl border border-border bg-white overflow-hidden">
        <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider px-4 pt-4 pb-2">Eventos recientes</p>
        {(data?.eventos.length ?? 0) === 0 ? (
          <p className="text-sm text-muted-foreground px-4 pb-4">Todavía no hay eventos registrados.</p>
        ) : (
          <ul className="divide-y divide-border">
            {data!.eventos.map((e) => (
              <li key={e.id} className="px-4 py-2.5 text-sm">
                <div className="flex justify-between gap-3">
                  <span className="font-medium">{TIPOS[e.type] ?? e.type}</span>
                  <span className="text-xs text-muted-foreground flex-shrink-0">
                    {format(new Date(e.createdAt), "d MMM HH:mm", { locale: es })}
                  </span>
                </div>
                <p className="text-xs text-muted-foreground break-all mt-0.5">
                  {[e.ip, e.email, e.path, e.detail].filter(Boolean).join(" · ")}
                </p>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
