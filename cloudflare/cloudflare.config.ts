import { bindings, defineConfig, defineWorker, exports, triggers } from "cf/config";
import type { InferEnv, UnwrapConfig } from "cf/config";

const workerConfig = defineWorker({
  name: "aureon-autodm",
  compatibilityDate: "2026-11-29",
  compatibilityFlags: ["nodejs_compat"],
  entrypoint: "./src/index.ts",
  observability: {
    enabled: true,
    logs: { enabled: true, headSamplingRate: 1 },
    traces: { enabled: true, headSamplingRate: 0.05 },
  },
  triggers: [triggers.scheduled({ schedule: "* * * * *" })],
  exports: {
    AutoDmPoller: exports.durableObject({ storage: "sqlite" }),
  },
  env: {
    AUTODM_KV: bindings.kv(),
    AUTODM_POLLER: bindings.durableObject({ worker: "aureon-autodm", exportName: "AutoDmPoller" }),
    BRAND_HANDLE: bindings.text("aureonvendor"),
    META_GRAPH_VERSION: bindings.text("v23.0"),
    META_IG_USER_ID: bindings.text("17841471235123751"),
    META_APP_ID: bindings.secret(),
    META_ACCESS_TOKEN: bindings.secret(),
    META_APP_SECRET: bindings.secret(),
    META_VERIFY_TOKEN: bindings.secret(),
    ADMIN_API_KEY: bindings.secret(),
    GEMINI_API_KEY: bindings.secret(),
    GROQ_API_KEY: bindings.secret(),
    APIFY_TOKEN: bindings.secret(),
    GITHUB_TOKEN: bindings.secret(),
    GITHUB_REPO: bindings.text("vrajsavanii/aureonecom"),
    GITHUB_WORKFLOW_ID: bindings.text("generate.yml"),
  },
});

export type Env = InferEnv<UnwrapConfig<typeof workerConfig>>;

export default defineConfig({
  worker: workerConfig,
});
