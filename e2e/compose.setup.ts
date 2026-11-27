import { defineComposeGlobalSetup } from "../src/node.ts";

declare module "vitest" {
  export interface ProvidedContext {
    sharedWebUrl: string;
  }
}

export default defineComposeGlobalSetup({
  stack: {
    name: "vitecompose-e2e",
    composeFile: "./docker-compose.yaml",
    reuse: process.env.VITECOMPOSE_E2E_REUSE === "1",
  },
  // Proves values computed in global setup reach tests through Vitest's `provide` / `inject`.
  setup: async ({ compose, provide }) => {
    const url = await compose.waitForHttp("web", 80);
    provide("sharedWebUrl", url);
  },
});
