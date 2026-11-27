import { describe, expect, it } from "vitest";

import { createEvidence, sanitize } from "./evidence.ts";

describe("evidence", () => {
  it("sanitizes raw, base64 and JSON-escaped secret forms", () => {
    const secret = 'tok"en/123';
    const base64 = Buffer.from(secret).toString("base64");
    const jsonEscaped = JSON.stringify(secret).slice(1, -1);
    const output = sanitize(`raw=${secret} b64=${base64} json=${jsonEscaped}`, [secret]);
    expect(output).toBe("raw=*** b64=*** json=***");
  });

  it("drops sensitive sections when restricted and collects watched services", async () => {
    const evidence = createEvidence({
      ps: async () => [
        {
          id: "1",
          name: "stack-web-1",
          service: "web",
          state: "running",
          status: "Up 3s",
          health: "healthy",
          exitCode: 0,
          publishers: [],
        },
      ],
      logs: async () => "secret-token-value",
    });

    evidence.watchServices(["web"]);
    evidence.markSensitive("secret-token-value");
    const captured = await evidence.capture();
    expect(captured).toContain("--- containers for web");
    expect(captured).toContain("--- logs for web");
    expect(captured).not.toContain("secret-token-value");
    expect(captured).toContain("***");

    evidence.restrict();
    const restricted = await evidence.capture();
    expect(restricted).toContain("--- containers for web");
    expect(restricted).not.toContain("--- logs for web");
  });
});
