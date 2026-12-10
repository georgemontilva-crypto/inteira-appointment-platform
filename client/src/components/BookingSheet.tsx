import { useState } from "react";
import { format } from "date-fns";
import { es } from "date-fns/locale";
import { Link } from "wouter";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Check, ChevronRight, Loader2, MapPin, Star, Video, X } from "lucide-react";
import { formatLocation } from "@shared/locations";
import { toast } from "sonner";

export interface AgendaSlot {
  time: string;              // "09:00"
  durationMinutes: number;
  professionalId: number;
  professionalSlug: string | null;
  professionalName: string;
  photo: string | null;
  tier: string;
  yearsOfExperience: number | null;
  averageRating: number | null;
  totalReviews: number;
  country: string | null;
  state: string | null;
  /** Modalidades en que se ofrece este horario */
  modalities?: ("online" | "in_person")[];
  clinicCity?: string | null;
  clinicAddress?: string | null;
  specialtyName?: string | null;
  specialtySlug?: string | null;
}

/**
 * Formato que acepta la columna `appointmentDate`: "YYYY-MM-DD HH:MM:SS" en UTC.
 *
 * Un ISO con la "Z" al final (lo que devuelve toISOString) hace que MySQL
 * responda "Incorrect datetime value", así que se recorta igual que en el
 * flujo de agendar anterior.
 */
export function aMysqlDatetime(fecha: Date): string {
  return fecha.toISOString().slice(0, 19).replace("T", " ");
}

/** "09:00" sobre un día dado, en hora local. */
export function slotToDate(day: Date, time: string): Date {
  const [h, m] = time.split(":").map(Number);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m, 0, 0);
}

/**
 * Confirmación antes de apartar la cita.
 *
 * Se resume lo que se va a reservar, se avisa del costo y de la política de
 * cancelación, y no se habilita el botón hasta que la persona confirma que la
 * entendió: apartar consume créditos y conviene que nadie lo haga por accidente.
 */
export function BookingSheet({
  slot,
  day,
  sessionType,
  creditCost,
  saldo,
  onClose,
  onBooked,
}: {
  slot: AgendaSlot;
  day: Date;
  sessionType: "basic" | "premium";
  creditCost: number;
  /** Créditos disponibles de quien agenda. */
  saldo: number;
  onClose: () => void;
  onBooked: () => void;
}) {
  const [entendido, setEntendido] = useState(false);
  const inicio = slotToDate(day, slot.time);
  // Si el horario se ofrece de las dos formas, la persona elige; si no, la
  // modalidad es la única que hay. Sin dato (versión vieja) es online.
  const opciones = slot.modalities?.length ? slot.modalities : (["online"] as const);
  const [modalidad, setModalidad] = useState<"online" | "in_person">(
    opciones.length === 1 ? opciones[0] : "online"
  );
  // Antes el saldo insuficiente solo se descubría al pulsar "Apartar cita" y
  // el error mandaba a /wallet por texto. Ahora se ve desde que se abre.
  const faltan = Math.max(0, creditCost - saldo);

  const agendar = trpc.appointment.scheduleAppointment.useMutation({
    onSuccess: (r: any) => {
      toast.success(
        r?.modality === "in_person"
          ? `Cita apartada. Tu código de llegada es ${r.checkinCode}; también está en Mis citas y en tu correo.`
          : "Cita apartada. Te enviamos los detalles por correo.",
        { duration: r?.modality === "in_person" ? 10000 : 4000 }
      );
      onBooked();
    },
    onError: (err: any) =>
      toast.error(err?.message ?? "No se pudo apartar la cita", { duration: 8000 }),
  });

  const ubicacion = formatLocation(slot.country, slot.state);

  return (
    <div
      className="fixed inset-0 z-[70] flex items-end sm:items-center justify-center bg-black/50"
      onClick={onClose}
    >
      <div
        className="bg-background w-full sm:max-w-md rounded-t-2xl sm:rounded-2xl max-h-[88dvh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 pt-4 pb-2">
          <h2 className="font-bold text-lg" style={{ fontFamily: "Poppins, sans-serif" }}>
            Confirma tu cita
          </h2>
          <button
            onClick={onClose}
            aria-label="Cerrar"
            className="p-1.5 rounded-full hover:bg-muted transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="px-5 pb-[calc(1.25rem+env(safe-area-inset-bottom,0px))] space-y-5">
          {/* Asesor */}
          <div className="flex items-center gap-3">
            {slot.photo ? (
              <img
                src={slot.photo}
                alt={slot.professionalName}
                className="w-14 h-14 rounded-xl object-cover object-top flex-shrink-0"
              />
            ) : (
              <div className="w-14 h-14 rounded-xl gradient-brand flex items-center justify-center text-white text-xl font-bold flex-shrink-0">
                {slot.professionalName.charAt(0).toUpperCase()}
              </div>
            )}
            <div className="min-w-0">
              <p className="font-semibold truncate">{slot.professionalName}</p>
              <div className="flex items-center gap-2 text-[12px] text-muted-foreground">
                {slot.averageRating != null && slot.totalReviews > 0 && (
                  <span className="flex items-center gap-0.5">
                    <Star className="w-3 h-3 fill-amber-400 text-amber-400" />
                    {slot.averageRating.toFixed(1)}
                  </span>
                )}
                {slot.yearsOfExperience ? <span>{slot.yearsOfExperience} años</span> : null}
              </div>
              {ubicacion && (
                <p className="text-[11px] text-muted-foreground truncate">{ubicacion}</p>
              )}
            </div>
          </div>

          {/* Modalidad: se elige solo si el horario se ofrece de las dos formas */}
          {opciones.length > 1 ? (
            <div className="space-y-2">
              <p className="text-sm font-medium">¿Cómo quieres tu sesión?</p>
              <div className="grid grid-cols-2 gap-2">
                {([
                  { v: "online", label: "Online", detalle: "Videollamada", Icon: Video },
                  { v: "in_person", label: "Presencial", detalle: slot.clinicCity ?? "En consultorio", Icon: MapPin },
                ] as const).map(({ v, label, detalle, Icon }) => {
                  const activa = modalidad === v;
                  return (
                    <button
                      key={v}
                      type="button"
                      aria-pressed={activa}
                      onClick={() => setModalidad(v)}
                      className={`flex items-center gap-2.5 rounded-xl border px-3 py-2.5 text-left transition-colors ${
                        activa ? "border-primary bg-primary/5" : "border-border hover:border-primary/40"
                      }`}
                    >
                      <Icon className={`w-4 h-4 flex-shrink-0 ${activa ? "text-primary" : "text-muted-foreground"}`} />
                      <span className="min-w-0">
                        <span className="block text-sm font-medium">{label}</span>
                        <span className="block text-[11px] text-muted-foreground truncate">{detalle}</span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}

          {modalidad === "in_person" && slot.clinicAddress && (
            <div className="flex gap-2.5 rounded-xl bg-primary/5 border border-primary/15 px-4 py-3">
              <MapPin className="w-4 h-4 text-primary flex-shrink-0 mt-0.5" />
              <div className="text-sm leading-snug">
                <p className="font-medium">Sesión en consultorio</p>
                <p className="text-muted-foreground">{slot.clinicAddress}</p>
                <p className="text-[11px] text-muted-foreground mt-1">
                  Al apartar recibes un código de 4 dígitos: dáselo a tu especialista al llegar.
                </p>
              </div>
            </div>
          )}

          {/* Detalle de la cita */}
          <dl className="rounded-xl border border-border divide-y divide-border text-sm">
            <div className="flex justify-between gap-4 px-4 py-2.5">
              <dt className="text-muted-foreground">Fecha</dt>
              <dd className="font-medium text-right first-letter:uppercase">
                {format(inicio, "EEEE d 'de' MMMM", { locale: es })}
              </dd>
            </div>
            <div className="flex justify-between gap-4 px-4 py-2.5">
              <dt className="text-muted-foreground">Hora</dt>
              <dd className="font-medium">
                {format(inicio, "HH:mm")} · {slot.durationMinutes} min
              </dd>
            </div>
            <div className="flex justify-between gap-4 px-4 py-2.5">
              <dt className="text-muted-foreground">Sesión</dt>
              <dd className="font-medium">
                {sessionType === "premium" ? "Premium" : "Básica"}
              </dd>
            </div>
            <div className="flex justify-between gap-4 px-4 py-2.5">
              <dt className="text-muted-foreground">Costo</dt>
              <dd className="font-semibold">{creditCost.toLocaleString("es-MX")} créditos</dd>
            </div>
            <div className="flex justify-between gap-4 px-4 py-2.5">
              <dt className="text-muted-foreground">Tu saldo</dt>
              <dd className={faltan > 0 ? "font-medium text-amber-600" : "font-medium"}>
                {saldo.toLocaleString("es-MX")} créditos
              </dd>
            </div>
          </dl>

          {slot.professionalSlug && (
            <Link
              href={`/profesional/${slot.professionalSlug}`}
              className="flex items-center justify-between rounded-xl border border-border px-4 py-3 text-sm hover:bg-muted/40 transition-colors"
            >
              <span>Ver el perfil de {slot.professionalName.split(" ")[0]}</span>
              <ChevronRight className="w-4 h-4 text-muted-foreground" />
            </Link>
          )}

          {/* Política de cancelación */}
          <div className="rounded-xl bg-muted/40 p-4 space-y-3">
            <p className="text-[13px] text-muted-foreground leading-snug">
              Los créditos quedan retenidos al apartar y se cobran cuando la sesión
              ocurre. Puedes cancelar sin costo hasta 4 horas antes; con menos de 4
              horas se descuentan $100 MXN y el resto se reintegra en créditos con
              vigencia de 15 días. Si no te conectas dentro de los 10 minutos desde
              el inicio, la sesión se cierra y se cobra completa.
            </p>
            <label className="flex items-start gap-2.5 text-sm cursor-pointer">
              <span
                className={`mt-0.5 w-5 h-5 rounded-md border flex items-center justify-center flex-shrink-0 transition-colors ${
                  entendido ? "bg-primary border-primary" : "border-border bg-background"
                }`}
              >
                {entendido && <Check className="w-3.5 h-3.5 text-primary-foreground" />}
              </span>
              <input
                type="checkbox"
                className="sr-only"
                checked={entendido}
                onChange={(e) => setEntendido(e.target.checked)}
              />
              <span className="text-muted-foreground leading-snug">
                Entiendo la política de cancelación.
              </span>
            </label>
          </div>

          {faltan > 0 ? (
            <div className="space-y-2">
              <p className="text-[13px] text-amber-700 leading-snug">
                Te faltan {faltan.toLocaleString("es-MX")} créditos para esta sesión.
              </p>
              <Button asChild className="w-full h-12 text-base">
                <Link href="/wallet">Recargar créditos</Link>
              </Button>
            </div>
          ) : (
          <Button
            className="w-full h-12 text-base"
            disabled={!entendido || agendar.isPending}
            onClick={() =>
              agendar.mutate({
                professionalId: slot.professionalId,
                appointmentDate: aMysqlDatetime(inicio),
                sessionType,
                timezoneOffset: -new Date().getTimezoneOffset(),
                modality: modalidad,
              })
            }
          >
            {agendar.isPending ? (
              <>
                <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                Apartando…
              </>
            ) : (
              "Apartar cita"
            )}
          </Button>
          )}
        </div>
      </div>
    </div>
  );
}
