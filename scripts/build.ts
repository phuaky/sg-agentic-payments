// Bundle the CLI and the MCP server into single JavaScript files that run on plain Node.
//   bun scripts/build.ts [outdir]
import { chmodSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const outdir = process.argv[2] ?? join(root, "dist");
const built = await Bun.build({
  entrypoints: [join(root, "src/cli.ts"), join(root, "src/mcp-server.ts")],
  outdir,
  target: "node",
  format: "esm",
});
if (!built.success) throw new AggregateError(built.logs, "Build failed");
for (const o of built.outputs) {
  chmodSync(o.path, 0o755);
  console.log(`${o.path}  ${(o.size / 1024).toFixed(0)} KB`);
}
