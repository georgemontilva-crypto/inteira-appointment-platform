import { Compass } from "lucide-react";
import { Link } from "wouter";

export default function NotFound() {
  return (
    <main className="min-h-screen w-full flex items-center justify-center bg-[#f7f5f0] px-4">
      <div className="w-full max-w-sm text-center">
        <div className="mx-auto mb-5 flex h-14 w-14 items-center justify-center rounded-full bg-[#5B6A57]/10">
          <Compass className="h-7 w-7 text-[#5B6A57]" aria-hidden="true" />
        </div>
        <h1 className="text-xl font-semibold text-gray-900 mb-2">No encontramos esta página</h1>
        <p className="text-sm text-gray-500 leading-relaxed mb-6">
          Puede que el enlace esté incompleto o que la página haya cambiado de lugar.
        </p>
        <Link
          href="/"
          className="inline-flex h-11 items-center justify-center rounded-xl bg-[#5B6A57] px-6 text-sm font-semibold text-white hover:bg-[#4d5a4a] transition-colors"
        >
          Ir al inicio
        </Link>
      </div>
    </main>
  );
}
