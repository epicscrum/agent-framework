// Loads the built package through BOTH entry points and parses a schema with each,
// so a broken CJS build (exports.require) or a broken `zod/v4` resolution fails the build instead of a consumer.
import { createRequire } from "node:module";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const dist = join(dirname(fileURLToPath(import.meta.url)), "..", "dist");
const require = createRequire(import.meta.url);

const sample = { epic_id: "SMOKE", status: "QUEUED", allowed_files: ["src/**"] };

function expect(condition, message) {
  if (!condition) {
    console.error(`✖ smoke: ${message}`);
    process.exit(1);
  }
}

const esmIndex = await import(pathToFileURL(join(dist, "esm", "index.js")).href);
const esmSchemas = await import(pathToFileURL(join(dist, "esm", "schemas.js")).href);
expect(Object.keys(esmIndex).length > 0, "ESM index has no exports");
expect(esmSchemas.DispatchSchema.safeParse(sample).success, "ESM DispatchSchema rejected a valid sample");

const cjsIndex = require(join(dist, "cjs", "index.js"));
const cjsSchemas = require(join(dist, "cjs", "schemas.js"));
expect(Object.keys(cjsIndex).length > 0, "CJS index has no exports");
expect(cjsSchemas.DispatchSchema.safeParse(sample).success, "CJS DispatchSchema rejected a valid sample");
expect(!cjsSchemas.DispatchSchema.safeParse({ ...sample, allowed_files: [] }).success, "CJS DispatchSchema accepted empty allowed_files");

const esmTasks = await import(pathToFileURL(join(dist, "esm", "tasks.js")).href);
const esmClaims = await import(pathToFileURL(join(dist, "esm", "claims.js")).href);
const esmValidate = await import(pathToFileURL(join(dist, "esm", "validate.js")).href);
expect(typeof esmTasks.writePacket === "function", "ESM ./tasks is missing writePacket");
expect(typeof esmTasks.isPacketCommitted === "function", "ESM ./tasks is missing isPacketCommitted");
expect(typeof esmClaims.readClaim === "function", "ESM ./claims is missing readClaim");
expect(typeof esmClaims.readReport === "function", "ESM ./claims is missing readReport");
expect(typeof esmValidate.computeReportHash === "function", "ESM ./validate is missing computeReportHash");
expect(typeof esmValidate.verifyReportForVerdict === "function", "ESM ./validate is missing verifyReportForVerdict");

const cjsTasks = require(join(dist, "cjs", "tasks.js"));
const cjsClaims = require(join(dist, "cjs", "claims.js"));
const cjsValidate = require(join(dist, "cjs", "validate.js"));
expect(typeof cjsTasks.writePacket === "function", "CJS ./tasks is missing writePacket");
expect(typeof cjsTasks.isPacketCommitted === "function", "CJS ./tasks is missing isPacketCommitted");
expect(typeof cjsClaims.readClaim === "function", "CJS ./claims is missing readClaim");
expect(typeof cjsClaims.readReport === "function", "CJS ./claims is missing readReport");
expect(typeof cjsValidate.computeReportHash === "function", "CJS ./validate is missing computeReportHash");
expect(typeof cjsValidate.verifyReportForVerdict === "function", "CJS ./validate is missing verifyReportForVerdict");

console.log("✔ smoke: ESM and CJS entry points load and parse");
