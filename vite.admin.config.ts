import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  root: "src/admin-ui",
  base: "/admin/chat/",
  publicDir: false,
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      "/admin/api": {
        target: "http://127.0.0.1:3000",
        changeOrigin: true,
      },
      "/admin/login": {
        target: "http://127.0.0.1:3000",
        changeOrigin: true,
      },
      "/admin/logout": {
        target: "http://127.0.0.1:3000",
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: "../../public/admin-ui",
    emptyOutDir: true,
    rollupOptions: {
      input: "index.html",
      output: {
        entryFileNames: "assets/main.js",
        assetFileNames: "assets/[name][extname]",
      },
    },
  },
});
