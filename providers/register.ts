import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  canDeferInteractiveBoot,
  detectConfiguredProviders,
  serializeLazyLoad,
} from "../lazy-load.ts";

interface ProviderSpec {
  id: string;
  register: (pi: ExtensionAPI) => Promise<void>;
}

const PROVIDER_SPECS: readonly ProviderSpec[] = [
  {
    id: "commandcode",
    register: async (pi) => {
      const { registerCommandCodeProvider } = await import("./commandcode/register.ts");
      await registerCommandCodeProvider(pi);
    },
  },
  {
    id: "kenari",
    register: async (pi) => {
      const { registerKenariProvider } = await import("./kenari/register.ts");
      await registerKenariProvider(pi);
    },
  },
  {
    id: "tokenharbor",
    register: async (pi) => {
      const { registerTokenHarborProvider } = await import("./tokenharbor/register.ts");
      registerTokenHarborProvider(pi);
    },
  },
  {
    id: "openkodo",
    register: async (pi) => {
      const { registerOpenKodoProvider } = await import("./openkodo/register.ts");
      registerOpenKodoProvider(pi);
    },
  },
  {
    id: "sail",
    register: async (pi) => {
      const { registerSailProvider } = await import("./sail/register.ts");
      registerSailProvider(pi);
    },
  },
  {
    id: "opencode-go",
    register: async (pi) => {
      const { registerOpenCodeGoProvider } = await import("./opencode-go/register.ts");
      registerOpenCodeGoProvider(pi);
    },
  },
  {
    id: "ollama-cloud",
    register: async (pi) => {
      const { registerOllamaProvider } = await import("./ollama/index.ts");
      await registerOllamaProvider(pi);
    },
  },
  {
    id: "openai-codex",
    register: async (pi) => {
      const { registerCodexFilter } = await import("./codex/index.ts");
      await registerCodexFilter(pi);
    },
  },
];

/**
 * Registers custom inference providers. On fresh interactive TUI boots,
 * configured or active providers register synchronously while unconfigured
 * providers (zero credentials, zero available models) defer until shortly
 * after first paint so they don't trigger unnecessary startup refresh cascades.
 */
export async function registerProviders(pi: ExtensionAPI): Promise<void> {
  const defer = canDeferInteractiveBoot();
  const configured = defer ? detectConfiguredProviders() : undefined;
  const deferred: ProviderSpec[] = [];

  for (const spec of PROVIDER_SPECS) {
    if (!defer || configured!.has(spec.id)) {
      await serializeLazyLoad(() => spec.register(pi));
    } else {
      deferred.push(spec);
    }
  }

  if (deferred.length === 0) return;

  let timer: NodeJS.Timeout | undefined;
  let registeredDeferred = false;

  const scheduleDeferred = () => {
    if (registeredDeferred || timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (registeredDeferred) return;
      registeredDeferred = true;
      void (async () => {
        for (const spec of deferred) {
          try {
            await serializeLazyLoad(() => spec.register(pi));
          } catch {
            // Keep remaining providers registering even if one fails.
          }
        }
      })();
    }, 150);
    timer.unref?.();
  };

  pi.on("session_start", () => {
    scheduleDeferred();
  });

  pi.on("session_shutdown", () => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  });
}
