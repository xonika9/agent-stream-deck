import { buildActiveCatalogDiscoveryExpression, buildSnapshotPayloadExpression } from "./active-catalog-expression.js";
import { buildModuleDiscoveryExpression } from "./module-discovery.js";
import { readPinnedSidebarSlots } from "./sidebar.js";

export const CODEX_DEVICE_STATE = {
  type: "codex-micro-device-state-changed",
  state: { status: "connected", error: null, battery: { percentage: 100, isCharging: true } },
};

export function selectPreferredDebugTarget<T extends { url?: string }>(candidates: readonly T[]): T | undefined {
  const isIndexDocument = (target: T): boolean => {
    try {
      return new URL(target.url!).pathname === "/index.html";
    } catch {
      return false;
    }
  };
  const isAuxiliarySurface = (target: T): boolean => /avatar-overlay|composition-surface/i.test(target.url ?? "");

  return (
    candidates.find((target) => isIndexDocument(target) && !new URL(target.url!).search) ??
    candidates.find(isIndexDocument) ??
    candidates.find((target) => !isAuxiliarySurface(target) && !target.url?.includes("initialRoute=")) ??
    candidates.find((target) => !isAuxiliarySurface(target))
  );
}

export function selectCodexAppTarget<T extends { type?: string; url?: string; webSocketDebuggerUrl?: string }>(
  targets: readonly T[],
): T | undefined {
  const candidates = targets.filter(
    (target) => target.type === "page" && target.webSocketDebuggerUrl && target.url?.startsWith("app://"),
  );
  return selectPreferredDebugTarget(candidates);
}

export const SNAPSHOT_EXPRESSION = `(async () => {
  const urls = await ${buildModuleDiscoveryExpression()};
  const slotSignalsUrl = urls.find((url) => url.includes('/assets/codex-micro-slot-signals-'));
  if (!slotSignalsUrl) throw new Error('Codex Micro slot signals are not loaded.');

  const namespaces = [];
  for (const url of urls) {
    try { namespaces.push(await import(url)); } catch {}
  }
  const exportedValues = namespaces.flatMap((namespace) => Object.values(namespace));
  const definitions = exportedValues.find((candidate) =>
    candidate && typeof candidate === 'object' &&
    candidate.layout?.key === 'codex-micro-layout' &&
    candidate.agentSource?.key === 'codex-micro-agent-source'
  );
  if (!definitions) throw new Error('Codex Micro settings definitions were not found.');

  const bus = exportedValues.find((candidate) => candidate && typeof candidate === 'object' && candidate.handlers instanceof Map && (typeof candidate.dispatchHostMessage === 'function' || typeof candidate.dispatchMessage === 'function'));
  if (!bus) throw new Error('Codex VS Code event bus was not found.');
  const dispatch = bus.dispatchHostMessage ?? bus.dispatchMessage;
  if ((bus.handlers.get('codex-micro-hid-event')?.size ?? 0) === 0) {
    dispatch.call(bus, ${JSON.stringify(CODEX_DEVICE_STATE)});
  }
  const root = document.getElementById('root');
  const reactKey = root && Object.getOwnPropertyNames(root).find((key) => key.startsWith('__reactContainer$'));
  if (!root || !reactKey) throw new Error('Codex React root was not found.');

  const slotSignals = await import(slotSignalsUrl);
  const resolvers = Object.values(slotSignals).filter((candidate) =>
    candidate && typeof candidate === 'object' &&
    typeof candidate.resolve === 'function' &&
    typeof candidate.createSubscriberAtom === 'function'
  );
  if (resolvers.length === 0) throw new Error('Codex Micro slot resolver was not found.');

  let queue = [root[reactKey]];
  const seen = new Set();
  const queryClients = new Set();
  let found = null;
  while (queue.length && seen.size < 30000 && !found) {
    const fiber = queue.pop();
    if (!fiber || seen.has(fiber)) continue;
    seen.add(fiber);
    const maps = [];
    const contextValues = [fiber.memoizedProps?.value];
    let dependency = fiber.dependencies?.firstContext;
    while (dependency) {
      contextValues.push(dependency.memoizedValue);
      dependency = dependency.next;
    }
    for (const value of contextValues) {
      if (value instanceof Map) maps.push(value);
      if (value && typeof value.getQueryCache === 'function' && typeof value.getQueryData === 'function') queryClients.add(value);
    }
    for (const chain of maps) {
      for (const node of chain.values()) {
        if (!node?.store || typeof node.store.get !== 'function') continue;
        for (const resolver of resolvers) {
          try {
            const atom = resolver.resolve(node, chain);
            const slots = node.store.get(atom);
            if (Array.isArray(slots) && slots.length === 6 && slots.every((slot, index) => slot?.id === index)) {
              found = { chain, node, slots };
              break;
            }
          } catch {}
        }
        if (found) break;
      }
      if (found) break;
    }
    queue.push(fiber.child, fiber.sibling);
  }
  if (!found) throw new Error('Codex Micro slot store was not found.');

  let layout = definitions.layout.default;
  let agentSource = definitions.agentSource.default;
  let lightingAutoOff = definitions.lightingAutoOff?.default ?? '3-minutes';

  let settingsResolved = false;
  const directSettingReader = exportedValues.find((candidate) => {
    if (typeof candidate !== 'function' || candidate.length !== 1) return false;
    const source = Function.prototype.toString.call(candidate);
    return source.includes('get-setting') && source.includes('.default');
  });
  if (directSettingReader) {
    try {
      const candidateLayout = await directSettingReader(definitions.layout);
      const candidateAgentSource = await directSettingReader(definitions.agentSource);
      const candidateLightingAutoOff = definitions.lightingAutoOff
        ? await directSettingReader(definitions.lightingAutoOff)
        : lightingAutoOff;
      if (
        candidateLayout?.version === 1 &&
        typeof candidateLayout.slots === 'object' &&
        ['pinned', 'recent', 'priority', 'custom'].includes(candidateAgentSource)
      ) {
        layout = candidateLayout;
        agentSource = candidateAgentSource;
        if (typeof candidateLightingAutoOff === 'string') lightingAutoOff = candidateLightingAutoOff;
        settingsResolved = true;
      }
    } catch {}
  }

  if (!settingsResolved) {
    const settingReaders = exportedValues.filter((candidate) => {
      if (typeof candidate !== 'function' || candidate.length !== 2) return false;
      const source = Function.prototype.toString.call(candidate);
      return source.includes('.key') && source.includes('.default');
    });
    const getStoreValue = found.node.store.get.bind(found.node.store);
    for (const readSetting of settingReaders) {
      try {
        const candidateLayout = await readSetting(getStoreValue, definitions.layout);
        const candidateAgentSource = await readSetting(getStoreValue, definitions.agentSource);
        const candidateLightingAutoOff = definitions.lightingAutoOff
          ? await readSetting(getStoreValue, definitions.lightingAutoOff)
          : lightingAutoOff;
        if (candidateLayout?.version !== 1 || typeof candidateLayout.slots !== 'object') continue;
        if (!['pinned', 'recent', 'priority', 'custom'].includes(candidateAgentSource)) continue;
        layout = candidateLayout;
        agentSource = candidateAgentSource;
        if (typeof candidateLightingAutoOff === 'string') lightingAutoOff = candidateLightingAutoOff;
        break;
      } catch {}
    }
  }
  const toEpoch = (value) => {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value < 100000000000 ? value * 1000 : value;
    if (typeof value === 'string') {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed)) return parsed;
    }
    return undefined;
  };
  let slots = found.slots.map((slot) => ({
    ...slot,
    activityAt: toEpoch(slot.activityAt) ?? toEpoch(slot.updatedAt) ?? toEpoch(slot.lastActivityAt) ??
      toEpoch(slot.thread?.updatedAt) ?? toEpoch(slot.task?.updatedAt)
  }));

${buildActiveCatalogDiscoveryExpression()}

  const pinnedCacheKey = Symbol.for('codex-deck-live-pinned-slots');
  const sidebarSlots = agentSource === 'pinned'
    ? (${readPinnedSidebarSlots.toString()})(document, slots, pinnedSidebarThreadKeys)
    : undefined;
  if (sidebarSlots) globalThis[pinnedCacheKey] = sidebarSlots;
  if (agentSource === 'pinned') {
    slots = sidebarSlots ?? globalThis[pinnedCacheKey]?.map((slot) => ({ ...slot, selected: false })) ?? slots;
  }

  let usage;
  for (const client of queryClients) {
    try {
      const query = client.getQueryCache().getAll().find((candidate) =>
        Array.isArray(candidate?.queryKey) &&
        candidate.queryKey.length === 1 &&
        candidate.queryKey[0] === 'rate-limit-status'
      );
      const refreshKey = Symbol.for('codex-deck-rate-limit-refresh-at');
      const now = Date.now();
      const dataUpdatedAt = Number(query?.state?.dataUpdatedAt) || 0;
      const lastRefreshAttempt = Number(globalThis[refreshKey]) || 0;
      if (query && typeof query.fetch === 'function' && now - dataUpdatedAt >= 15000 && now - lastRefreshAttempt >= 15000) {
        globalThis[refreshKey] = now;
        try { Promise.resolve(query.fetch()).catch(() => {}); } catch {}
      }
      const data = query?.state?.data;
      const rateLimit = data?.rate_limit;
      if (!rateLimit || typeof rateLimit !== 'object') continue;
      const normalizeWindow = (window, role) => {
        if (!window || typeof window !== 'object') return null;
        const used = Number(window.used_percent);
        if (!Number.isFinite(used)) return null;
        const seconds = Number(window.limit_window_seconds);
        const minutes = Number.isFinite(seconds) && seconds > 0 ? seconds / 60 : null;
        const kind = minutes != null && Math.abs(minutes - 300) <= 1 ? 'five-hour'
          : minutes != null && Math.abs(minutes - 10080) <= 1 ? 'weekly'
            : 'other';
        const usedPercent = Math.min(100, Math.max(0, used));
        return {
          id: kind === 'other' ? role + '-' + String(minutes ?? 'unknown') : kind,
          kind,
          usedPercent,
          remainingPercent: 100 - usedPercent,
          windowDurationMins: minutes,
          resetsAt: toEpoch(window.reset_at) ?? null
        };
      };
      const windows = [
        normalizeWindow(rateLimit.primary_window, 'primary'),
        normalizeWindow(rateLimit.secondary_window, 'secondary')
      ].filter(Boolean);
      const available = Number(data.rate_limit_reset_credits?.available_count);
      const applicable = Number(data.rate_limit_reset_credits?.applicable_available_count);
      usage = {
        windows,
        observedAt: Number.isFinite(query.state?.dataUpdatedAt) && query.state.dataUpdatedAt > 0
          ? query.state.dataUpdatedAt
          : Date.now(),
        resetCreditsAvailable: Number.isFinite(available) ? Math.max(0, Math.floor(available)) : null,
        resetCreditsApplicable: Number.isFinite(applicable) ? Math.max(0, Math.floor(applicable)) : null
      };
      break;
    } catch {}
  }

  const html = document.documentElement;
  const body = document.body;
  const themeWords = [
    html.dataset.theme,
    html.dataset.colorScheme,
    html.className,
    body?.dataset?.theme,
    body?.className,
    getComputedStyle(html).colorScheme
  ].filter(Boolean).join(' ').toLowerCase();
  const explicitDark = /(^|[\\s_-])dark($|[\\s_-])/.test(themeWords);
  const explicitLight = /(^|[\\s_-])light($|[\\s_-])/.test(themeWords);
  const backgrounds = [body, document.getElementById('root'), html]
    .filter(Boolean)
    .map((element) => getComputedStyle(element).backgroundColor)
    .map((value) => value.match(/rgba?\\(([^)]+)\\)/)?.[1]?.split(',').map(Number))
    .filter((channels) => channels?.length >= 3 && (channels.length < 4 || channels[3] > 0));
  const background = backgrounds[0];
  const luminance = background
    ? (0.2126 * background[0] + 0.7152 * background[1] + 0.0722 * background[2]) / 255
    : null;
  const theme = explicitDark || (!explicitLight && (luminance != null ? luminance < 0.42 : matchMedia('(prefers-color-scheme: dark)').matches))
    ? 'dark'
    : 'light';
  const activeThreadElement = document.querySelector('[data-app-action-sidebar-thread-id][data-app-action-sidebar-thread-active="true"]')
    ?? document.querySelector('[data-app-action-sidebar-thread-id][aria-current="page"]');
  const activeThreadKey = activeThreadElement?.getAttribute('data-app-action-sidebar-thread-id')
    ?? [...document.querySelectorAll('[data-above-composer-conversation-id]')]
      .find((element) => element.getClientRects().length > 0)
      ?.getAttribute('data-above-composer-conversation-id')
    ?? undefined;
  return ${buildSnapshotPayloadExpression(`{
    slots, activeThreadKey, layout, agentSource, lightingAutoOff, theme,
    ...(usage ? { usage } : {})
  }`)};
})()`;

export function buildEnsureThreadActivatedExpression(threadKey: string): string {
  return `(async () => {
      const threadKey = ${JSON.stringify(threadKey)};
      const threadIdSuffix = /(?:^|:)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
      const bareThreadId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      const canonicalThreadId = (value) => value?.match(threadIdSuffix)?.[1]?.toLowerCase() ?? value;
      const matchesThreadKeys = (left, right) => {
        if (!left || !right) return false;
        if (left.toLowerCase() === right.toLowerCase()) return true;
        return canonicalThreadId(left) === canonicalThreadId(right) &&
          (bareThreadId.test(left) || bareThreadId.test(right));
      };
      const activeSidebarThreadKey = () => document.querySelector('[data-app-action-sidebar-thread-id][data-app-action-sidebar-thread-active="true"]')
          ?.getAttribute('data-app-action-sidebar-thread-id')
        ?? document.querySelector('[data-app-action-sidebar-thread-id][aria-current="page"]')
          ?.getAttribute('data-app-action-sidebar-thread-id')
        ?? null;
      const activeComposerThreadKey = () => [...document.querySelectorAll('[data-above-composer-conversation-id]')]
        .find((element) => element.getClientRects().length > 0)
        ?.getAttribute('data-above-composer-conversation-id')
        ?? null;
      const sidebarThreadKeys = () => [...document.querySelectorAll('[data-app-action-sidebar-thread-id]')]
        .map((element) => element.getAttribute('data-app-action-sidebar-thread-id'))
        .filter(Boolean);
      const selectSidebarThreadKey = (candidate, sidebarCandidates = sidebarThreadKeys()) => {
        const exact = sidebarCandidates.find((sidebarCandidate) => sidebarCandidate.toLowerCase() === candidate.toLowerCase());
        if (exact) return exact;
        const equivalent = [...new Set(sidebarCandidates)].filter((sidebarCandidate) => matchesThreadKeys(sidebarCandidate, candidate));
        return equivalent.length === 1 ? equivalent[0] : null;
      };
      const isActiveThread = () => {
        const sidebarCandidates = sidebarThreadKeys();
        const selectedThreadKey = selectSidebarThreadKey(threadKey, sidebarCandidates);
        const sidebarThreadKey = activeSidebarThreadKey();
        if (sidebarThreadKey) {
          return sidebarThreadKey.toLowerCase() === selectedThreadKey?.toLowerCase();
        }
        const composerThreadKey = activeComposerThreadKey();
        if (!composerThreadKey) return false;
        if (sidebarCandidates.length === 0) {
          return composerThreadKey.toLowerCase() === threadKey.toLowerCase();
        }
        const selectedComposerThreadKey = selectSidebarThreadKey(composerThreadKey, sidebarCandidates);
        return selectedThreadKey != null &&
          selectedThreadKey.toLowerCase() === selectedComposerThreadKey?.toLowerCase();
      };
      const waitForActive = async (duration) => {
        const deadline = Date.now() + duration;
        while (Date.now() < deadline) {
          if (isActiveThread()) return true;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        return isActiveThread();
      };
      if (await waitForActive(250)) return 'active';
      const items = [...document.querySelectorAll('[data-app-action-sidebar-thread-id]')];
      const selectedThreadKey = selectSidebarThreadKey(threadKey);
      const item = selectedThreadKey
        ? items.find((element) => element.getAttribute('data-app-action-sidebar-thread-id') === selectedThreadKey)
        : null;
      if (!item) return 'missing';
      const selector = 'button, a, [role="button"], [role="link"]';
      const clickable = item.matches(selector) ? item : item.querySelector(selector) ?? item.closest(selector) ?? item;
      if (typeof clickable.click === 'function') clickable.click();
      else clickable.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      return await waitForActive(1500) ? 'opened' : 'failed';
    })()`;
}
