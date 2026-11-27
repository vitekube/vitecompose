import { expect } from "vitest";

import { test } from "../../test.ts";

test("runs without the vitecompose globalSetup", ({ compose }) => {
  expect(compose).toBeDefined();
});
