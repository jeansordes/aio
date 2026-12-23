// Spawning aio's own entry points, from the sources or from dist/.

/** Module next to `url` with the same extension: .mts from the sources, .mjs once built. */
export const sibling = (url: string, name: string): URL => new URL(`./${name}${url.endsWith(".mts") ? ".mts" : ".mjs"}`, url);

/** Node flags needed to import TypeScript files. */
export function nodeFlags(): string[] {
  return (process.features as { typescript?: unknown }).typescript
    ? []
    : ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"];
}
