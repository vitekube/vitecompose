import { test } from "vitecompose";
import { expect } from "vitest";

test("the web server answers and survives a restart", async ({ compose, evidence }) => {
  evidence.watchServices(["web"]);

  const webUrl = await compose.waitForHttp("web", 80);
  expect((await fetch(webUrl)).status).toBe(200);
  expect(await compose.inspect("web")).toBeContainerHealthy();

  await using outage = await compose.stopTemporarily("web");
  expect(await compose.inspect("web")).toHaveContainerState("exited");
  await outage.restore();

  const restoredUrl = await compose.url("web", 80);
  expect((await fetch(restoredUrl)).status).toBe(200);
});
