import { createHash } from "node:crypto";

/** A credential identifier, not proof that two keys belong to different accounts. */
export function openKodoCredentialHash(key: string): string {
  return createHash("sha256").update(key.trim()).digest("hex");
}

export function openKodoAccountId(key: string): string {
  return `openkodo:key-${openKodoCredentialHash(key)}`;
}
