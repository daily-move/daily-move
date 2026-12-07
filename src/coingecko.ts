// Every market figure the agent uses comes through this file.
// Each request is written to a ledger, so a figure in a campaign card can be
// traced back to the exact request that produced it.

export type Plan = "pro" | "demo" | "none";

export interface Call {
  id: string; // c1, c2, ... cited by the card
  provider: "coingecko" | "geckoterminal-public" | "solana-node";
  path: string;
  params: Record<string, string>;
  url: string; // never contains the API key
  status: number;
  fetchedAt: string; // ISO time of the response
}

export interface ClientOptions {
  apiKey?: string;
  plan?: Plan;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  retryWaitsMs?: number[];
  minGapMs?: number; // shortest time between two requests
}

const HOSTS = {
  pro: "https://pro-api.coingecko.com/api/v3",
  demo: "https://api.coingecko.com/api/v3",
  none: "https://api.coingecko.com/api/v3",
  // Development fallback only: the same on-chain data, served without a key.
  // With a Coingecko key every on-chain request goes to Coingecko instead.
  geckoterminal: "https://api.geckoterminal.com/api/v2",
} as const;

export function buildUrl(base: string, path: string, params: Record<string, string>): string {
  const query = new URLSearchParams(params).toString();
  return base + path + (query ? "?" + query : "");
}

export class Coingecko {
  readonly calls: Call[] = [];
  readonly plan: Plan;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;
  private readonly retryWaitsMs: number[];
  private readonly minGapMs: number;
  private lastRequestAt = 0;

  constructor(options: ClientOptions = {}) {
    this.apiKey = options.apiKey ?? "";
    this.plan = this.apiKey ? options.plan ?? "pro" : "none";
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => new Date());
    this.retryWaitsMs = options.retryWaitsMs ?? [5000, 15000, 30000];
    this.minGapMs = options.minGapMs ?? 0;
  }

  private headers(): Record<string, string> {
    if (this.plan === "pro") return { accept: "application/json", "x-cg-pro-api-key": this.apiKey };
    if (this.plan === "demo") return { accept: "application/json", "x-cg-demo-api-key": this.apiKey };
    return { accept: "application/json" };
  }

  private async request(
    provider: Call["provider"],
    base: string,
    path: string,
    params: Record<string, string>,
    headers: Record<string, string>,
  ): Promise<{ call: Call; body: any }> {
    const url = buildUrl(base, path, params);
    // Stay inside the rate limit by spacing requests, instead of asking and being refused.
    const gap = this.lastRequestAt + this.minGapMs - Date.now();
    if (gap > 0) await new Promise((resolve) => setTimeout(resolve, gap));
    this.lastRequestAt = Date.now();
    // "Too many requests" is answered by waiting and asking again, up to three times.
    let response = await this.fetchImpl(url, { headers });
    for (let attempt = 0; response.status === 429 && attempt < this.retryWaitsMs.length; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, this.retryWaitsMs[attempt]));
      response = await this.fetchImpl(url, { headers });
    }
    const call: Call = {
      id: "c" + (this.calls.length + 1),
      provider,
      path,
      params,
      url,
      status: response.status,
      fetchedAt: this.now().toISOString(),
    };
    this.calls.push(call);
    if (!response.ok) {
      throw new Error(`${provider} answered ${response.status} for ${path}`);
    }
    return { call, body: await response.json() };
  }

  /** Market endpoints (prices, volumes, market caps). */
  market(path: string, params: Record<string, string> = {}) {
    return this.request("coingecko", HOSTS[this.plan], path, params, this.headers());
  }

  /** On-chain endpoints that span networks, such as the pool filter. These need a key. */
  onchainAll(path: string, params: Record<string, string> = {}) {
    if (this.plan === "none") throw new Error(`${path} needs a Coingecko API key`);
    return this.request("coingecko", HOSTS[this.plan], `/onchain${path}`, params, this.headers());
  }

  /** On-chain endpoints for one network. `path` starts after /networks/{network}. */
  onchain(network: string, path: string, params: Record<string, string> = {}) {
    if (this.plan === "none") {
      return this.request(
        "geckoterminal-public",
        HOSTS.geckoterminal,
        `/networks/${network}${path}`,
        params,
        { accept: "application/json" },
      );
    }
    return this.request(
      "coingecko",
      HOSTS[this.plan],
      `/onchain/networks/${network}${path}`,
      params,
      this.headers(),
    );
  }
}

/** Reads [day, holders] pairs from a holders chart answer. Empty when the token has none. */
export function holdersFrom(body: any): [string, number][] {
  const list: unknown[][] = body?.data?.attributes?.token_holders_list ?? [];
  const byDay = new Map<string, number>();
  for (const row of list) {
    const count = Number(row[1]);
    if (typeof row[0] === "string" && Number.isFinite(count)) byDay.set(row[0].slice(0, 10), count);
  }
  return [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0]));
}

export function clientFromEnv(env: Record<string, string | undefined> = process.env): Coingecko {
  const apiKey = env.COINGECKO_API_KEY ?? "";
  const plan = env.COINGECKO_PLAN === "demo" ? "demo" : "pro";
  // Without a key the public fallback allows only a few requests a minute.
  return new Coingecko({ apiKey, plan, minGapMs: apiKey ? 250 : 2500 });
}
