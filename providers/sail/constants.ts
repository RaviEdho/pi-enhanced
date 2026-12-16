export const PROVIDER_ID = "sail";
export const PROVIDER_NAME = "Sail Research";
export const API_ORIGIN = "https://api.sailresearch.com";
export const BASE_URL = `${API_ORIGIN}/v1`;
export const MODELS_URL = `${BASE_URL}/models`;
export const RESPONSES_URL = `${BASE_URL}/responses`;
export const USAGE_SUMMARY_URL = `${API_ORIGIN}/v2/usage/summary?range=30d`;
export const DOCS_MODELS_URL = "https://docs.sailresearch.com/models";
export const DOCS_PRICING_URL = "https://docs.sailresearch.com/pricing.md";
export const USAGE_DASHBOARD_URL = "https://app.sailresearch.com/billing";

export const REQUEST_TIMEOUT_MS = 15_000;
export const DOCS_CATALOG_TTL_MS = 6 * 60 * 60 * 1000;
export const USAGE_TTL_MS = 60_000;
export const FLEX_POLL_INITIAL_MS = 2_000;
export const FLEX_POLL_MAX_MS = 10_000;
export const FLEX_MAX_WAIT_MS = 90 * 60 * 1000;
