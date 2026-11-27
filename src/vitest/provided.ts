import type { ComposeTarget } from "../core/compose.ts";

declare module "vitest" {
  export interface ProvidedContext {
    vitecomposeTarget: ComposeTarget;
    vitecomposeRoot: string;
    vitecomposeStateDir: string;
  }
}
