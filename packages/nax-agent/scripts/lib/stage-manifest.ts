/**
 * The generated manifest and staging inputs for `bun run stage-publish`
 * (S2 spec §5.2). Pure so the pack smoke and the unit tests can pin it.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

export const STAGE_INPUTS = [
  "dist/index.js",
  "dist/internal.js",
  "dist/mcp/index.js",
  "dist/mcp/config-public.js",
  "dist/web/public.js",
  "dist/index.d.ts",
  "dist/internal.d.ts",
  "dist/mcp/index.d.ts",
  "dist/mcp/config-public.d.ts",
  "dist/web/public.d.ts",
  "dist/light/credentials.js",
  "dist/light/runtime.js",
  "dist/light/redact.js",
  "dist/light/credentials.d.ts",
  "dist/light/runtime.d.ts",
  "dist/light/redact.d.ts",
  "README.md",
  "CHANGELOG.md",
  "LICENSE",
] as const;

export function missingStageInputs(pkgDir: string): string[] {
  const src = join(pkgDir, "src");
  // tsconfig.build.json emits one JS file and declaration per source module.
  const emitted = existsSync(src)
    ? readdirSync(src, { recursive: true, encoding: "utf8" })
        .filter((rel) => rel.endsWith(".ts") && !rel.endsWith(".d.ts") && statSync(join(src, rel)).isFile())
        .flatMap((rel) => [join("dist", rel.replace(/\.ts$/, ".js")), join("dist", rel.replace(/\.ts$/, ".d.ts"))])
    : [];
  return [...new Set([...STAGE_INPUTS, ...emitted])].filter(
    (rel) => !existsSync(join(pkgDir, rel)) || !statSync(join(pkgDir, rel)).isFile(),
  );
}

export function assertPublishRepo(githubRepository: string | undefined): void {
  if (githubRepository !== undefined && githubRepository !== "nathapp-io/nax") {
    throw new Error(`stage-publish: refusing to stage from ${githubRepository}; provenance requires nathapp-io/nax`);
  }
}

type Json = Record<string, unknown>;

/**
 * Every published subpath and its built entry. One table feeds `exports`, `typesVersions`, `main` and
 * `types`, so a new subpath cannot be reachable from one kind of consumer and not another.
 */
const SUBPATHS: readonly (readonly [subpath: string, types: string, js: string])[] = [
  [".", "./dist/index.d.ts", "./dist/index.js"],
  ["./internal", "./dist/internal.d.ts", "./dist/internal.js"],
  ["./mcp", "./dist/mcp/index.d.ts", "./dist/mcp/index.js"],
  ["./mcp-config", "./dist/mcp/config-public.d.ts", "./dist/mcp/config-public.js"],
  ["./web", "./dist/web/public.d.ts", "./dist/web/public.js"],
  ["./credentials", "./dist/light/credentials.d.ts", "./dist/light/credentials.js"],
  ["./runtime", "./dist/light/runtime.d.ts", "./dist/light/runtime.js"],
  ["./redact", "./dist/light/redact.d.ts", "./dist/light/redact.js"],
];

/**
 * `default` beside `import` lets a CommonJS consumer `require()` a subpath: Node (>=22.12, unflagged
 * require of ESM) and Bun load the ESM build synchronously, which an `import`-only condition refuses
 * with ERR_PACKAGE_PATH_NOT_EXPORTED.
 */
function publishedExports(): Json {
  return Object.fromEntries(SUBPATHS.map(([subpath, types, js]) => [subpath, { types, import: js, default: js }]));
}

/** `moduleResolution: "node"` TypeScript ignores `exports`; `typesVersions` gives it each subpath's types. */
function publishedTypesVersions(): Json {
  return {
    "*": Object.fromEntries(
      SUBPATHS.filter(([subpath]) => subpath !== ".").map(([subpath, types]) => [subpath.slice(2), [types]]),
    ),
  };
}

export interface StageManifestOptions {
  readonly repository: string;
  readonly directory: string;
}

export function buildStagedManifest(source: Json, opts: StageManifestOptions): Json {
  return {
    name: source.name,
    version: source.version,
    description: source.description,
    license: source.license,
    author: source.author,
    homepage: source.homepage,
    bugs: source.bugs,
    keywords: source.keywords,
    repository: { type: "git", url: opts.repository, directory: opts.directory },
    type: "module",
    main: "./dist/index.js",
    types: "./dist/index.d.ts",
    exports: publishedExports(),
    typesVersions: publishedTypesVersions(),
    imports: { "#src/*": { types: "./dist/*.d.ts", default: "./dist/*.js" } },
    engines: { node: ">=22.19.0" },
    dependencies: source.dependencies,
    publishConfig: {
      access: "public",
      registry: "https://registry.npmjs.org/",
      provenance: true,
      tag: "latest",
    },
  };
}
