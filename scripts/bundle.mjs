// Build the single-file artifact used where a package install is not allowed
// (a root-owned `/etc/opencode/plugins/` drop). The browser entry is not needed:
// the bundle runs in the server process and imports only `node:*` builtins.
import { createHash } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"

import { build } from "esbuild"

await mkdir("dist", { recursive: true })
await build({
  entryPoints: ["src/index.js"],
  outfile: "dist/context-wrapup.js",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  banner: { js: "// Built from src/ by `npm run bundle`. Verifies with context-wrapup.js.sha256." },
})

const code = await readFile("dist/context-wrapup.js")
const sum = createHash("sha256").update(code).digest("hex")
await writeFile("dist/context-wrapup.js.sha256", `${sum}  context-wrapup.js\n`)
console.log(`${sum}  context-wrapup.js (${code.length} bytes)`)
