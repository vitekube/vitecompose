import { describe, expect, it } from "vitest";

import {
  composeBaseArgs,
  parseComposePort,
  parseComposePsJson,
  summarizeContainer,
  type ComposeContainer,
} from "./compose.ts";

describe("parseComposePsJson", () => {
  it("parses NDJSON emitted by Docker Compose v2/v5", () => {
    const stdout = [
      JSON.stringify({
        ID: "abc123",
        Name: "demo-web-1",
        Service: "web",
        State: "running",
        Status: "Up 10 seconds (healthy)",
        Health: "healthy",
        ExitCode: 0,
        Publishers: [{ URL: "0.0.0.0", TargetPort: 80, PublishedPort: 54321, Protocol: "tcp" }],
      }),
      JSON.stringify({
        ID: "def456",
        Name: "demo-worker-1",
        Service: "worker",
        State: "exited",
        Status: "Exited (1) 2 seconds ago",
        Health: "",
        ExitCode: 1,
        Publishers: [],
      }),
    ].join("\n");

    const containers = parseComposePsJson(stdout);
    expect(containers).toHaveLength(2);
    expect(containers[0]).toMatchObject({
      id: "abc123",
      name: "demo-web-1",
      service: "web",
      state: "running",
      health: "healthy",
      publishers: [{ url: "0.0.0.0", targetPort: 80, publishedPort: 54321, protocol: "tcp" }],
    });
    expect(containers[1]).toMatchObject({
      service: "worker",
      state: "exited",
      exitCode: 1,
    });
  });

  it("parses JSON arrays and empty output", () => {
    expect(parseComposePsJson("  \n ")).toEqual([]);
    const containers = parseComposePsJson(
      JSON.stringify([{ ID: "1", Name: "db-1", Service: "db", State: "Running", Status: "Up", Health: "starting" }])
    );
    expect(containers[0]).toMatchObject({ service: "db", state: "running", health: "starting" });
  });
});

describe("parseComposePort", () => {
  it("normalizes wildcard bindings to 127.0.0.1 and prefers IPv4", () => {
    expect(parseComposePort("0.0.0.0:54321\n")).toEqual({ host: "127.0.0.1", port: 54321 });
    expect(parseComposePort("[::]:54321\n0.0.0.0:54322\n")).toEqual({ host: "127.0.0.1", port: 54322 });
    expect(parseComposePort("[::]:54321\n")).toEqual({ host: "127.0.0.1", port: 54321 });
    expect(parseComposePort("127.0.0.1:4100\n")).toEqual({ host: "127.0.0.1", port: 4100 });
  });

  it("throws on empty or malformed output", () => {
    expect(() => parseComposePort("")).toThrow(/no host binding/);
    expect(() => parseComposePort("bad-output")).toThrow(/Unexpected/);
  });
});

describe("composeBaseArgs", () => {
  it("builds consistent project, file, envFile and profile flags", () => {
    expect(
      composeBaseArgs(
        {
          projectName: "my-tests",
          composeFiles: ["/app/docker-compose.yaml", "/tmp/override.yaml"],
          cwd: "/app",
          envFile: "/app/.env.test",
        },
        ["workers"]
      )
    ).toEqual([
      "compose",
      "--project-name",
      "my-tests",
      "--file",
      "/app/docker-compose.yaml",
      "--file",
      "/tmp/override.yaml",
      "--env-file",
      "/app/.env.test",
      "--profile",
      "workers",
    ]);
  });
});

describe("summarizeContainer", () => {
  it("returns safe metadata only", () => {
    const container: ComposeContainer = {
      id: "1",
      name: "app-1",
      service: "app",
      state: "exited",
      status: "Exited (2)",
      health: "",
      exitCode: 2,
      publishers: [],
    };
    expect(summarizeContainer(container)).toEqual({
      name: "app-1",
      service: "app",
      state: "exited",
      status: "Exited (2)",
      exitCode: 2,
    });
    expect(summarizeContainer(null)).toBeNull();
  });
});
