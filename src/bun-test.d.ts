/**
 * Minimal ambient declaration for the bun:test API the tests use (mock.module)
 * — tsconfig uses types:["node"], no bun-types here (same pattern as the
 * Bun.write declaration in src/engine.ts). Standalone .d.ts on purpose: an
 * inline `declare module "bun:test"` inside a module file is treated as a
 * module AUGMENTATION and requires the target to resolve, which it cannot
 * without bun-types.
 */
declare module "bun:test" {
  export const mock: {
    module(specifier: string, factory: () => unknown): void;
    restore(): void;
  };
}
