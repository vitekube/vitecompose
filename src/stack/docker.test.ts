import { describe, expect, it } from "vitest";

import { buildOwnershipOverrideYaml, LIFECYCLE_LABEL, MANAGED_LABEL } from "./docker.ts";

describe("buildOwnershipOverrideYaml", () => {
  it("stamps every service with ownership and lifecycle labels", () => {
    const yaml = buildOwnershipOverrideYaml(["board", "worker-1"], "reuse");
    expect(yaml).toContain('"board":');
    expect(yaml).toContain('"worker-1":');
    expect(yaml).toContain(`${MANAGED_LABEL}: "true"`);
    expect(yaml).toContain(`${LIFECYCLE_LABEL}: "reuse"`);
  });
});
