import { useState } from "react";
import { format } from "date-fns";
import { es } from "date-fns/locale";
import { trpc } from "@/lib/trpc";
import { parseLocalDate } from "@/lib/utils";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { PROFESSIONAL_PENALTY_MXN } from "@shared/policies";

type Decision = "held" | "professional_absent" | "user_absent" | "both_absent" | "refund";

const OPCIONES: { decision: Decision; titulo: string; efecto: string }[] = [
  { decision: "held", titulo: "La sesión se realizó", efecto: "Se cobra al cliente y el asesor recibe su 70%." },
  { decision: "professional_absent", titulo: "Faltó el asesor", efecto: `Reintegro del 100% al cliente (15 días) y cargo de $${PROFESSIONAL_PENALTY_MXN} al asesor.` },
  { decision: "user_absent", titulo: "Faltó el cliente", efecto: "Se cobra como realizada: 70% asesor, 30% Inteira." },
  { decision: "both_absent", titulo: "Faltaron los dos", efecto: `El cliente pierde sus créditos y el asesor paga $${PROFESSIONAL_PENALTY_MXN}; todo queda a favor de Inteira.` },
  { decision: "refund", titulo: "Falló la plataforma", efecto: "Reembolso completo al cliente, sin cargos para nadie." },
];

const ROL: Record<string, string> = { user: "Cliente", professional: "Asesor", unknown: "Sin identificar" };

function hora(v: string | Date | null | undefined) {
  return v ? format(parseLocalDate(v as any), "HH:mm:ss") : "—";
}

/**
 * Citas online cuya asistencia el sistema no pudo decidir con certeza. No
 * mueven dinero hasta que alguien del equipo elige qué pasó; cada opción
 * aplica exactamente la misma regla que se habría aplicado en automático.
 */
export function AttendanceReviews() {
  const utils = trpc.useUtils();
  const { data: citas } = trpc.admin.listAttendanceReviews.useQuery();
  const [abierta, setAbierta] = useState<number | null>(null);

  const resolver = trpc.admin.resolveAttendanceReview.useMutation({
    onSuccess: () => {
      toast.success("Cita resuelta");
      setAbierta(null);
      utils.admin.listAttendanceReviews.invalidate();
      utils.admin.invalidate();
    },
    onError: (e) => toast.error(e.message),
  });

  if (!citas || citas.length === 0) return null;

  return (
    <section className="space-y-3">
      <div>
        <h3 className="text-lg font-semibold">Asistencia por revisar ({citas.length})</h3>
        <p className="text-sm text-muted-foreground">
          El sistema no pudo confirmar quién se conectó. Estas citas no se cobran ni se pagan hasta que
          las resuelvas.
        </p>
      </div>
      <div className="space-y-2">
        {citas.map((c: any) => (
          <div key={c.id} className="rounded-xl border border-amber-200 bg-amber-50/50 p-4 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-start gap-2 justify-between">
              <div className="text-sm min-w-0">
                <p className="font-medium">
                  #{c.id} · {c.userName ?? c.userEmail} con {c.professionalName ?? c.professionalEmail}
                </p>
                <p className="text-xs text-muted-foreground">
                  {format(parseLocalDate(c.appointmentDate), "EEEE d MMM yyyy · HH:mm", { locale: es })}
                </p>
                <p className="text-xs text-amber-800 mt-1">Motivo: {c.attendanceNote ?? "sin detalle"}</p>
              </div>
              <Button size="sm" variant="outline" onClick={() => setAbierta(abierta === c.id ? null : c.id)}>
                {abierta === c.id ? "Cerrar" : "Resolver"}
              </Button>
            </div>

            <div className="text-xs text-muted-foreground grid sm:grid-cols-2 gap-x-6 gap-y-1">
              <p>Cliente pulsó «Entrar»: <strong>{hora(c.userJoinedAt)}</strong></p>
              <p>Asesor pulsó «Entrar»: <strong>{hora(c.professionalJoinedAt)}</strong></p>
              {(c.presence ?? []).length === 0 ? (
                <p className="sm:col-span-2">Conexiones registradas en la sala: ninguna.</p>
              ) : (
                (c.presence as any[]).map((p, i) => (
                  <p key={i}>
                    {ROL[p.role] ?? p.role} en la sala: <strong>{hora(p.joinedAt)}</strong> – <strong>{hora(p.leftAt)}</strong>
                  </p>
                ))
              )}
            </div>

            {abierta === c.id && (
              <div className="grid gap-2 sm:grid-cols-2">
                {OPCIONES.map((o) => (
                  <button
                    key={o.decision}
                    disabled={resolver.isPending}
                    onClick={() => {
                      if (window.confirm(`${o.titulo}\n\n${o.efecto}\n\n¿Aplicar a la cita #${c.id}? No se puede deshacer.`)) {
                        resolver.mutate({ appointmentId: c.id, decision: o.decision });
                      }
                    }}
                    className="text-left rounded-lg border border-amber-200 bg-white px-3 py-2 hover:bg-amber-50 transition-colors disabled:opacity-50"
                  >
                    <p className="text-sm font-semibold">{o.titulo}</p>
                    <p className="text-xs text-muted-foreground">{o.efecto}</p>
                  </button>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}
