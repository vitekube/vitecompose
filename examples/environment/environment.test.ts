import { readFileSync } from "node:fs";

import { test } from "vitecompose";
import { expect } from "vitest";

test("the stack serves the current seeded inputs", async ({ compose, evidence }) => {
  evidence.watchServices(["app"]);

  const url = await compose.url("app", 8080);
  const body = await (await fetch(url)).text();
  expect(body.trim()).toBe(readFileSync("inputs/seed.txt", "utf8").trim());
});
