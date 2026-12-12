import { fileURLToPath } from "node:url";

import { defineConfig } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";
import wasm from "vite-plugin-wasm";

// The app imports the Covr off-chain library from ../off-chain/src (TypeScript
// source, browser-safe) and the deployment from ../off-chain/*.json. Mesh and
// noble resolve from this package's node_modules only (dedupe), so there is one
// copy of each in the bundle.
export default defineConfig({
  plugins: [wasm(), nodePolyfills({ include: ["buffer", "crypto", "stream", "util"] })],
  resolve: {
    dedupe: ["@meshsdk/core", "@noble/hashes", "@contracts-library/meshjs"],
  },
  server: {
    port: 5173,
    fs: { allow: [fileURLToPath(new URL("..", import.meta.url))] },
  },
  // Modern browsers run top-level await and WebAssembly ESM natively.
  build: { target: "esnext" },
  optimizeDeps: { esbuildOptions: { target: "esnext" } },
});
