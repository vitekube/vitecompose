import { defineComposeGlobalSetup } from "../../../src/node.ts";

export default defineComposeGlobalSetup({
  stack: {
    name: "vitecompose-e2e-simple",
    composeFile: "./docker-compose.yaml",
    reuse: process.env.FIXTURE_REUSE === "1",
  },
});
