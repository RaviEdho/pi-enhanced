import type { SearchProviderId } from "../../../tools/web/types.ts";

export type WebMetric = { label: string; value: string } | { label: string; used: number; limit: number; unit: string };

type Row = Record<string, unknown>;
function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid usage response");
}

function rows(value: unknown): Row[] {
  check(Array.isArray(value) && value.every(row => row && typeof row === "object" && !Array.isArray(row)));
  return value;
}

function amount(value: unknown): number {
  check(typeof value === "number" && Number.isFinite(value));
  return value;
}

function usd(value: number): string {
  return amount(value).toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 6 });
}

function brave(data: Row): WebMetric[] {
  const buckets = rows(data.data);
  check(buckets.length === 1 && !data.has_more);
  const results = rows(buckets[0].results);
  const plans = data.plans as Record<string, Row> | undefined;
  let used = 0;
  const ids = new Set<string>();
  for (const row of results) {
    check(typeof row.plan_id === "string");
    if (plans?.[row.plan_id]?.name !== "Search") continue;
    const count = amount(row.requests);
    check(Number.isSafeInteger(count) && count >= 0);
    ids.add(row.plan_id);
    used += count;
  }
  if (!ids.size) return [{ label: "Monthly", value: "No Search plan usage reported" }];
  const monthly = { label: "Monthly requests", value: String(used) };
  if (ids.size !== 1) return [monthly];
  const limit = 1000;
  return [
    { label: "Est. free requests/month", used: Math.min(used, limit), limit, unit: "Requests" },
    { label: "Est. credit left", value: usd(Math.max(0, limit - used) / 200) },
    ...(used > limit ? [monthly] : []),
  ];
}

function tavily(data: Row): WebMetric[] {
  const account = data.account as Row;
  const key = data.key as Row | undefined;
  const metrics: WebMetric[] = [];
  function credits(label: string, usage: unknown, cap: unknown): void {
    if (usage == null || cap == null) return;
    const used = amount(usage), limit = amount(cap);
    check(used >= 0 && limit >= 0);
    if (limit > 0) metrics.push({ label, used, limit, unit: "Credits" });
  }
  credits("Monthly plan", account.plan_usage, account.plan_limit);
  credits("Key", key?.usage, key?.limit);
  credits("Pay-as-you-go", account.paygo_usage, account.paygo_limit);
  check(metrics.length);
  return metrics;
}

function parallel(balance: Row, usage: Row): WebMetric[] {
  check(typeof balance.will_invoice === "boolean");
  const metrics: WebMetric[] = balance.will_invoice ? [{ label: "Billing", value: "Invoiced" }] : [
    { label: "Balance", value: usd(amount(balance.credit_balance_cents) / 100) },
    { label: "Pending", value: usd(amount(balance.pending_debit_balance_cents) / 100) },
  ];
  let cents = 0;
  for (const span of rows(usage.usage)) {
    for (const item of rows(span.line_items)) {
      check(item.currency === "USD");
      cents += amount(item.total_cost_cents);
    }
  }
  metrics.push({ label: "Monthly spend", value: usd(cents / 100) });
  return metrics;
}

export async function fetchWebMetrics(provider: SearchProviderId, token: string, signal?: AbortSignal): Promise<WebMetric[]> {
  const timeout = AbortSignal.timeout(12_000);
  const headers = new Headers({ Accept: "application/json" });
  if (provider === "exa" || provider === "tinyfish") headers.set("X-API-Key", token);
  else headers.set("Authorization", `Bearer ${token}`);
  async function get(url: string): Promise<Row> {
    const res = await fetch(url, { headers, redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`HTTP ${res.status}`);
    }
    return await res.json() as Row;
  }
  const now = new Date();
  const start = now.toISOString().slice(0, 7) + "-01";
  switch (provider) {
    case "brave":
      return brave(await get(`https://api.search.brave.com/admin/v1/usage?starting_at=${start}T00:00:00Z&bucket_width=1mo&group_by=plan_id`));
    case "tavily":
      return tavily(await get("https://api.tavily.com/usage"));
    case "tinyfish": {
      const { available_balance: value, currency } = await get("https://agent.tinyfish.ai/v1/wallet");
      check(currency == null || currency === "USD");
      const balance = typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value) ? Number(value) : amount(value);
      return [{ label: "Wallet balance", value: usd(balance) }];
    }
    case "exa": {
      const data = await get("https://admin-api.exa.ai/team-management/credits");
      const metrics = [{ label: "Team credits", value: usd(amount(data.credits_usd)) }];
      for (const item of rows(data.expiring_credits ?? [])) {
        check(typeof item.expires_at === "string" && Number.isFinite(Date.parse(item.expires_at)));
        metrics.push({ label: `Expires ${new Date(item.expires_at).toISOString().slice(0, 10)} UTC`, value: usd(amount(item.amount_usd)) });
      }
      return metrics;
    }
    case "parallel": {
      const base = "https://api.parallel.ai/account/service/v1";
      now.setUTCDate(now.getUTCDate() + 1);
      const end = now.toISOString().slice(0, 10);
      return parallel(...await Promise.all([get(`${base}/balance`), get(`${base}/usage?start_date=${start}&end_date=${end}&interval=monthly`)]));
    }
  }
}
