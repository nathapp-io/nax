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
    exports: {
      ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
      "./internal": { types: "./dist/internal.d.ts", import: "./dist/internal.js" },
      "./mcp": { types: "./dist/mcp/index.d.ts", import: "./dist/mcp/index.js" },
      "./mcp-config": { types: "./dist/mcp/config-public.d.ts", import: "./dist/mcp/config-public.js" },
      "./web": { types: "./dist/web/public.d.ts", import: "./dist/web/public.js" },
      "./credentials": { types: "./dist/light/credentials.d.ts", import: "./dist/light/credentials.js" },
      "./runtime": { types: "./dist/light/runtime.d.ts", import: "./dist/light/runtime.js" },
      "./redact": { types: "./dist/light/redact.d.ts", import: "./dist/light/redact.js" },
    },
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
