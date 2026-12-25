import { createHash } from "node:crypto";
import { PROVIDER_ID } from "./constants.ts";

/** Non-reversible credential fingerprint for local cache filenames and account IDs. */
export function sailCredentialHash(apiKey: string): string {
  return createHash("sha256").update(apiKey.trim()).digest("hex").slice(0, 16);
}

export function sailAccountId(apiKey: string): string {
  return `${PROVIDER_ID}:${sailCredentialHash(apiKey)}`;
}
