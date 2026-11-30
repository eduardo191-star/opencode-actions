// Every entry npm publishes as a command must be executable *and* start with a
// shebang.
//
// npm links a `bin` by writing a shell shim that execs the file, so a file
// without `#!/usr/bin/env node` is read by `sh`: every global install and every
// `npx` fails with `syntax error near unexpected token '('`. The action itself
// invokes the file with `node`, so it works either way — which is exactly why
// this went unnoticed until a workflow used the published CLI.
//
// Derived from `package.json` rather than a hard-coded list: a new bin cannot be
// forgotten, and the list of two here had already missed the third.
import { chmod, readFile } from "node:fs/promises"

const SHEBANG = "#!/usr/bin/env node"

const pkg = JSON.parse(await readFile("package.json", "utf8"))
const bins = Object.entries(pkg.bin ?? {})
const problems = []

for (const [name, file] of bins) {
  const text = await readFile(file, "utf8").catch(() => null)
  if (text === null) {
    problems.push(`${name}: ${file} was not built`)
    continue
  }
  if (!text.startsWith("#!")) {
    problems.push(`${name}: ${file} has no shebang, so npm's shell shim cannot run it`)
    continue
  }
  if (!text.startsWith(SHEBANG)) problems.push(`${name}: ${file} starts with ${JSON.stringify(text.split("\n")[0])}`)
  await chmod(file, 0o755)
}

if (problems.length) {
  console.error(`postbuild:\n  ${problems.join("\n  ")}`)
  process.exit(1)
}

console.log(`postbuild: ${bins.length} bin${bins.length === 1 ? "" : "s"} ready`)
