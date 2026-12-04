/** Verified 2026-12-04: https://openkodo.dev/docs/api and https://openkodo.dev/pricing */
export const PROVIDER_ID = "openkodo";
export const PROVIDER_NAME = "OpenKodo";
export const BASE_URL = "https://api.openkodo.dev/v1";
export const MODELS_URL = `${BASE_URL}/models`;
export const MODEL_DETAIL_URL = (id: string) => `${BASE_URL}/models/${encodeURIComponent(id)}`;
export const PUBLIC_CATALOG_URL = "https://api.openkodo.dev/api/public/models";
export const USAGE_URL = "https://api.openkodo.dev/api/plugin/usage";
export const REQUEST_TIMEOUT_MS = 15_000;
export const MODELS_TIMEOUT_MS = 10_000;
export const USAGE_TTL_MS = 60_000;
export const OPENKODO_ENV_VAR = "OPENKODO_API_KEY";
