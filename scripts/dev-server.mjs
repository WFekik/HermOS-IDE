#!/usr/bin/env node
// Loopback-locked development server launcher.
//
// Sets HOSTNAME=127.0.0.1 so the API layer's fail-closed bind gate
// (src/app/api/_lib/helpers.ts → enforceLoopbackRequest) can verify the
// binding, and passes -H 127.0.0.1 to `next dev` for the actual bind.
// An unset HOSTNAME is refused by the gate in every mode (next dev would
// otherwise default to 0.0.0.0 and expose terminal/file routes to the LAN).

import { spawn } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const nextBin = require.resolve("next/dist/bin/next");

const child = spawn(process.execPath, [nextBin, "dev", "-p", "3000", "-H", "127.0.0.1"], {
  stdio: "inherit",
  env: { ...process.env, HOSTNAME: "127.0.0.1" },
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => child.kill(sig));
}

child.on("error", (err) => {
  console.error("[dev-server] failed to start next dev:", err.message);
  process.exit(1);
});

child.on("exit", (code, signal) => {
  process.exit(signal ? 1 : (code ?? 0));
});