import { reactive } from 'vue';
import { DEFAULT_CONFIG, cloneConfig, normalizeConfig } from './defaults.ts';
import { queryOverrides } from './apply.ts';
import type { AppConfig } from './types.ts';
import { isTauriRuntime } from '../../bridge.ts';

export interface ConfigStore {
  config: AppConfig;
  setConfig(patch: Partial<AppConfig>): AppConfig;
  replaceConfig(raw: unknown): AppConfig;
  resetConfig(): AppConfig;
  snapshot(): AppConfig;
}

export function createConfigStore(initial?: unknown): ConfigStore {
  const config = reactive(normalizeConfig(initial ?? DEFAULT_CONFIG)) as AppConfig;

  function replaceConfig(raw: unknown): AppConfig {
    const next = normalizeConfig(raw);
    // Assign every field, removing optional fields that disappeared.
    const keys = new Set([...Object.keys(config), ...Object.keys(next)] as Array<keyof AppConfig>);
    for (const k of keys) {
      if (k in next) (config as unknown as Record<string, unknown>)[k] = (next as unknown as Record<string, unknown>)[k];
      else delete (config as unknown as Record<string, unknown>)[k];
    }
    if (next.shortcuts) config.shortcuts = { ...next.shortcuts };
    if (next.window) config.window = { ...next.window };
    return config;
  }

  function setConfig(patch: Partial<AppConfig>): AppConfig {
    const merged = { ...cloneConfig(config), ...patch };
    return replaceConfig(merged);
  }

  function resetConfig(): AppConfig {
    return replaceConfig(cloneConfig(DEFAULT_CONFIG));
  }

  function snapshot(): AppConfig {
    return cloneConfig(config);
  }

  return { config, setConfig, replaceConfig, resetConfig, snapshot };
}

function initialFromEnv(): unknown {
  if (typeof window === 'undefined' || !window.location) return undefined;
  const overrides = queryOverrides(window.location.search);
  return Object.keys(overrides).length ? overrides : undefined;
}

/** Singleton used by the app shell; will load/save it through bridge get_config/set_config. */
export const appConfigStore = createConfigStore(initialFromEnv());

declare global {
  interface Window {
    __xinlock_lite?: Record<string, unknown>;
  }
}

if (typeof window !== 'undefined' && !isTauriRuntime()) {
  window.__xinlock_lite = {
    ...(window.__xinlock_lite ?? {}),
    getConfig: () => appConfigStore.snapshot(),
    setConfig: (patch: Partial<AppConfig>) => {
      const next = appConfigStore.setConfig(patch);
      return cloneConfig(next);
    },
    resetConfig: () => cloneConfig(appConfigStore.resetConfig()),
  };
}
