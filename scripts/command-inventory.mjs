// CI job: confirms every default check command resolves (for example `npx @epicscrum/codesentry --version`),
// so a renamed or unpublished tool fails here instead of in a consumer's `validate`. Needs the network.
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const dist = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "esm");
const { runInventory } = await import(pathToFileURL(join(dist, "inventory.js")).href);
const { defaultConfig } = await import(pathToFileURL(join(dist, "config.js")).href);

const results = runInventory(defaultConfig("dual-agent-loop"));
for (const item of results) {
  console.log(`${item.ok ? "✔" : "✖"} [${item.check}] ${item.probe}${item.ok ? "" : `  →  ${item.output}`}`);
}
if (results.length === 0 || results.some((item) => !item.ok)) {
  console.error("✖ command-inventory: at least one default check command does not resolve");
  process.exit(1);
}
console.log(`✔ command-inventory: ${results.length} command(s) resolve`);
