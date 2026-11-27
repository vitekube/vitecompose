# vitecompose

**Real Docker Compose tests that feel like unit tests.**

Sister project to [vitekube](https://github.com/vitekube/vitekube), built for multi-container Docker Compose stacks without needing Kubernetes.

Write a normal Vitest test. Run it against a real Compose stack. Rerun it, and only the images and stages you changed run again.

```ts
import { test } from "vitecompose";
import { expect } from "vitest";

test("the web server answers and survives a restart", async ({ compose, evidence }) => {
  evidence.watchServices(["web"]);

  const url = await compose.waitForHttp("web", 80);
  expect((await fetch(url)).status).toBe(200);
  expect(await compose.inspect("web")).toBeContainerHealthy();

  await using outage = await compose.stopTemporarily("web");
  expect(await compose.inspect("web")).toHaveContainerState("exited");
  await outage.restore();

  expect((await fetch(await compose.url("web", 80))).status).toBe(200);
});
```

> **Status:** early. A community project, not affiliated with Vitest, Vite, or Docker.

## Why you'll like it

| Time sink                                    | With vitecompose                                                                |
| -------------------------------------------- | ------------------------------------------------------------------------------- |
| Recreating the stack on every run            | Set `reuse: true`. The next run starts straight away.                           |
| Rebuilding everything for a small edit       | Content-hashed `stages` skip unchanged dependencies and seeds.                  |
| Port collisions across parallel worktrees    | Publish `"0:<port>"` and resolve dynamically with `compose.url(service, port)`. |
| Rerunning everything to check one test       | `npx vitest run -t "exact test name"`. It's still just Vitest.                  |
| Digging for logs after teardown deleted them | Container summaries and logs print right next to the failure.                   |
| Maintaining brittle shell runners            | Declare your Compose stack, images and stages once in TypeScript.               |

And it is careful with everything else:

- **It won't harm a stack it doesn't own.** Every managed service is stamped with `com.vitecompose.managed=true`. Pre-existing Compose projects without that label are refused.
- **No concurrent collisions.** A lock with heartbeat and PID liveness prevents two runs from stepping on the same project. Use `VITECOMPOSE_PROJECT=<worktree>` to run stacks side by side.
- **Secrets stay out of failure output.** `evidence.markSensitive(secret)` strips raw, base64 and JSON-escaped forms from all captured output; `evidence.restrict()` drops log sections altogether.

## Quick start

You need [Docker](https://docs.docker.com/get-docker/) (with Docker Compose v2+), Vitest 5 and Node `^22.18`, `^24.11` or `>=26`.

```sh
npm install --save-dev vitest vitecompose
```

**1. Configure your stack** in `compose.setup.ts`:

```ts
import { defineComposeGlobalSetup } from "vitecompose/node";

export default defineComposeGlobalSetup({
  stack: {
    name: "my-app-tests",
    composeFile: "./docker-compose.yaml",
    reuse: true,
  },
});
```

**2. Connect it to Vitest** in `vitest.config.ts`:

```ts
import { ComposeReporter } from "vitecompose/node";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: ["./compose.setup.ts"],
    reporters: [new ComposeReporter()],
    fileParallelism: false,
    testTimeout: 120_000,
    teardownTimeout: 60_000,
  },
});
```

**3. Write your tests** with `test` from `"vitecompose"`, and compose domain fixtures with `.extend(...)`:

```ts
import { test as base } from "vitecompose";

export const test = base.extend("api", async ({ compose, evidence }) => {
  evidence.watchServices(["api", "db"]);
  const baseUrl = await compose.waitForHttp("api", 8080, { path: "/health" });
  return {
    get: (path: string) => fetch(new URL(path, baseUrl)),
  };
});
```

## What `test` gives you

| Fixture             | What it gives you                                                                                |
| ------------------- | ------------------------------------------------------------------------------------------------ |
| `compose`           | A Compose client for this stack, canceled when the test times out                                |
| `fileCompose`       | An unsignaled client shared by a whole file, for file-scoped fixtures and cleanup                |
| `scope`             | Cleanup functions run in reverse order, each with its own timeout                                |
| `evidence`          | Failure-time container summaries, logs (`watchServices`), custom collectors and secret redaction |
| `markStackUnusable` | Stops later tests with a reason when shared state could not be restored                          |

### The `compose` client

- **Lifecycle:** `up`, `down`, `start`, `stop`, `kill`, `restart`, `pause`, `unpause`
- **Inspect & connect:** `ps`, `inspect`, `port`, `url`, `exec`, `run`, `logs`
- **Waits:** `waitForRunning`, `waitForHealthy`, `waitForStopped`, `waitForExit`, `waitForLogs`, `waitForHttp`
- **Outage simulation (`await using`):** `stopTemporarily(service, { kill?: boolean })`, `pauseTemporarily(service)`

### Matchers

```ts
expect(container).toBeContainerRunning();
expect(container).toBeContainerHealthy();
expect(container).toHaveContainerState("exited");
expect(container).toHaveExitedWith(0);
```

## Staged environments

For multi-service systems with custom images, migrations or seed scripts, declare `environment` in `compose.setup.ts`:

```ts
export default defineComposeGlobalSetup({
  stack: { name: "my-app-tests", composeFile: "./docker-compose.yaml", reuse: true },
  environment: {
    images: [{ name: "my-api", dockerfile: "api/Dockerfile", context: "." }],
    stages: [
      { name: "db", services: ["postgres"], waitFor: ["postgres"] },
      {
        name: "migrations",
        dependsOn: ["db"],
        inputs: ["db/migrations/**"],
        run: async ({ compose }) => {
          const { host, port } = await compose.port("postgres", 5432);
          await migrate(`postgres://postgres:postgres@${host}:${port}/app`);
        },
      },
      { name: "api", dependsOn: ["migrations"], images: ["my-api"], services: ["api"], waitFor: ["api"] },
    ],
  },
});
```

A stage reruns only when its images, Compose files, `inputs`, or an upstream dependency changed.

## Commands

| Command                                        | What it does                                                |
| ---------------------------------------------- | ----------------------------------------------------------- |
| `npx vitest run`                               | Run all tests, reusing the stack when `reuse: true`         |
| `npx vitest run -t "name"`                     | Run matching tests (fails if nothing matches)               |
| `VITECOMPOSE_REBUILD=1 npx vitest run`         | Force rebuild of all images and stages                      |
| `VITECOMPOSE_PROJECT=wt-1 npx vitest run`      | Run against an isolated Compose project (e.g. per worktree) |
| `VITECOMPOSE_KEEP_ON_FAILURE=1 npx vitest run` | Keep a fresh stack running after a failure for inspection   |

## Development

```sh
vp install
vp pack
vp check
vp test
pnpm run e2e             # contract tests (requires Docker)
pnpm run e2e:smoke       # quick-start example (requires Docker)
pnpm run e2e:environment # staged environment example (requires Docker)
pnpm run e2e:all         # full contract suite + all examples
pnpm run e2e:tarball     # packed tarball install & run outside workspace
pnpm run e2e:clean       # remove stacks created by this repo's tests
```

## License

[MIT](LICENSE)
