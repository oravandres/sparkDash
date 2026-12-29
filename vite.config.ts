import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "path";
import { gzipSync } from "node:zlib";

const HASHED_ASSET_RE = /^assets\/[A-Za-z0-9_][A-Za-z0-9_-]*-[A-Za-z0-9_-]{8,32}\.(?:js|css)$/;
const gzipHashedAssetsPlugin: Plugin = {
  name: "sparkdash:gzip-hashed-assets",
  apply: (_config, env) => env.command === "build" && !env.isSsrBuild,
  enforce: "post",
  generateBundle(_options, bundle) {
    for (const [fileName, item] of Object.entries(bundle)) {
      if (!HASHED_ASSET_RE.test(fileName)) continue;
      const body = item.type === "chunk" ? item.code : item.source;
      const raw = typeof body === "string" ? Buffer.from(body) : body;
      if (!raw.length) continue;
      const source = gzipSync(raw, { level: 9 });
      if (source.length < raw.length) this.emitFile({ type: "asset", fileName: `${fileName}.gz`, source });
    }
  },
};

export default defineConfig({
  plugins: [react(), tailwindcss(), gzipHashedAssetsPlugin],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    // Allow HMR in Docker
    watch: {
      usePolling: process.env.CHOKIDAR_USEPOLLING === "1",
    },
    proxy: {
      "/api": "http://127.0.0.1:5555",
      "/metrics": "http://127.0.0.1:5555",
      "/ws": {
        target: "ws://127.0.0.1:5555",
        ws: true,
      },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
});
