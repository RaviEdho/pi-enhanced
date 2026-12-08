#!/usr/bin/env node
import { loadTsEntrypoint } from "../antigravity/node-ts.mjs";

const { main } = await loadTsEntrypoint(import.meta.url, "./daemon.ts");
await main(process.argv.slice(2));
