import type { ComposeContainer, ContainerStateName } from "../core/compose.ts";

// Failure messages name only the fields being checked, never full container configs or environment variables.
type MatcherResult = { pass: boolean; message: () => string };

const labelOf = (container: ComposeContainer | null | undefined): string => {
  if (!container) return "container (absent)";
  return container.service
    ? `service ${container.service} (${container.name || container.id})`
    : container.name || "container";
};

export const toBeContainerRunning = (received: ComposeContainer | null | undefined): MatcherResult => {
  const pass = Boolean(received && received.state === "running");
  return {
    pass,
    message: () =>
      `expected ${labelOf(received)} to be running, but its state is ${received?.state ?? "absent"}${
        received?.status ? ` (${received.status})` : ""
      }`,
  };
};

export const toBeContainerHealthy = (received: ComposeContainer | null | undefined): MatcherResult => {
  const pass = Boolean(
    received &&
    received.state === "running" &&
    (received.health === "healthy" || received.health === "" || received.health === "none")
  );
  return {
    pass,
    message: () =>
      `expected ${labelOf(received)} to be healthy, but its state is ${received?.state ?? "absent"} and health is ${
        received?.health || "none"
      }${received?.status ? ` (${received.status})` : ""}`,
  };
};

export const toHaveContainerState = (
  received: ComposeContainer | null | undefined,
  expected: ContainerStateName
): MatcherResult => {
  const pass = Boolean(received && received.state === expected);
  return {
    pass,
    message: () =>
      `expected ${labelOf(received)} to have state ${expected}, but it is ${received?.state ?? "absent"}${
        received?.status ? ` (${received.status})` : ""
      }`,
  };
};

export const toHaveExitedWith = (received: ComposeContainer | null | undefined, code: number): MatcherResult => {
  const pass = Boolean(received && received.state === "exited" && received.exitCode === code);
  return {
    pass,
    message: () =>
      `expected ${labelOf(received)} to have exited with code ${code}, but state is ${received?.state ?? "absent"}${
        received?.state === "exited" ? ` (exitCode=${received.exitCode})` : ""
      }`,
  };
};
