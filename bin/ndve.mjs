#!/usr/bin/env node
// NDVE CLI entry. Thin shim into the compiled CLI.
import { runCli } from '../dist/cli/index.js';

runCli(process.argv).catch((err) => {
  // Don't pretty-print in the shim — the CLI handles formatting and exit codes.
  // This catch only fires for genuinely unexpected throws.
  console.error('[ndve] fatal:', err?.stack || err);
  process.exit(1);
});
