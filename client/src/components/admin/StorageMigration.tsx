import { useState } from "react";
import { HardDriveUpload, CheckCircle2, AlertTriangle } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";

/**
 * Mudanza de fotos y archivos públicos a otro bucket. Solo aparece cuando
 * están definidas las variables R2_NEW_* del destino.
 */
export default function StorageMigration() {
  const utils = trpc.useUtils();
  const { data: s } = trpc.admin.getStorageMigration.useQuery(undefined, {
    refetchInterval: (q) => {
      const fase = q.state.data?.phase;
      return fase === "copying" || fase === "switching" ? 1500 : false;
    },
  });
  const [confirmando, setConfirmando] = useState(false);
  const alFallar = (e: { message: string }) => toast.error(e.message || "No se pudo iniciar.");
  const alIniciar = () => utils.admin.getStorageMigration.invalidate();
  const copiar = trpc.admin.startStorageCopy.useMutation({ onSuccess: alIniciar, onError: alFallar });
  const cambiar = trpc.admin.switchStorage.useMutation({
    onSuccess: () => { setConfirmando(false); alIniciar(); },
    onError: alFallar,
  });

  if (!s?.configured) return null;

  const trabajando = s.phase === "copying" || s.phase === "switching";
  const hechos = s.copied + s.skipped + s.failed;
  const avance = s.total > 0 ? Math.round((hechos / s.total) * 100) : 0;

  if (s.switched && s.phase !== "error") {
    return (
      <div className="rounded-2xl border border-emerald-200 bg-emerald-50 p-4 flex gap-3" role="status">
        <CheckCircle2 className="w-5 h-5 text-emerald-700 flex-shrink-0 mt-0.5" aria-hidden="true" />
        <div className="text-sm text-emerald-900 space-y-1">
          <p className="font-semibold">El sitio ya usa el almacenamiento nuevo</p>
          <p>
            Las subidas van a <span className="font-mono text-xs break-all">{s.toUrl}</span>
            {s.rewritten > 0 ? ` y se actualizaron ${s.rewritten} registros con direcciones antiguas.` : "."}
          </p>
          <p className="text-emerald-800">
            Revisa que las fotos del sitio se vean bien. El bucket anterior no se tocó y sirve de respaldo. Para
            terminar, copia los valores de las variables R2_NEW_* a las R2_* de siempre y elimina las R2_NEW_*. Si
            arriba aparece el aviso de copias públicas de documentos, bórralas antes de cambiar esas variables.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="rounded-2xl border border-border bg-white p-4 space-y-3">
      <div className="flex items-start gap-3">
        <HardDriveUpload className="w-5 h-5 text-[#607562] flex-shrink-0 mt-0.5" aria-hidden="true" />
        <div className="flex-1 text-sm">
          <p className="font-semibold text-gray-900">Mudanza del almacenamiento de fotos</p>
          <p className="text-muted-foreground">
            De <span className="font-mono text-xs break-all">{s.fromUrl || "(sin dirección pública)"}</span> a{" "}
            <span className="font-mono text-xs break-all">{s.toUrl}</span>. La copia no borra ni cambia nada del
            origen y se puede repetir.
          </p>
        </div>
      </div>

      {(trabajando || s.total > 0) && (
        <div className="space-y-1" aria-live="polite">
          <div
            className="h-2 rounded-full bg-gray-100 overflow-hidden"
            role="progressbar"
            aria-valuenow={avance}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label="Avance de la copia"
          >
            <div className="h-full bg-[#607562] transition-all" style={{ width: `${avance}%` }} />
          </div>
          <p className="text-xs text-muted-foreground">
            {s.phase === "switching" ? "Cambiando al almacenamiento nuevo… " : s.phase === "copying" ? "Copiando… " : ""}
            {hechos} de {s.total} archivos · {s.copied} copiados · {s.skipped} ya estaban
            {s.failed > 0 ? ` · ${s.failed} con error` : ""}
          </p>
        </div>
      )}

      {s.phase === "error" && s.lastError && (
        <p className="flex items-start gap-2 text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg p-2.5" role="alert">
          <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5" aria-hidden="true" />
          <span className="break-words min-w-0">{s.lastError}</span>
        </p>
      )}

      {confirmando ? (
        <div className="rounded-xl bg-amber-50 border border-amber-200 p-3 space-y-2">
          <p className="text-sm text-amber-900">
            Se comprobará que el bucket nuevo se ve desde internet. Si es así, las subidas irán al nuevo y las
            direcciones guardadas en la base pasarán al dominio nuevo. Si no se ve, no se cambia nada.
          </p>
          <div className="flex gap-2">
            <button onClick={() => setConfirmando(false)} disabled={cambiar.isPending} className="h-9 px-3 rounded-lg text-sm hover:bg-amber-100">
              Cancelar
            </button>
            <button
              onClick={() => cambiar.mutate()}
              disabled={cambiar.isPending}
              className="h-9 px-3 rounded-lg bg-[#607562] text-white text-sm font-medium hover:bg-[#516453] disabled:opacity-60"
            >
              Sí, cambiar al nuevo
            </button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <button
            onClick={() => copiar.mutate()}
            disabled={trabajando || copiar.isPending}
            className="h-9 px-3 rounded-lg border border-gray-300 text-sm font-medium hover:bg-gray-50 disabled:opacity-60"
          >
            {s.total > 0 ? "Repetir la copia" : "1. Copiar archivos"}
          </button>
          <button
            onClick={() => setConfirmando(true)}
            disabled={trabajando || s.phase !== "copied"}
            title={s.phase !== "copied" ? "Primero termina la copia sin errores" : undefined}
            className="h-9 px-3 rounded-lg bg-[#607562] text-white text-sm font-medium hover:bg-[#516453] disabled:opacity-50"
          >
            2. Cambiar al almacenamiento nuevo
          </button>
        </div>
      )}
    </div>
  );
}
