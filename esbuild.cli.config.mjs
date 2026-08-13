import esbuild from "esbuild";

await esbuild.build({
  entryPoints: ["src/cli/migrate.ts"],
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  outfile: "dist/migrate.mjs",
  logLevel: "info"
});
