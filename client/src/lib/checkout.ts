import { toast } from "sonner";

export type ProductType = "individual_basic" | "individual_premium" | "plan_basic" | "plan_pro";

/**
 * Abre el pago seguro de Stripe para un producto. Un solo lugar para las
 * pantallas que venden créditos (wallet, planes, membresía), con el mismo
 * mensaje de error en todas.
 */
export async function startCheckout(productType: ProductType, discountCode?: string): Promise<boolean> {
  try {
    const res = await fetch("/api/stripe/create-checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ productType, ...(discountCode ? { discountCode } : {}) }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.url) {
      window.location.href = data.url;
      return true;
    }
    throw new Error(data.error ?? "No se pudo iniciar el pago");
  } catch (err) {
    console.error("[Stripe]", err);
    toast.error("No pudimos abrir el pago", {
      description: "No se hizo ningún cargo. Intenta de nuevo en un momento.",
    });
    return false;
  }
}
