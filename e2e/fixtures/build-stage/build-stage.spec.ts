import { expect } from "vitest";

import { test } from "../../../src/index.ts";

test("compose-native build stage serves built file", async ({ compose }) => {
  const url = await compose.waitForHttp("web", 80, { path: "/built.txt" });
  expect((await (await fetch(url)).text()).trim()).toBe("built-by-compose");
});
