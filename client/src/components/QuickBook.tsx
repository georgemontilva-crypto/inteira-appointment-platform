import { useMemo, useState } from "react";
import { addDays, format } from "date-fns";
import { useLocation } from "wouter";
import { ArrowRight, CalendarClock } from "lucide-react";
import { trpc } from "@/lib/trpc";
import { BookingSheet, type AgendaSlot } from "@/components/BookingSheet";
import { SlotList } from "@/components/SlotList";
import { useCostoSesion } from "@/hooks/useCostoSesion";

const POR_DIA = 3;

/**
 * Agendar desde el inicio: los próximos horarios libres, de hoy y de mañana.
 * Un toque abre la confirmación y otro aparta. Antes había que pasar por
 * Explorar, la especialidad y el especialista para llegar a un horario.
 */
export default function QuickBook() {
  const [, navigate] = useLocation();
  const utils = trpc.useUtils();
  const { tipoDe, costoDe, saldo } = useCostoSesion();
  const [especialidadId, setEspecialidadId] = useState<number | null>(null);
  const [elegido, setElegido] = useState<{ slot: AgendaSlot; day: Date } | null>(null);

  const hoy = useMemo(() => new Date(), []);
  const manana = useMemo(() => addDays(hoy, 1), [hoy]);
  const comun = {
    specialtyId: especialidadId ?? undefined,
    modality: "any" as const,
    timezoneOffset: -new Date().getTimezoneOffset(),
  };
  const qHoy = trpc.appointment.searchSessions.useQuery({ date: format(hoy, "yyyy-MM-dd"), ...comun }, { staleTime: 60_000 });
  const qManana = trpc.appointment.searchSessions.useQuery({ date: format(manana, "yyyy-MM-dd"), ...comun }, { staleTime: 60_000 });

  const { data: especialidades } = trpc.specialty.getAll.useQuery(undefined, { staleTime: 5 * 60_000 });
  const chips = useMemo(
    () =>
      ((especialidades ?? []) as any[])
        .filter((e) => (e.professionalCount ?? 1) > 0)
        .map((e) => ({ id: Number(e.id), name: String(e.name) })),
    [especialidades]
  );

  const grupos = [
    { etiqueta: "Hoy", day: hoy, slots: ((qHoy.data?.slots ?? []) as AgendaSlot[]).slice(0, POR_DIA) },
    { etiqueta: "Mañana", day: manana, slots: ((qManana.data?.slots ?? []) as AgendaSlot[]).slice(0, POR_DIA) },
  ].filter((g) => g.slots.length > 0);

  const cargando = qHoy.isLoading || qManana.isLoading;
  const fallo = qHoy.isError && qManana.isError;
  const verTodo = () => navigate("/sesiones");

  return (
    <section aria-labelledby="quickbook-titulo" className="bg-white rounded-2xl border border-gray-100 shadow-sm p-4 space-y-3">
      <div className="flex items-center justify-between gap-3">
        <h2 id="quickbook-titulo" className="text-sm font-bold text-gray-900 flex items-center gap-2">
          <CalendarClock className="w-4 h-4 text-[#5B6A57]" aria-hidden="true" />
          Próximos horarios
        </h2>
        <button onClick={verTodo} className="text-xs text-gray-500 hover:text-[#5B6A57] flex items-center gap-1 min-h-[32px]">
          Ver todos <ArrowRight className="w-3 h-3" />
        </button>
      </div>

      {chips.length > 1 && (
        <div className="flex gap-2 overflow-x-auto scrollbar-none -mx-4 px-4" role="group" aria-label="Filtrar por especialidad">
          {[{ id: null as number | null, name: "Todas" }, ...chips].map((c) => {
            const activa = especialidadId === c.id;
            return (
              <button
                key={c.id ?? "todas"}
                onClick={() => setEspecialidadId(c.id)}
                aria-pressed={activa}
                className={`flex-shrink-0 h-8 px-3 rounded-full text-xs font-medium border transition-colors ${
                  activa ? "bg-[#5B6A57] text-white border-[#5B6A57]" : "bg-white text-gray-600 border-gray-200 hover:border-[#5B6A57]/40"
                }`}
              >
                {c.name}
              </button>
            );
          })}
        </div>
      )}

      {cargando ? (
        <div className="space-y-2" aria-hidden="true">
          {[1, 2, 3].map((i) => (
            <div key={i} className="h-[64px] rounded-xl bg-gray-100 animate-pulse" />
          ))}
        </div>
      ) : fallo ? (
        <div className="rounded-xl bg-gray-50 p-4 text-center">
          <p className="text-sm text-gray-600">No pudimos cargar los horarios.</p>
          <button onClick={() => { qHoy.refetch(); qManana.refetch(); }} className="mt-1 text-sm font-medium text-[#5B6A57] hover:underline">
            Reintentar
          </button>
        </div>
      ) : grupos.length === 0 ? (
        <div className="rounded-xl bg-gray-50 p-4 text-center">
          <p className="text-sm text-gray-600">No hay horarios libres hoy ni mañana.</p>
          <button onClick={verTodo} className="mt-1 text-sm font-medium text-[#5B6A57] hover:underline">
            Buscar en otros días
          </button>
        </div>
      ) : (
        grupos.map((g) => (
          <div key={g.etiqueta} className="space-y-1.5">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-gray-400">{g.etiqueta}</p>
            <SlotList
              slots={g.slots}
              costoDe={costoDe}
              onElegir={(slot) => setElegido({ slot, day: g.day })}
              mostrarEspecialidad={especialidadId === null}
            />
          </div>
        ))
      )}

      {elegido && (
        <BookingSheet
          slot={elegido.slot}
          day={elegido.day}
          sessionType={tipoDe(elegido.slot.tier)}
          creditCost={costoDe(elegido.slot.tier)}
          saldo={saldo}
          onClose={() => setElegido(null)}
          onBooked={() => {
            setElegido(null);
            qHoy.refetch();
            qManana.refetch();
            utils.user.getAppointments.invalidate();
            utils.user.getWallet.invalidate();
          }}
        />
      )}
    </section>
  );
}
