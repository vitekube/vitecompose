import { defineComposeGlobalSetup } from "../../../src/node.ts";

declare module "vitest" {
  export interface ProvidedContext {
    poolWebUrl: string;
    poolMember: number;
  }
}

export default defineComposeGlobalSetup({
  stack: {
    name: "vitecompose-e2e-pool",
    composeFile: "./docker-compose.yaml",
    reuse: process.env.FIXTURE_REUSE === "1",
    pool: 2,
  },
  // Runs once per pool stack. Each value reaches only the tests on that stack, through `injectStack`.
  setup: async ({ compose, pool, provide }) => {
    provide("poolWebUrl", await compose.waitForHttp("web", 80));
    provide("poolMember", pool.member);
  },
});
