#!/usr/bin/env node
import { loadTsEntrypoint } from "../antigravity/node-ts.mjs";

const { runMcpServer } = await loadTsEntrypoint(import.meta.url, "./mcp.ts");
await runMcpServer(process.argv.slice(2));
