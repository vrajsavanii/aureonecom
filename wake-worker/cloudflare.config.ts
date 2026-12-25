import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import type { InferEnv, UnwrapConfig } from "cf/config";

const workerConfig = defineWorker({
  name: "aureon-studio-wake",
  compatibilityDate: "2026-12-21",
  compatibilityFlags: ["nodejs_compat"],
  workersDev: true,
  entrypoint: "./src/index.ts",
  observability: {
    enabled: true,
    logs: { enabled: true, headSamplingRate: 1 },
    traces: { enabled: true, headSamplingRate: 0.05 },
  },
  // Peak IST scheduling runs via self-scheduling SQLite Durable Object alarm()
  // so this Worker uses 0 Cloudflare Cron Trigger slots (free plan limit is 5/account).
  exports: {
    LightningAuthVault: exports.durableObject({ storage: "sqlite" }),
  },
  env: {
    LIGHTNING_AUTH_VAULT: bindings.durableObject({
      worker: "aureon-studio-wake",
      exportName: "LightningAuthVault",
    }),
    APP_URL: bindings.text("https://4173-01maj11m85hmjpnrj1pmqf1h5m-app.studios.litng.ai"),
    LIGHTNING_API_BASE: bindings.text("https://platform.lightning.ai"),
    TARGET_IG_USERNAME: bindings.text("aureonvendor"),
    META_GRAPH_VERSION: bindings.text("v23.0"),
    CENTRAL_HUB_URL: bindings.text("https://lavari-wake.aureonecom.workers.dev/api/v1/alerts/ingest"),
    LIGHTNING_PROJECT_ID: bindings.secret(),
    LIGHTNING_STUDIO_ID: bindings.secret(),
    WAKE_PIN: bindings.secret(),
    APP_ACCESS_PIN: bindings.secret(),
    NTFY_TOPIC: bindings.secret(),
    META_ACCESS_TOKEN: bindings.secret(),
    HUB_API_KEY: bindings.secret(),
    CENTRAL_HUB_KEY: bindings.secret(),
  },
});

export type Env = InferEnv<UnwrapConfig<typeof workerConfig>>;

export default defineConfig({
  worker: workerConfig,
});
