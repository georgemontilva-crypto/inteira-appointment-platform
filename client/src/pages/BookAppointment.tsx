import BrandLoader from "@/components/BrandLoader";
import { useState, useMemo, useEffect } from "react";
import { trpc } from "@/lib/trpc";
import { PRICING } from "@/lib/pricing";
import { useAuth } from "@/_core/hooks/useAuth";
import { getLoginUrl } from "@/const";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Link, useRoute, useLocation } from "wouter";
import DashboardLayout from "../components/DashboardLayout";
import { toast } from "sonner";
import {
  Clock, Video, CheckCircle2, Calendar as CalendarIcon,
  AlertCircle, Star, Wallet, Sparkles, MapPin,
} from "lucide-react";
import { format, addMinutes, addDays, isBefore, startOfDay } from "date-fns";
import { DayStrip } from "@/components/DayStrip";
import { es } from "date-fns/locale";


export default function BookAppointment() {
  const [, params] = useRoute("/agendar/:id");
  const [, navigate] = useLocation();
  const professionalId = parseInt(params?.id ?? "0");

  const { isAuthenticated, loading } = useAuth();
  // Hoy elegido de entrada: los horarios aparecen sin un toque previo.
  const [selectedDate, setSelectedDate] = useState<Date | undefined>(() => startOfDay(new Date()));
  const [selectedSlot, setSelectedSlot] = useState<string | null>(null);
  const [sessionType, setSessionType] = useState<"basic" | "premium">("basic");

  const [policyAccepted, setPolicyAccepted] = useState(false);
  const [step, setStep] = useState<"date" | "time" | "confirm" | "done">("date");
  const [confirmedVideoLink, setConfirmedVideoLink] = useState<string | null>(null);
  const [modalidad, setModalidad] = useState<"online" | "in_person">("online");
  const [codigoLlegada, setCodigoLlegada] = useState<string | null>(null);

  const SESSION_INFO = {
    basic:   { label: "Sesión Básica",   duration: "60 min", credits: PRICING.SESSION_BASIC_MXN,   memberCredits: PRICING.SESSION_BASIC_MEMBER_MXN  },
    premium: { label: "Sesión Premium",  duration: "60 min", credits: PRICING.SESSION_PREMIUM_MXN, memberCredits: PRICING.SESSION_PREMIUM_MEMBER_MXN },
  } as const;
  const SESSION_DURATION_MINUTES = { basic: 60, premium: 60 } as const;

  // Membership + wallet queries
  const { data: wallet } = trpc.user.getWallet.useQuery(undefined, { enabled: isAuthenticated });
  const { data: membershipData } = trpc.user.hasActiveMembership.useQuery(undefined, { enabled: isAuthenticated });
  const hasMembership = membershipData?.active ?? false;
  const SESSION_COST = hasMembership ? SESSION_INFO[sessionType].memberCredits : SESSION_INFO[sessionType].credits;
  const saldo = Number(wallet?.balance ?? 0);
  const hasEnoughCredits = saldo >= SESSION_COST;
  // El aviso de saldo solo se decide cuando ya se sabe el saldo, para no
  // mostrarlo un instante a quien sí tiene créditos.
  const sinSaldo = wallet !== undefined && !hasEnoughCredits;

  const { data: professional } = trpc.professional.getById.useQuery(
    { id: professionalId },
    { enabled: professionalId > 0 }
  );

  // Modalidades que ofrece de verdad este asesor (presencial solo con
  // consultorio aprobado). Si ofrece una sola, se elige sola.
  const modalidades = useMemo(() => {
    const p: any = professional;
    if (!p) return ["online"] as ("online" | "in_person")[];
    const m: ("online" | "in_person")[] = [];
    if (p.offersOnline !== false) m.push("online");
    if (p.offersInPerson) m.push("in_person");
    return m.length ? m : (["online"] as ("online" | "in_person")[]);
  }, [professional]);
  useEffect(() => {
    if (!modalidades.includes(modalidad)) setModalidad(modalidades[0]);
  }, [modalidades]); // eslint-disable-line react-hooks/exhaustive-deps

  // Filter session types based on professional tier
  const availableSessionTypes = useMemo(() => {
    if (!professional) return ["basic", "premium"] as const;
    if (professional.tier === "basic") return ["basic"] as const;
    if (professional.tier === "pro") return ["premium"] as const;
    return ["basic", "premium"] as const;
  }, [professional?.tier]);

  // Auto-select when only one option is available
  useEffect(() => {
    if (availableSessionTypes.length === 1) {
      setSessionType(availableSessionTypes[0]);
    }
  }, [availableSessionTypes]);

  const { data: availableSlots, isLoading: loadingSlots } = trpc.appointment.getAvailableSlots.useQuery(
    {
      professionalId,
      date: selectedDate ? format(selectedDate, "yyyy-MM-dd") : "",
      sessionType,
      timezoneOffset: new Date().getTimezoneOffset() * -1,
      modality: modalidad,
    },
    { enabled: !!selectedDate && professionalId > 0 }
  );

  const bookMutation = trpc.appointment.scheduleAppointment.useMutation({
    onSuccess: (data) => {
      setConfirmedVideoLink((data as any)?.videoCallLink ?? null);
      setCodigoLlegada((data as any)?.checkinCode ?? null);
      setStep("done");
      toast.success("¡Cita agendada exitosamente!");
    },
    onError: (err: { message?: string }) => {
      toast.error(err.message ?? "Error al agendar la cita");
    },
  });

  const handleSessionTypeChange = (type: "basic" | "premium") => {
    setSessionType(type);
    setSelectedSlot(null);
    if (selectedDate) setStep("time");
  };

  const handleDateSelect = (date: Date | undefined) => {
    setSelectedDate(date);
    setSelectedSlot(null);
    setPolicyAccepted(false);
    if (date) setStep("time");
  };

  const handleSlotSelect = (slot: string) => {
    setSelectedSlot(slot);
    setStep("confirm");
  };

  // Horas en formato de 24 h, igual que en el resto de la app y en los correos.
  const to12Hour = (time24: string): string => time24.slice(0, 5);

  const handleConfirm = () => {
    if (!selectedDate || !selectedSlot) return;
    const [hours, minutes] = selectedSlot.split(":").map(Number);
    const pad = (n: number) => String(n).padStart(2, "0");
    const localISO = `${selectedDate.getFullYear()}-${pad(selectedDate.getMonth() + 1)}-${pad(selectedDate.getDate())}T${pad(hours)}:${pad(minutes)}:00`;
    const utcDate = new Date(localISO);
    const mysqlDatetime = utcDate.toISOString().slice(0, 19).replace("T", " ");

    bookMutation.mutate({
      professionalId,
      appointmentDate: mysqlDatetime,
      sessionType,
      timezoneOffset: new Date().getTimezoneOffset() * -1,
      modality: modalidad,
    });
  };

  // Disable past dates and dates less than 10 minutes from now
  const disabledDays = (date: Date) => {
    const minDate = addMinutes(new Date(), 10);
    return isBefore(startOfDay(date), startOfDay(minDate));
  };

  if (loading) {
    return (
      <BrandLoader />
    );
  }

  if (!isAuthenticated) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <Card className="max-w-sm w-full mx-4">
          <CardContent className="p-8 text-center space-y-4">
            <AlertCircle className="w-12 h-12 text-primary mx-auto" />
            <h2 className="text-xl font-bold">Inicia sesión para agendar</h2>
            <p className="text-muted-foreground text-sm">Necesitas una cuenta para agendar citas con especialistas.</p>
            <a href={getLoginUrl()}>
              <Button className="w-full gradient-brand text-white border-0">Iniciar sesión</Button>
            </a>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (step === "done") {
    return (
      <DashboardLayout>
        <div className="bg-white">
          <div className="max-w-md mx-auto w-full px-4 py-10 text-center space-y-6">
            <div className="w-16 h-16 rounded-full bg-emerald-50 flex items-center justify-center mx-auto">
              <CheckCircle2 className="w-8 h-8 text-emerald-600" />
            </div>
            <div>
              <h1 className="text-xl font-semibold">Cita confirmada</h1>
              <p className="text-sm text-muted-foreground mt-1.5">
                {modalidad === "in_person"
                  ? "Te enviamos la dirección y tu código de llegada por correo."
                  : "Te enviamos la confirmación por correo. El acceso a la videollamada está en Citas."}
              </p>
            </div>
            {selectedDate && selectedSlot && (
              <div className="rounded-2xl bg-muted/60 p-4 text-left space-y-2.5 text-sm">
                <div className="flex items-center gap-2.5">
                  <CalendarIcon className="w-4 h-4 text-primary flex-shrink-0" />
                  <span className="first-letter:uppercase">{format(selectedDate, "EEEE d 'de' MMMM", { locale: es })} · {to12Hour(selectedSlot)} h</span>
                </div>
                <div className="flex items-center gap-2.5">
                  <Clock className="w-4 h-4 text-primary flex-shrink-0" />
                  <span>{SESSION_INFO[sessionType].label} con {professional?.user?.name ?? "tu especialista"}</span>
                </div>
                {modalidad === "in_person" ? (
                  <div className="flex items-start gap-2.5">
                    <MapPin className="w-4 h-4 text-primary mt-0.5 flex-shrink-0" />
                    <span>{(professional as any)?.clinic?.address ?? "En consultorio"}</span>
                  </div>
                ) : (
                  <div className="flex items-center gap-2.5">
                    <Video className="w-4 h-4 text-primary flex-shrink-0" />
                    <span>Videollamada desde la app</span>
                  </div>
                )}
              </div>
            )}
            {modalidad === "in_person" && codigoLlegada && (
              <div className="rounded-2xl border border-primary/25 p-4">
                <p className="text-sm text-muted-foreground">Tu código de llegada</p>
                <p className="text-3xl font-bold tracking-[0.4em] tabular-nums mt-1">{codigoLlegada}</p>
                <p className="text-xs text-muted-foreground mt-2">Dáselo a tu especialista al llegar al consultorio.</p>
              </div>
            )}
            <div className="space-y-2">
              <Button asChild className="w-full h-11 gradient-brand text-white border-0">
                <Link href="/citas">Ver mis citas</Link>
              </Button>
              <Button asChild variant="ghost" className="w-full h-11 text-primary">
                <Link href="/dashboard">Volver al inicio</Link>
              </Button>
            </div>
          </div>
        </div>
      </DashboardLayout>
    );
  }

  const info = SESSION_INFO[sessionType];
  const foto = (professional as any)?.profilePhoto ?? (professional as any)?.user?.profileImage ?? null;
  const conResenas = Number(professional?.totalReviews ?? 0) > 0 && professional?.averageRating != null;
  const diaElegido = selectedDate ?? startOfDay(new Date());

  return (
    <DashboardLayout>
      <div className="bg-white flex flex-col">
        <div className="flex-1 max-w-2xl mx-auto w-full px-4 md:px-6 pt-5 pb-6 space-y-6">
          {/* ── Con quién y qué se aparta ── */}
          <header className="flex items-center gap-3">
            {foto ? (
              <img src={foto} alt="" className="w-14 h-14 rounded-2xl object-cover object-top flex-shrink-0" />
            ) : (
              <div className="w-14 h-14 rounded-2xl gradient-brand flex items-center justify-center text-white text-xl font-semibold flex-shrink-0">
                {professional?.user?.name?.charAt(0) ?? "·"}
              </div>
            )}
            <div className="min-w-0 flex-1">
              <p className="text-xs text-muted-foreground">Agendar con</p>
              <h1 className="text-lg font-semibold leading-tight truncate">{professional?.user?.name ?? "Cargando…"}</h1>
              <div className="flex items-center gap-x-2 gap-y-0.5 flex-wrap text-xs text-muted-foreground mt-0.5">
                {conResenas && (
                  <span className="flex items-center gap-0.5">
                    <Star className="w-3 h-3 fill-amber-400 text-amber-400" />
                    {Number(professional!.averageRating).toFixed(1)}
                    <span>({professional!.totalReviews})</span>
                  </span>
                )}
                <span>{info.label} · {info.duration}</span>
                <span className="font-semibold text-foreground">
                  {hasMembership && <span className="line-through font-normal text-muted-foreground mr-1">{info.credits}</span>}
                  {SESSION_COST.toLocaleString("es-MX")} créditos
                </span>
              </div>
            </div>
          </header>

          {sinSaldo ? (
            /* ── Sin créditos suficientes: primero recargar ── */
            <section className="rounded-2xl border border-border p-5 text-center space-y-3" aria-live="polite">
              <div className="w-12 h-12 rounded-2xl bg-primary/10 text-primary flex items-center justify-center mx-auto">
                <Wallet className="w-6 h-6" />
              </div>
              <div>
                <h2 className="text-base font-semibold">Necesitas créditos para agendar</h2>
                <p className="text-sm text-muted-foreground mt-1">
                  Esta sesión cuesta {SESSION_COST.toLocaleString("es-MX")} créditos y tienes {saldo.toLocaleString("es-MX")}.
                  Te faltan {(SESSION_COST - saldo).toLocaleString("es-MX")}.
                </p>
              </div>
              <Button asChild className="w-full h-11 gradient-brand text-white border-0">
                <Link href="/wallet">Recargar créditos</Link>
              </Button>
              <p className="text-xs text-muted-foreground">Al volver, podrás elegir fecha y hora aquí mismo.</p>
            </section>
          ) : (
            <>
              {/* ── Modalidad, solo si el especialista ofrece las dos ── */}
              {modalidades.length > 1 && (
                <section aria-labelledby="modalidad-titulo" className="space-y-2">
                  <h2 id="modalidad-titulo" className="text-sm font-semibold">¿Cómo quieres tu sesión?</h2>
                  <div className="grid grid-cols-2 gap-1 rounded-xl bg-muted p-1" role="radiogroup" aria-labelledby="modalidad-titulo">
                    {([
                      { v: "online", label: "Online", Icon: Video },
                      { v: "in_person", label: "Presencial", Icon: MapPin },
                    ] as const).map(({ v, label, Icon }) => (
                      <button
                        key={v}
                        type="button"
                        role="radio"
                        aria-checked={modalidad === v}
                        onClick={() => { setModalidad(v); setSelectedSlot(null); setPolicyAccepted(false); }}
                        className={`h-10 rounded-lg flex items-center justify-center gap-2 text-sm font-medium transition-colors ${
                          modalidad === v ? "bg-white text-foreground shadow-sm" : "text-muted-foreground"
                        }`}
                      >
                        <Icon className="w-4 h-4" />
                        {label}
                      </button>
                    ))}
                  </div>
                  {modalidad === "in_person" && (professional as any)?.clinic?.address && (
                    <p className="text-xs text-muted-foreground flex items-start gap-1">
                      <MapPin className="w-3 h-3 mt-0.5 flex-shrink-0" />
                      {(professional as any).clinic.address}
                    </p>
                  )}
                </section>
              )}

              {/* ── Fecha ── */}
              <section aria-labelledby="fecha-titulo" className="space-y-2">
                <h2 id="fecha-titulo" className="text-sm font-semibold">Fecha</h2>
                <DayStrip value={diaElegido} onChange={(d) => handleDateSelect(d)} days={30} />
              </section>

              {/* ── Hora ── */}
              <section aria-labelledby="hora-titulo" className="space-y-2">
                <h2 id="hora-titulo" className="text-sm font-semibold">
                  Hora <span className="font-normal text-muted-foreground">· {format(diaElegido, "EEEE d 'de' MMMM", { locale: es })}</span>
                </h2>
                {loadingSlots ? (
                  <div className="grid grid-cols-3 sm:grid-cols-4 gap-2" aria-hidden="true">
                    {[1, 2, 3, 4, 5, 6].map((i) => (
                      <div key={i} className="h-11 bg-muted animate-pulse rounded-xl" />
                    ))}
                  </div>
                ) : !availableSlots || availableSlots.length === 0 ? (
                  <div className="rounded-2xl border border-dashed border-border py-8 px-4 text-center">
                    <Clock className="w-8 h-8 text-muted-foreground/40 mx-auto mb-2" />
                    <p className="text-sm text-muted-foreground">No hay horarios libres este día.</p>
                    <button
                      type="button"
                      onClick={() => handleDateSelect(addDays(diaElegido, 1))}
                      className="mt-2 text-sm font-medium text-primary hover:underline"
                    >
                      Ver el día siguiente
                    </button>
                  </div>
                ) : (
                  <div className="grid grid-cols-3 sm:grid-cols-4 gap-2" role="radiogroup" aria-labelledby="hora-titulo">
                    {availableSlots.map((slot) => {
                      const activo = selectedSlot === slot;
                      return (
                        <button
                          key={slot}
                          type="button"
                          role="radio"
                          aria-checked={activo}
                          onClick={() => { handleSlotSelect(slot); setPolicyAccepted(false); }}
                          className={`h-11 rounded-xl text-sm font-semibold tabular-nums transition-colors border ${
                            activo
                              ? "bg-primary text-primary-foreground border-primary"
                              : "bg-white border-border hover:border-primary/50 active:bg-muted"
                          }`}
                        >
                          {to12Hour(slot)}
                        </button>
                      );
                    })}
                  </div>
                )}
                <p className="text-xs text-muted-foreground">Se agenda con al menos 10 minutos de anticipación.</p>
              </section>
            </>
          )}
        </div>

        {/* ── Confirmación: fija abajo en cuanto hay hora elegida ── */}
        {!sinSaldo && selectedDate && selectedSlot && (
          <div className="sticky bottom-0 z-10 bg-white border-t border-border">
            <div className="max-w-2xl mx-auto w-full px-4 md:px-6 py-3 space-y-2.5">
              <div className="flex items-center justify-between gap-3 text-sm">
                <span className="min-w-0">
                  <span className="font-semibold block truncate first-letter:uppercase">
                    {format(selectedDate, "EEEE d 'de' MMMM", { locale: es })} · {to12Hour(selectedSlot)} h
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {modalidad === "in_person" ? "Presencial" : "Online"} · {SESSION_COST.toLocaleString("es-MX")} créditos
                  </span>
                </span>
                <button type="button" onClick={() => setSelectedSlot(null)} className="text-xs text-muted-foreground hover:text-foreground flex-shrink-0 h-8 px-2">
                  Cambiar
                </button>
              </div>
              <label className="flex items-start gap-2.5 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={policyAccepted}
                  onChange={(e) => setPolicyAccepted(e.target.checked)}
                  className="mt-0.5 w-4 h-4 flex-shrink-0 accent-[#607562]"
                />
                <span className="text-xs text-muted-foreground leading-relaxed">
                  Entiendo que puedo cancelar sin costo hasta 4 h antes; con menos se descuentan $100 MXN y el resto
                  vuelve en créditos por 15 días. Si no me conecto en los primeros 10 minutos, se cobra completa.
                </span>
              </label>
              <Button
                onClick={handleConfirm}
                disabled={bookMutation.isPending || !policyAccepted}
                className="w-full h-12 gradient-brand text-white border-0 text-base disabled:opacity-50"
              >
                {bookMutation.isPending ? "Agendando…" : "Confirmar cita"}
              </Button>
            </div>
          </div>
        )}
      </div>
    </DashboardLayout>
  );
}
