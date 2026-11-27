import { describe, expect, it } from "vitest";

import type { ComposeContainer } from "../core/compose.ts";
import { toBeContainerHealthy, toBeContainerRunning, toHaveContainerState, toHaveExitedWith } from "./matchers.ts";

const makeContainer = (overrides: Partial<ComposeContainer>): ComposeContainer => ({
  id: "1",
  name: "stack-app-1",
  service: "app",
  state: "running",
  status: "Up 5s",
  health: "",
  exitCode: 0,
  publishers: [],
  ...overrides,
});

describe("matchers", () => {
  it("checks running, healthy, state and exit code without dumping full objects", () => {
    expect(toBeContainerRunning(makeContainer({ state: "running" })).pass).toBe(true);
    expect(toBeContainerRunning(makeContainer({ state: "exited" })).pass).toBe(false);

    expect(toBeContainerHealthy(makeContainer({ state: "running", health: "healthy" })).pass).toBe(true);
    expect(toBeContainerHealthy(makeContainer({ state: "running", health: "" })).pass).toBe(true);
    expect(toBeContainerHealthy(makeContainer({ state: "running", health: "starting" })).pass).toBe(false);

    expect(toHaveContainerState(makeContainer({ state: "paused" }), "paused").pass).toBe(true);
    expect(toHaveExitedWith(makeContainer({ state: "exited", exitCode: 0 }), 0).pass).toBe(true);
    expect(toHaveExitedWith(makeContainer({ state: "exited", exitCode: 1 }), 0).pass).toBe(false);
  });
});
