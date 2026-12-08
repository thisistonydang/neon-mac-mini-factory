import { defineConfig } from "@neon/config/v1";

export default defineConfig({
  // The agents on the Mac mini use AI Gateway. The Function itself doesn't.
  aiGateway: true,
  functions: {
    factory: {
      name: "Factory",
      source: "./functions/factory/index.ts",
      env: {
        GITHUB_REPO: "thisistonydang/factory-demo-app",
        GITHUB_TOKEN: { value: process.env.GITHUB_TOKEN, required: true },
        FACTORY_TOKEN: { value: process.env.FACTORY_TOKEN, required: true },
        BUILDER_HARNESS: {
          value: process.env.BUILDER_HARNESS,
          required: false,
        },
        BUILDER_MODEL: { value: process.env.BUILDER_MODEL, required: false },
        REVIEWER_HARNESS: {
          value: process.env.REVIEWER_HARNESS,
          required: false,
        },
        REVIEWER_MODEL: { value: process.env.REVIEWER_MODEL, required: false },
        MAX_QUEUED: { value: process.env.MAX_QUEUED, required: false },
      },
    },
  },
  triggers: {
    tick: {
      type: "schedule",
      function: "factory",
      cron: "* * * * *",
      functionPath: "/tick",
    },
  },
});
