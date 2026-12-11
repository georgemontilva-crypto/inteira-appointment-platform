import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

// _dirname is Node 21.2+ — fall back to fileURLToPath for Node 18/20
const _dirname: string =
  (import.meta as any).dirname ?? path.dirname(fileURLToPath(import.meta.url));

// Solo lo necesario para compilar. Se quitaron las herramientas de depuración
// de la plantilla original (Manus): incrustaban un script de 360 KB en la
// página publicada, ponían la ruta de cada archivo fuente en el HTML y, en
// desarrollo, enviaban al servidor lo que se escribía y se pulsaba.
const plugins = [react(), tailwindcss()];

export default defineConfig({
  plugins,
  resolve: {
    alias: {
      "@": path.resolve(_dirname, "client", "src"),
      "@shared": path.resolve(_dirname, "shared"),
      "@assets": path.resolve(_dirname, "attached_assets"),
    },
  },
  envDir: path.resolve(_dirname),
  root: path.resolve(_dirname, "client"),
  publicDir: path.resolve(_dirname, "client", "public"),
  build: {
    outDir: path.resolve(_dirname, "dist/public"),
    emptyOutDir: true,
    chunkSizeWarningLimit: 1000,
    rollupOptions: {
      output: {
        manualChunks: {
          // react-dom se importa como "react-dom/client"; sin ese alias el
          // bundle de React entero caía dentro del chunk de entrada.
          "vendor-react": ["react", "react/jsx-runtime", "react-dom", "react-dom/client"],
          "vendor-ui": ["@radix-ui/react-dialog", "@radix-ui/react-dropdown-menu", "@radix-ui/react-tabs", "@radix-ui/react-select", "@radix-ui/react-tooltip"],
          "vendor-trpc": ["@trpc/client", "@trpc/react-query", "@trpc/server"],
          "vendor-query": ["@tanstack/react-query"],
          "vendor-charts": ["recharts"],
          "vendor-forms": ["react-hook-form", "@hookform/resolvers", "zod"],
          "vendor-utils": ["date-fns", "clsx", "tailwind-merge", "class-variance-authority"],
        },
      },
    },
  },
  server: {
    host: true,
    allowedHosts: ["localhost", "127.0.0.1"],
    fs: {
      strict: true,
      deny: ["**/.*"],
    },
  },
});
