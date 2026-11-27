import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { fingerprintFiles, planStages, validateStages } from "./environment-plan.ts";

describe("validateStages", () => {
  it("rejects duplicate names, undeclared dependencies and undeclared images", () => {
    expect(() => validateStages([{ name: "a" }, { name: "a" }], [])).toThrow(/declared twice/);
    expect(() => validateStages([{ name: "a", dependsOn: ["b"] }, { name: "b" }], [])).toThrow(/declared before it/);
    expect(() => validateStages([{ name: "a", images: ["app"] }], [])).toThrow(/not declared/);
    expect(() =>
      validateStages([{ name: "a" }, { name: "b", dependsOn: ["a"], images: ["app"] }], ["app"])
    ).not.toThrow();
  });
});

describe("planStages", () => {
  it("skips unchanged stages and cascades reruns through dependencies", () => {
    const stages = [{ name: "db" }, { name: "seed", dependsOn: ["db"] }, { name: "app", dependsOn: ["seed"] }];
    const decisions = planStages(
      stages,
      { db: "h1", seed: "h2-new", app: "h3" },
      { db: "h1", seed: "h2-old", app: "h3" }
    );
    expect(decisions).toEqual([
      { name: "db", run: false, reason: "unchanged" },
      { name: "seed", run: true, reason: "its inputs changed" },
      { name: "app", run: true, reason: "it depends on seed, which is running" },
    ]);
  });

  it("forces all stages when force is true", () => {
    const decisions = planStages([{ name: "db" }], { db: "h1" }, { db: "h1" }, { force: true });
    expect(decisions).toEqual([{ name: "db", run: true, reason: "a rebuild was requested" }]);
  });
});

describe("fingerprintFiles", () => {
  it("changes hash when file contents change and rejects unmatched globs", () => {
    const dir = mkdtempSync(join(tmpdir(), "vitecompose-fp-"));
    try {
      const file = join(dir, "seed.txt");
      writeFileSync(file, "v1");
      const first = fingerprintFiles(dir, ["*.txt"]);
      writeFileSync(file, "v2");
      const second = fingerprintFiles(dir, ["*.txt"]);
      expect(first).not.toEqual(second);
      expect(() => fingerprintFiles(dir, ["*.missing"])).toThrow(/Nothing in/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
