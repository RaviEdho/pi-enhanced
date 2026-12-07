#!/usr/bin/env node
import { loadTsEntrypoint } from "../antigravity/node-ts.mjs";

const { main } = await loadTsEntrypoint(import.meta.url, "./cli.ts");
await main(process.argv.slice(2));
