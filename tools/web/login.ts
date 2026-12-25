/**
 * Registers search providers with Pi's provider system so they appear
 * in `/login` and `/logout` flows and save credentials in `auth.json`.
 */

import { InteractiveMode, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

import { monitoring, supportsMonitoring } from "./monitoring-loader.ts";

interface SearchLoginRegistration {
  id: string;
  name: string;
  baseUrl: string;
}

const SEARCH_PROVIDERS: SearchLoginRegistration[] = [
  {
    id: "brave",
    name: "Brave Search",
    baseUrl: "https://api.search.brave.com",
  },
  {
    id: "tavily",
    name: "Tavily Search",
    baseUrl: "https://api.tavily.com",
  },
  {
    id: "exa",
    name: "Exa Search",
    baseUrl: "https://api.exa.ai",
  },
  {
    id: "parallel",
    name: "Parallel Search",
    baseUrl: "https://search.parallel.ai",
  },
  {
    id: "tinyfish",
    name: "TinyFish Search",
    baseUrl: "https://api.search.tinyfish.ai",
  },
];

type Provider = { id: string };
interface LoginMode {
  session: { sessionManager: ExtensionContext["sessionManager"] };
  completeProviderAuthentication?(id: string, name: string, authType: string, previousModel: unknown): Promise<void>;
  showLoginProviderSelector(type: string): void;
  getLoginProviderOptions(type: string): Provider[];
  showLoginAuthTypeSelector(options?: Provider[]): void;
  showSelector(create: (done: () => void) => { component: unknown; focus: unknown; dispose(): void }): void;
  startProviderLogin(provider: Provider, back: () => void): Promise<void>;
}

const searchIds = new Set(SEARCH_PROVIDERS.map(({ id }) => id));
const searchLabel = "Sign in with a search provider";
const keyLabel = "Sign in with an API key";

export function installSearchLoginMenu(ctx: ExtensionContext): (() => void) | undefined {
  const manager = ctx.sessionManager;
  const proto = InteractiveMode?.prototype as unknown as LoginMode | undefined;
  if (!proto || typeof proto.showLoginAuthTypeSelector !== "function" || typeof proto.showSelector !== "function" ||
      typeof proto.getLoginProviderOptions !== "function" || typeof proto.startProviderLogin !== "function" ||
      typeof proto.showLoginProviderSelector !== "function") return;
  const original = proto.showLoginAuthTypeSelector;
  function menu(this: LoginMode, options?: Provider[]): void {
    if (options || this.session?.sessionManager !== manager) return original.call(this, options);
    const keys = this.getLoginProviderOptions("api_key");
    const search = keys.filter(({ id }) => searchIds.has(id));
    const other = keys.filter(({ id }) => !searchIds.has(id));
    if (!search.length || !other.length) return original.call(this);
    const choose = (providers: Provider[]): void => {
      const picker: LoginMode = Object.create(this);
      picker.getLoginProviderOptions = () => providers;
      picker.showSelector = this.showSelector.bind(this);
      picker.startProviderLogin = this.startProviderLogin.bind(this);
      picker.showLoginAuthTypeSelector = this.showLoginAuthTypeSelector.bind(this);
      picker.showLoginProviderSelector("api_key");
    };
    // Intercept only the root menu factory; Pi still owns selector focus, disposal and all other routes.
    const scope: LoginMode = Object.create(this);
    scope.showSelector = (create) => this.showSelector((done) => {
      const result = create(done);
      const selector = result.component as {
        options?: string[]; updateList?: () => void; onSelectCallback?: (label: string) => void;
      };
      const select = selector?.onSelectCallback;
      if (Array.isArray(selector?.options) && selector.options.includes(keyLabel) &&
          typeof selector.updateList === "function" && typeof select === "function") {
        selector.options.splice(selector.options.indexOf(keyLabel) + 1, 0, searchLabel);
        selector.onSelectCallback = (label) => {
          if (label !== searchLabel && label !== keyLabel) return select.call(selector, label);
          done();
          choose(label === searchLabel ? search : other);
        };
        selector.updateList();
      }
      return result;
    });
    scope.showLoginAuthTypeSelector = this.showLoginAuthTypeSelector.bind(this);
    scope.startProviderLogin = this.startProviderLogin.bind(this);
    scope.showLoginProviderSelector = this.showLoginProviderSelector.bind(this);
    original.call(scope);
  }
  const complete = proto.completeProviderAuthentication;
  const offerMonitoring: typeof complete = async function (this: LoginMode, id, name, authType, previousModel) {
    await complete!.call(this, id, name, authType, previousModel);
    if (this.session?.sessionManager !== manager || authType !== "api_key" || !supportsMonitoring(id)) return;
    try {
      const { hasMonitoring, configureMonitoring } = await monitoring.load();
      if (hasMonitoring(id)) return;
      const setup = "Set up usage monitoring";
      const choice = await ctx.ui.select(`Enable optional usage monitoring for ${name}?`, [setup, "Skip for now"]);
      if (choice === setup) await configureMonitoring(ctx, id);
    } catch {
      ctx.ui.notify("Search login succeeded. Configure monitoring later in /usage web.", "warning");
    }
  };
  if (complete) proto.completeProviderAuthentication = offerMonitoring;
  proto.showLoginAuthTypeSelector = menu;
  return () => {
    if (proto.completeProviderAuthentication === offerMonitoring) proto.completeProviderAuthentication = complete;
    if (proto.showLoginAuthTypeSelector === menu) proto.showLoginAuthTypeSelector = original;
  };
}

export function registerSearchLoginProviders(pi: ExtensionAPI): void {
  for (const prov of SEARCH_PROVIDERS) {
    try {
      pi.registerProvider(prov.id, {
        name: prov.name,
        baseUrl: prov.baseUrl,
        models: [],
      });
    } catch {
      // Non-fatal if already registered or running in constrained environment
    }
  }
}
