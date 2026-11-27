import { defineComposeGlobalSetup } from "vitecompose/node";

export default defineComposeGlobalSetup({
  stack: {
    name: "vitecompose-quick-start",
    composeFile: "./docker-compose.yaml",
    reuse: process.env.EXAMPLE_FRESH !== "1",
  },
});
