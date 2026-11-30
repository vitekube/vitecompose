# vitecompose

**Real Docker Compose tests that feel like unit tests.**

Sister project to [vitekube](https://github.com/vitekube/vitekube), built for multi-container Docker Compose stacks without needing Kubernetes.

Write a normal Vitest test. Run it against a real Compose stack. Rerun it, and the stack is already up: only the images and stages you changed run again.

```ts
import { test } from "vitecompose";
import { expect } from "vitest";

test("the web server answers", async ({ compose }) => {
  // Waits until the service answers 2xx, then returns its URL on the host's randomly assigned port.
  const url = await compose.waitForHttp("web", 80);

  expect((await fetch(url)).status).toBe(200);
  expect(await compose.inspect("web")).toBeContainerHealthy();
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
| Digging for logs after teardown deleted them | Container states and logs print right next to the failure.                      |
| Maintaining brittle shell runners            | Declare your Compose stack, images and stages once in TypeScript.               |

## Quick start

You need [Docker](https://docs.docker.com/get-docker/) (with Docker Compose v2+), Vitest 5 and Node `^22.18`, `^24.11` or `>=26`.

```sh
npm install --save-dev vitest vitecompose
```

You'll add four files. A complete copy lives in [`examples/quick-start`](examples/quick-start).

### 1. A Compose file

Use your existing one, or start with this `docker-compose.yaml`:

```yaml
services:
  web:
    image: nginx:1.29-alpine
    ports:
      - "0:80" # 0 = let Docker pick a free host port; tests look it up
    healthcheck:
      test: ["CMD-SHELL", "wget -qO- http://127.0.0.1:80/ >/dev/null 2>&1 || exit 1"]
      interval: 2s
      retries: 15
```

Publishing on host port `0` means two runs (or two worktrees) never fight over a port. Tests find the real port with `compose.url("web", 80)` or `compose.port("web", 80)`.

### 2. Tell vitecompose about the stack

`compose.setup.ts`:

```ts
import { defineComposeGlobalSetup } from "vitecompose/node";

export default defineComposeGlobalSetup({
  stack: {
    name: "my-app-tests", // the Compose project name
    composeFile: "./docker-compose.yaml",
    reuse: true, // keep the stack running between runs
  },
});
```

Before the tests run, this starts the stack with `docker compose up` and waits for healthchecks to pass. With `reuse: true` the stack stays up afterwards, so the next run starts in under a second. Without it, every run gets a fresh stack that is deleted when the run ends.

### 3. Connect it to Vitest

`vitest.config.ts`:

```ts
import { ComposeReporter } from "vitecompose/node";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: ["./compose.setup.ts"], // starts the stack before any test
    reporters: [new ComposeReporter()], // optional: readable durations, fails a `-t` that matches nothing
    fileParallelism: false, // test files share one stack, so run them one at a time (or see "Parallel files" below)
    testTimeout: 120_000, // containers are slower than functions
    teardownTimeout: 60_000,
  },
});
```

### 4. Write a test

`web.test.ts`:

```ts
import { test } from "vitecompose"; // Vitest's `test`, plus Compose fixtures
import { expect } from "vitest";

test("the web server answers", async ({ compose }) => {
  const url = await compose.waitForHttp("web", 80);
  expect((await fetch(url)).status).toBe(200);
});
```

### 5. Run it

```sh
npx vitest run
```

```text
[vitecompose] starting Compose stack my-app-tests
[vitecompose] stack my-app-tests ready in 2.8s
[vitecompose] inspect the stack with: docker compose -p my-app-tests ps
 ✓ web.test.ts (1 test)
   ✓ the web server answers
```

Run it again and the stack is reused:

```text
[vitecompose] reusing Compose stack my-app-tests
[vitecompose] stack my-app-tests ready in 595ms
```

## When a test fails: `evidence`

By default a failing test shows only Vitest's usual assertion error. By then you usually want to know what the containers were doing, and the stack may be torn down before you can look.

`evidence.watchServices([...])` fixes that. It means: **if this test fails, print these services' container state and their last 100 log lines next to the failure.** On a passing test it does nothing, and costs nothing.

```ts
test("missing pages return 404", async ({ compose, evidence }) => {
  evidence.watchServices(["web"]); // only used if the test fails

  const res = await fetch(await compose.url("web", 80, { path: "/missing" }));
  expect(res.status).toBe(200); // oops
});
```

```text
--- containers for web
web/my-app-tests-web-1 {"name":"my-app-tests-web-1","service":"web","state":"running","status":"Up 2 seconds (healthy)","health":"healthy"}
--- logs for web
web:
...
192.168.148.1 - - [27/Nov/2026:21:56:29 +0000] "GET /missing HTTP/1.1" 404 153 "-" "node" "-"
2026/11/27 21:56:29 [error] 29#29: *2 open() "/usr/share/nginx/html/missing" failed (2: No such file or directory)

 FAIL  web.test.ts > missing pages return 404
AssertionError: expected 404 to be 200
```

The output is collected right after the test fails, before any fixture cleanup, so you see the state that caused the failure.

| Call                                              | What it does                                                                      |
| ------------------------------------------------- | --------------------------------------------------------------------------------- |
| `evidence.watchServices(["api", "db"])`           | On failure, print state and logs for these services                               |
| `evidence.watchServices()`                        | Same, for every container in the stack                                            |
| `evidence.watchServices({ services, tailLines })` | Choose how many log lines to keep (default 100)                                   |
| `evidence.add(title, async () => text)`           | On failure, also print anything else you can collect (a DB row, an API response)  |
| `evidence.markSensitive(secret)`                  | Replace this value with `***` everywhere, including base64 and JSON-escaped forms |
| `evidence.restrict()`                             | Drop logs entirely for this test, keeping only container state                    |

## Reusable fixtures

When several tests need the same setup, wrap it in a fixture with `.extend(...)`. It's Vitest's own [test context](https://vitest.dev/guide/test-context) mechanism:

```ts
// fixtures.ts
import { test as base } from "vitecompose";

export const test = base.extend("api", async ({ compose, evidence }) => {
  evidence.watchServices(["api", "db"]);
  const baseUrl = await compose.waitForHttp("api", 8080, { path: "/health" });
  return {
    get: (path: string) => fetch(new URL(path, baseUrl)),
  };
});
```

```ts
// users.test.ts
import { expect } from "vitest";
import { test } from "./fixtures.ts";

test("lists users", async ({ api }) => {
  const res = await api.get("/users");
  expect(res.status).toBe(200);
});
```

Every test that uses `api` now waits for the API to be ready and prints the API and database logs if it fails.

## Simulating outages

`stopTemporarily` and `pauseTemporarily` take a service down and bring it back when the block ends, even if an assertion throws. Restoring waits for the service to be healthy again (or just running, if it has no healthcheck), so the next test gets a working stack.

```ts
test("the web server survives a restart", async ({ compose }) => {
  {
    await using outage = await compose.stopTemporarily("web"); // or { kill: true } for SIGKILL
    expect(await compose.inspect("web")).toHaveContainerState("exited");
  } // restored here

  expect((await fetch(await compose.url("web", 80))).status).toBe(200);
});
```

Call `await outage.restore()` to bring it back earlier. If a restore fails, the stack is marked unusable and the remaining tests stop with that reason instead of failing in confusing ways.

## Reference

### Test fixtures

Everything `test` from `"vitecompose"` adds to the test context:

| Fixture             | What it gives you                                                                                      |
| ------------------- | ------------------------------------------------------------------------------------------------------ |
| `compose`           | A Compose client for this stack. Its commands and waits are canceled when the test times out           |
| `evidence`          | Extra output printed when the test fails (see [above](#when-a-test-fails-evidence))                    |
| `scope`             | `scope.defer(fn)` registers cleanup, run in reverse order after the test, each with its own timeout    |
| `fileCompose`       | A Compose client shared by the whole file and not tied to one test, for file-scoped fixtures           |
| `markStackUnusable` | `markStackUnusable(reason)` stops later tests when your test changed shared state and couldn't undo it |

### The `compose` client

- **Lifecycle:** `up`, `down`, `start`, `stop`, `kill`, `restart`, `pause`, `unpause`
- **Inspect & connect:** `ps`, `inspect`, `port`, `url`, `exec`, `run`, `logs`
- **Waits:** `waitForRunning`, `waitForHealthy`, `waitForStopped`, `waitForExit`, `waitForLogs`, `waitForHttp`
- **Outages:** `stopTemporarily(service, { kill? })`, `pauseTemporarily(service)`

`waitForHealthy` accepts either a single service name (returning its `ComposeContainer`) or a list of service names (returning `ComposeContainer[]` in the same order):

```ts
const db = await compose.waitForHealthy("postgres");
const [api, worker] = await compose.waitForHealthy(["api", "worker"]);
```

When given a list, all services are checked together in a single state lookup per poll tick (using the local Docker Engine socket when available, or one `docker compose ps` call as fallback), and a timeout error reports only the services that were not healthy along with their last state. Staged environments use this automatically so a stage's services are waited on in parallel.

All `compose.waitFor*` methods (and `waitFor` from `"vitecompose/core"`) accept `intervalMs` as either a fixed delay in milliseconds or an adaptive backoff `{ initial, max, factor? }` (`factor` defaults to `2`):

```ts
// Fast start, backing off up to 500ms (the default for compose.waitFor*)
await compose.waitForHttp("api", 8080, {
  timeoutMs: 30_000,
  intervalMs: { initial: 100, max: 500, factor: 2 },
});

// Fixed 250ms polling interval
await compose.waitForLogs("worker", "ready", { intervalMs: 250 });
```

By default `compose.waitFor*` uses `{ initial: 100, max: 500 }` (`{ initial: 50, max: 250 }` for `waitForStopped`), and `waitFor` shortens its final sleep so it runs one last check at the deadline before throwing `WaitTimeoutError`.

### Matchers

Registered automatically when you import `test` from `"vitecompose"`. They take the container returned by `compose.inspect(service)`:

```ts
const container = await compose.inspect("web");
expect(container).toBeContainerRunning();
expect(container).toBeContainerHealthy();
expect(container).toHaveContainerState("exited");
expect(container).toHaveExitedWith(0);
```

## Staged environments

Real stacks need more than `docker compose up`: images to build, migrations to run, data to seed. Declare those as `environment` in `compose.setup.ts` and vitecompose remembers what it did last time:

```ts
export default defineComposeGlobalSetup({
  stack: { name: "my-app-tests", composeFile: "./docker-compose.yaml", reuse: true },
  environment: {
    images: [{ name: "my-api", dockerfile: "api/Dockerfile", context: "." }],
    stages: [
      // Start postgres and wait for it to be healthy.
      { name: "db", services: ["postgres"], waitFor: ["postgres"] },
      // Run your own code. Reruns only when a file matching `inputs` changes.
      {
        name: "migrations",
        dependsOn: ["db"],
        inputs: ["db/migrations/**"],
        run: async ({ compose }) => {
          const { host, port } = await compose.port("postgres", 5432);
          await migrate(`postgres://postgres:postgres@${host}:${port}/app`);
        },
      },
      // Rebuild and restart the API only when its image changed.
      { name: "api", dependsOn: ["migrations"], images: ["my-api"], services: ["api"], waitFor: ["api"] },
    ],
  },
});
```

A stage reruns only when its images, Compose files, `inputs`, or an upstream stage changed. Edit a migration and only `migrations` and `api` rerun; edit a test and nothing does. See [`examples/environment`](examples/environment).

## Parallel files: a pool of stacks

By default every test file shares one stack, so files must run one at a time. Set `stack.pool` to give each Vitest worker a stack of its own, and let files run in parallel:

```ts
// compose.setup.ts
export default defineComposeGlobalSetup({
  stack: { name: "my-app-tests", composeFile: "./docker-compose.yaml", reuse: true, pool: 4 },
  setup: async ({ compose, pool, provide }) => {
    // Runs once per stack. `pool.member` is 1..4.
    provide("apiUrl", await compose.url("api", 8080));
  },
});
```

```ts
// vitest.config.ts: drop `fileParallelism: false`, and match the workers to the pool
export default defineConfig({ test: { globalSetup: ["./compose.setup.ts"], maxWorkers: 4 } });
```

```ts
// a test
import { injectStack, test } from "vitecompose";

test("talks to its own API", async ({ compose }) => {
  const url = injectStack("apiUrl"); // this worker's stack, not another's
});
```

- **Names.** The stacks are `my-app-tests-w1` to `-w4`. Each has its own lock, state, stage fingerprints and unusable flag, and is reused, replaced or refused on its own, exactly like a single stack. `pool: 1` (the default) is the single stack named `my-app-tests`, unchanged.
- **Which worker gets which stack.** Vitest numbers running workers 1..`maxWorkers` (`VITEST_POOL_ID`), and no two running workers share a number, so worker _n_ always uses stack `-wn` and two files running at once never share a stack. Setup fails early if `maxWorkers` is larger than the pool, with ``Set `maxWorkers: N` in the Vitest config``. Vitest's default is based on CPU cores, so set `maxWorkers` whenever you set `pool`. If Vitest runs fewer workers (for example with `--no-file-parallelism`), only that many stacks are started.
- **Provided values.** `setup` runs once per stack, so read the values it provides with `injectStack(key)`. Vitest's own `inject` cannot tell stacks apart. With a single stack, `injectStack` is the same as `inject`.
- **Failures.** Evidence printed for a failed test starts with `--- stack <name>`. `VITECOMPOSE_KEEP_ON_FAILURE=1` keeps only the stacks where a test failed and removes the rest. On Ctrl-C, every fresh stack is removed in the background.
- **Cost.** Every member is a full copy of the stack: N times the containers, memory and startup work (images are built once and shared). Start small (2–4) on laptops. On CI, size it to the runner's memory, or set it per environment with `VITECOMPOSE_POOL=2`, which overrides `stack.pool`. Shrinking the pool leaves the higher-numbered reused stacks behind; remove them with `docker compose -p my-app-tests-w4 down -v`.

## Profiling slow tests

Profiling is off by default (no output changes and no timing overhead). Turn it on for a single run with `VITECOMPOSE_PROFILE=1`:

```sh
VITECOMPOSE_PROFILE=1 npx vitest run
```

Or enable it permanently in `vitest.config.ts` via `ComposeReporter`:

```ts
import { ComposeReporter } from "vitecompose/node";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    reporters: [new ComposeReporter({ profile: true })],
  },
});
```

Set `VITECOMPOSE_PROFILE=0` to temporarily turn it off when enabled in config.

When profiling is on, `ComposeReporter` appends a compact breakdown next to each test showing fixture `setup`, test `body`, and fixture `teardown` durations alongside grouped `compose.*` operation totals (`waitFor`, `exec`, `lifecycle`, `run`, `logs`, `inspect`), and prints a summary of the slowest tests and `waitFor` waits across all workers (including `stack.pool > 1`) at the end of the run:

```text
 ✓ lifecycle.test.ts (2 tests) 13.5s
   ✓ stopTemporarily restores a healthy web container 12.4s  (setup 1.2s · body 10.9s · teardown 300ms · waitFor 6.8s [2x] · exec 1.9s [11x] · lifecycle 1.4s [2x])

Profile Summary (2 tests)
  Phases      setup 1.4s · body 11.7s · teardown 350ms
  Operations  waitFor 6.8s [2x] · exec 1.9s [11x] · lifecycle 1.4s [2x]
  Slowest tests
     12.4s  lifecycle.test.ts > stopTemporarily restores a healthy web container  (setup 1.2s · body 10.9s · teardown 300ms · waitFor 6.8s [2x] · exec 1.9s [11x] · lifecycle 1.4s [2x])
  Slowest waits
      4.2s  service "web" to become healthy  [lifecycle.test.ts > stopTemporarily restores a healthy web container (body)]
      2.6s  HTTP ready at http://127.0.0.1:54321/  [lifecycle.test.ts > stopTemporarily restores a healthy web container (setup)]
```

## Commands

| Command                                        | What it does                                                |
| ---------------------------------------------- | ----------------------------------------------------------- |
| `npx vitest run`                               | Run all tests, reusing the stack when `reuse: true`         |
| `npx vitest run -t "name"`                     | Run matching tests (fails if nothing matches)               |
| `VITECOMPOSE_REBUILD=1 npx vitest run`         | Force rebuild of all images and stages                      |
| `VITECOMPOSE_PROJECT=wt-1 npx vitest run`      | Run against an isolated Compose project (e.g. per worktree) |
| `VITECOMPOSE_KEEP_ON_FAILURE=1 npx vitest run` | Keep a fresh stack running after a failure for inspection   |
| `VITECOMPOSE_POOL=2 npx vitest run`            | Override `stack.pool`, the number of parallel stacks        |
| `VITECOMPOSE_PROFILE=1 npx vitest run`         | Print per-test phase/operation timings and slowest waits    |

To remove a reused stack: `docker compose -p my-app-tests down -v`.

## Safety

- **It won't touch a stack it doesn't own.** Every managed service is labeled `com.vitecompose.managed=true`. If a Compose project with the same name exists without that label, vitecompose refuses to use it.
- **Two runs can't collide.** A lock with heartbeat and PID liveness stops two runs from using the same project at once. Set `VITECOMPOSE_PROJECT=<name>` to run stacks side by side.
- **Secrets stay out of failure output**, with `evidence.markSensitive` and `evidence.restrict` (see [above](#when-a-test-fails-evidence)).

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
