import { useState } from "react";
import { ShieldAlert } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";

/**
 * Aviso para el administrador: documentos de identidad que ya se sirven en
 * privado pero cuyo archivo original sigue existiendo con enlace público.
 * Borrar esos originales es irreversible, por eso lo decide una persona.
 */
export default function LegacyDocCopies() {
  const utils = trpc.useUtils();
  const { data } = trpc.admin.getLegacyDocCopies.useQuery();
  const [confirmando, setConfirmando] = useState(false);
  const purgar = trpc.admin.purgeLegacyDocCopies.useMutation({
    onSuccess: (r) => {
      setConfirmando(false);
      utils.admin.getLegacyDocCopies.invalidate();
      if (r.failed > 0) {
        toast.error(`Se borraron ${r.deleted}; ${r.failed} no se pudieron borrar. Inténtalo de nuevo más tarde.`);
      } else {
        toast.success(
          r.kept > 0
            ? `Se borraron ${r.deleted} copias. ${r.kept} se conservaron porque todavía están en uso.`
            : `Se borraron ${r.deleted} copias públicas.`
        );
      }
    },
    onError: (e) => toast.error(e.message || "No se pudieron borrar las copias."),
  });

  const total = data?.count ?? 0;
  if (total === 0) return null;

  return (
    <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4 flex flex-col sm:flex-row sm:items-center gap-3" role="status">
      <ShieldAlert className="w-5 h-5 text-amber-700 flex-shrink-0" aria-hidden="true" />
      <div className="flex-1 text-sm text-amber-900">
        <p className="font-semibold">
          {total === 1 ? "Queda 1 documento" : `Quedan ${total} documentos`} con copia pública antigua
        </p>
        <p className="text-amber-800">
          Los documentos de identidad ya se abren solo con sesión iniciada, pero el archivo original sigue
          accesible para quien conserve el enlace viejo. Antes de borrar, abre algún documento desde
          Solicitudes para confirmar que se ve bien.
        </p>
      </div>
      {confirmando ? (
        <div className="flex gap-2 flex-shrink-0">
          <button
            onClick={() => setConfirmando(false)}
            disabled={purgar.isPending}
            className="h-9 px-3 rounded-lg text-sm text-amber-900 hover:bg-amber-100"
          >
            Cancelar
          </button>
          <button
            onClick={() => purgar.mutate()}
            disabled={purgar.isPending}
            className="h-9 px-3 rounded-lg bg-red-600 text-white text-sm font-medium hover:bg-red-700 disabled:opacity-60"
          >
            {purgar.isPending ? "Borrando…" : "Sí, borrar. No se puede deshacer"}
          </button>
        </div>
      ) : (
        <button
          onClick={() => setConfirmando(true)}
          className="h-9 px-3 rounded-lg border border-amber-300 bg-white text-sm font-medium text-amber-900 hover:bg-amber-100 flex-shrink-0"
        >
          Borrar copias públicas
        </button>
      )}
    </div>
  );
}
