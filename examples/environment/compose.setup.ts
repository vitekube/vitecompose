import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { defineComposeGlobalSetup } from "vitecompose/node";

export default defineComposeGlobalSetup({
  stack: {
    name: "vitecompose-environment",
    composeFile: "./docker-compose.yaml",
    reuse: process.env.EXAMPLE_FRESH !== "1",
  },
  environment: {
    images: [{ name: "vitecompose-example-app", dockerfile: "app/Dockerfile", context: "app" }],
    stages: [
      {
        name: "app",
        images: ["vitecompose-example-app"],
        services: ["app"],
        waitFor: ["app"],
      },
      {
        name: "seed",
        dependsOn: ["app"],
        inputs: ["inputs/*.txt"],
        run: async ({ compose, rootDir }) => {
          const text = readFileSync(resolve(rootDir, "inputs/seed.txt"), "utf8");
          const result = await compose.exec("app", ["sh", "-c", "cat > /data/seed.txt"], { input: text });
          if (result.status !== 0) {
            throw new Error(`seed failed: ${result.stderr}`);
          }
        },
      },
    ],
  },
});
