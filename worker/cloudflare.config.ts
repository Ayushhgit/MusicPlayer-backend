import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/index.js" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "ayrax",
    compatibilityDate: "2026-12-01",
    entrypoint,
    env: {
      DB: bindings.d1({ name: "ayrax" }),
      APP_API_KEY: bindings.secret(),
      GEMINI_API_KEY: bindings.secret(),
      YOUTUBE_API_KEY: bindings.secret(),
    },
    exports: {
      Devices: exports.durableObject({ storage: "sqlite" }),
      Jam: exports.durableObject({ storage: "sqlite" }),
    },
  },
});
