import { defineComposeGlobalSetup } from "../../../src/node.ts";

export default defineComposeGlobalSetup({
  stack: {
    name: "vitecompose-e2e-rebuild",
    composeFile: "./docker-compose.yaml",
    reuse: true,
  },
  environment: {
    stages: [
      {
        name: "app",
        services: ["web"],
        waitFor: ["web"],
        build: true,
      },
    ],
  },
});
