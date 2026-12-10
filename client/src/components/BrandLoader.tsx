/**
 * Pantalla de carga de la app: el símbolo de Inteira al centro, a un tamaño
 * que se reconoce en el teléfono. Es la misma imagen que muestra index.html
 * antes de que cargue el código, para que no haya salto entre una y otra.
 */
export default function BrandLoader({ label = "Cargando" }: { label?: string }) {
  return (
    <div className="app-splash" role="status" aria-label={label}>
      <div className="app-splash__mark">
        <img src="/logo-icon-256.webp" alt="" width={56} height={56} />
      </div>
    </div>
  );
}
