# HANDOFF — `vitecompose`

Hand-off notes for the next agent continuing work on `vitecompose`.

## Goal & Context

`vitecompose` is the Docker Compose sister package to [vitekube](https://github.com/vitekube/vitekube) (under the `vitekube` GitHub org):

> **Vitest on real Docker Compose stacks. Write integration tests that feel like unit tests.**

It was scaffolded to replace hand-rolled Docker Compose test runners and will be dogfooded immediately in `bordr-swarm` (testing a self-hosted `@vercel/board` container + `main` / `worker-*` containers) once published to npm.

## Current State (Verified)

Everything below is implemented, packed, linted, typechecked, and verified:

- **Toolchain:** Vite+ (`vp`), Vitest 5 (`5.1.0`), TypeScript 7 (`7.0.2`), pnpm 12, Node 22/24/26, **zero runtime dependencies**.
- **Exports (`package.json`):**
  - `vitecompose` → `src/index.ts` (`test`, `Evidence`, `EvidenceSectionOptions`, `ServiceEvidenceOptions`)
  - `vitecompose/node` → `src/node.ts` (`defineComposeGlobalSetup`, `ComposeReporter`, `RequireMatchingTests`, stack/environment/stage types)
  - `vitecompose/core` → `src/core/index.ts` (`createComposeClient`, `createScope`, `withScope`, `waitFor`, `run`, `runChecked`, `startBackground`, `formatDuration`, parsers)
- **Key modules:**
  - `src/core/compose.ts` — `ComposeClient`: `up`, `down`, `ps`, `inspect`, `port`, `url` (normalizes `0.0.0.0` / `::` → `127.0.0.1`), `exec`, `run`, `logs`, `start`/`stop`/`kill`/`restart`/`pause`/`unpause`, `waitForRunning`, `waitForHealthy`, `waitForStopped`, `waitForExit`, `waitForLogs`, `waitForHttp`, and `await using` outage helpers (`stopTemporarily`, `pauseTemporarily`).
  - `src/stack/docker.ts` — generates `vitecompose.override.yaml` in `tmpdir()/vitecompose/<project>` stamping every service with `com.vitecompose.managed=true` and `com.vitecompose.lifecycle=reuse|fresh`; refuses to reuse or delete foreign Compose projects.
  - `src/stack/lock.ts` & `src/stack/state.ts` — atomic `state.json` store with run lock, heartbeat, PID liveness stale-lock recovery, `unusable` flag, `hadFailure` flag, and stage/image fingerprints.
  - `src/vitest/environment.ts` — parallel `docker build` + content-hashed image fingerprinting (`sha256({{json .RootFS.Layers}}|{{json .Config}})`, avoiding BuildKit `.Created` churn on cached builds) + ordered `stages` that skip unchanged work and restart any manually stopped services.
  - `src/vitest/global-setup.ts` — `defineComposeGlobalSetup`, `VITECOMPOSE_PROJECT`, `VITECOMPOSE_REBUILD=1`, `VITECOMPOSE_KEEP_ON_FAILURE=1`, `SIGINT`/`SIGTERM` detached teardown for fresh stacks.
  - `src/vitest/test.ts`, `evidence.ts`, `service-evidence.ts`, `matchers.ts`, `compose-reporter.ts`, `require-matching-tests.ts`.
- **Examples:**
  - `examples/quick-start` — `nginx:1.29-alpine` on `"0:80"`, `waitForHttp`, `toBeContainerHealthy`, `stopTemporarily`.
  - `examples/environment` — custom `Dockerfile`, `app` + `seed` stages with input fingerprinting.

### Verified Checks

- `vp pack` — builds `dist/` (`.mjs` + `.d.mts`, 11 files)
- `vp check` — formatting, oxlint, and typecheck pass with 0 warnings/errors
- `vp test run` — 12 test files / 28 unit tests pass
- `pnpm --dir examples/quick-start run typecheck` and `pnpm --dir examples/environment run typecheck` — pass
- Live Docker Compose runs against OrbStack:
  - `pnpm run e2e:smoke` — passed (`3.5s` test)
  - `pnpm run e2e:environment` (run 1) — built image, ran `app` + `seed`, passed
  - `pnpm run e2e:environment` (run 2) — reused stack, skipped both `app` and `seed`, environment ready in `756ms`, passed

## Immediate Next Tasks

1. **Add GitHub Actions CI & npm publish workflows** (mirror `../vitekube/.github/workflows/ci.yml` and `publish-npm.yml`):
   - `ci.yml`:
     - `checks` matrix on Node `["22", "24", "26"]`: `vp pack`, `vp check`, `vp test`
     - `smoke` on non-`main` branches/PRs: `vp pack`, `pnpm run e2e:smoke` (`ubuntu-latest` already includes Docker + Docker Compose v2, so `jdx/mise-action` is not needed)
     - `stacks` on `main`: `vp pack`, `pnpm run e2e:all`, `pnpm run e2e:tarball`
   - `publish-npm.yml`:
     - Manual `workflow_dispatch` with `release` (`patch` | `minor` | `major` | `prerelease`) and `skip_e2e`
     - `permissions: { contents: write, id-token: write }`
     - Builds, checks, runs e2e, bumps `package.json`, commits + annotated tag `v<version>`, pushes `main --follow-tags`, and publishes via `npm publish --access public --provenance` (`--tag next` for prereleases)
   - **npm bootstrap note:** `vitecompose` does not exist on npm yet (`404` verified). Either publish `0.1.0` once interactively (or via token) to claim the package and then configure npm Trusted Publishing for `vitekube/vitecompose` → `publish-npm.yml`.
2. **Add E2E contract suite & helper scripts** (mirroring `../vitekube/scripts/e2e-*.sh` and `../vitekube/e2e/`):
   - `scripts/e2e-all.sh`, `scripts/e2e-tarball.sh`, `scripts/e2e-clean.sh` + corresponding `package.json` scripts (`e2e`, `e2e:all`, `e2e:tarball`, `e2e:clean`).
   - Contract tests under `e2e/` verifying:
     - Foreign Compose project refusal (project without `com.vitecompose.managed=true`)
     - Concurrent lock contention & stale lock recovery
     - Failure-time evidence output + `markSensitive` / `restrict`
     - `VITECOMPOSE_KEEP_ON_FAILURE=1` and `VITECOMPOSE_REBUILD=1`
     - `stopTemporarily({ kill: true })` and `pauseTemporarily()`
     - `RequireMatchingTests` failing when `-t` matches nothing
     - Packed tarball install outside the workspace (`e2e:tarball`)
3. **Nice-to-have polish before `0.1.0` publish (if needed):**
   - Check `examples/` + `e2e/` are included in `tsconfig.json` / `vp check` (or separate tsconfig) consistently with `vitekube`.
   - Ensure `compose.up()` / `prepareEnvironment` handles Compose files where a service uses `build:` directly without declaring `environment.images` (already supported via `stage.build: true`, worth covering in a test).

## Consumer Requirements (`bordr-swarm`)

Once `vitecompose` is published on npm, the waiting `bordr-swarm` session will install `vitecompose` and build a multi-container integration suite using:

- `defineComposeGlobalSetup` with `reuse: true`, `VITECOMPOSE_PROJECT` per worktree, custom `images` + `stages`
- `compose.url("board", 4100)` / `compose.waitForHttp(...)` on `"0:<port>"` ephemeral bindings
- `compose.stopTemporarily("worker-1", { kill: true })` for crash/restart durability tests
- `evidence.watchServices(["board", "main", "worker-1"])` + custom evidence sections

## Useful Commands

```sh
vp install
vp pack
vp check
vp test run
pnpm run e2e:smoke
pnpm run e2e:environment
```
