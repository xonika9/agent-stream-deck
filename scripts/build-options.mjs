import { resolve } from "node:path";

// These two modules only define unused Zod schemas and plain factory functions.
// Marking them side-effect free lets esbuild drop them (and zod) unless imported.
const elgatoUtilsOptionSchemas = {
  name: "elgato-utils-option-schemas",
  setup(build) {
    build.onResolve({ filter: /^\.\.?\// }, (args) => {
      const path = resolve(args.resolveDir, args.path);
      const normalized = path.split("\\").join("/");
      if (!/(?:^|\/)node_modules\/@elgato\/utils\/dist\/lists\/option(?:-group)?\.js$/.test(normalized)) return;
      return { path, sideEffects: false };
    });
  },
};

export function buildOptions(target, release = false) {
  return {
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    minify: false,
    ...(release && target === "plugin" ? { minifyWhitespace: true, minifySyntax: true, minifyIdentifiers: false } : {}),
    ...(target === "plugin" ? { sourcemap: true, sourcesContent: !release, plugins: [elgatoUtilsOptionSchemas] } : {}),
    ...(target === "windows"
      ? { external: ["ws"] }
      : {
          banner: {
            js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
          },
        }),
  };
}
