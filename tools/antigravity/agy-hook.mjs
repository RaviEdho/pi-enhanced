#!/usr/bin/env node
import { loadTsEntrypoint } from "./node-ts.mjs";

const { main } = await loadTsEntrypoint(import.meta.url, "./agy-hook.ts");
await main();
