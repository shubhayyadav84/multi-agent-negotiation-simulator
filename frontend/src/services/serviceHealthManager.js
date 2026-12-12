/**
 * Service Health & Automatic Wake-Up Manager
 *
 * Manages independent health monitoring, Render cold-start wake-up retries,
 * request deduplication, and readiness signaling for:
 *   1. Backend API (Express + Neon PostgreSQL) -> GET /api/health
 *   2. AI Reasoning Service (Python FastAPI + Gemini) -> GET /health
 *
 * Pure ES module with zero React dependencies so it can be unit-tested directly
 * and shared across application initialization, API clients, and UI status widgets.
 */

export const SERVICE_STATUS = {
  CONNECTING: 'connecting',
  WAKING: 'waking',
  CONNECTED: 'connected',
  UNAVAILABLE: 'unavailable',
};

export const SERVICE_KEYS = {
  BACKEND: 'backend',
  AI: 'ai',
};

const DEFAULT_BACKEND_URL = 'https://negotiator-backend-28r5.onrender.com';
const DEFAULT_AI_SERVICE_URL = 'https://negotiator-ai-service.onrender.com';

function readEnvVar(name, fallback) {
  try {
    const env = import.meta?.env;
    if (env && typeof env[name] === 'string' && env[name].trim()) {
      return env[name].trim();
    }
  } catch {
    // Fallback for Node.js test environments where import.meta.env is undefined
  }
  return fallback;
}

export function normalizeBaseUrl(url, fallback) {
  const chosen = typeof url === 'string' && url.trim() ? url.trim() : fallback;
  return chosen.replace(/\/+$/, '');
}

export function getServiceEndpoints() {
  const backendBase = normalizeBaseUrl(
    readEnvVar('VITE_BACKEND_URL', DEFAULT_BACKEND_URL),
    DEFAULT_BACKEND_URL
  );
  const aiBase = normalizeBaseUrl(
    readEnvVar('VITE_AI_SERVICE_URL', DEFAULT_AI_SERVICE_URL),
    DEFAULT_AI_SERVICE_URL
  );

  return {
    backendBase,
    backendHealthUrl: `${backendBase}/api/health`,
    aiBase,
    aiHealthUrl: `${aiBase}/health`,
  };
}

function validateHealthPayload(key, payload) {
  if (!payload || typeof payload !== 'object') {
    return { valid: false, reason: 'Invalid non-JSON health response' };
  }

  const statusText = String(payload.status || '').toUpperCase().trim();
  if (key === SERVICE_KEYS.BACKEND) {
    if (statusText !== 'ONLINE') {
      return { valid: false, reason: `Backend reported status "${payload.status || 'UNKNOWN'}"` };
    }
    return { valid: true };
  }

  if (key === SERVICE_KEYS.AI) {
    if (!['ONLINE', 'OK', 'HEALTHY'].includes(statusText)) {
      return { valid: false, reason: `AI Service reported status "${payload.status || 'UNKNOWN'}"` };
    }
    return { valid: true };
  }

  return { valid: true };
}

function createInitialServiceState(key, name, healthUrl) {
  return {
    key,
    name,
    healthUrl,
    status: SERVICE_STATUS.CONNECTING,
    attempts: 0,
    latencyMs: null,
    error: null,
    details: null,
    lastCheckedAt: null,
  };
}

/**
 * Factory creating an isolated Service Health & Wake-Up Manager instance.
 */
export function createServiceHealthManager(options = {}) {
  const endpoints = getServiceEndpoints();
  const backendHealthUrl = options.backendHealthUrl || endpoints.backendHealthUrl;
  const aiHealthUrl = options.aiHealthUrl || endpoints.aiHealthUrl;

  const attemptTimeoutMs = options.attemptTimeoutMs ?? 12000;
  const retryDelayMs = options.retryDelayMs ?? 3500;
  const overallTimeoutMs = options.overallTimeoutMs ?? 90000;
  const wakingThresholdMs = options.wakingThresholdMs ?? 2500;
  const fetchImpl = options.fetchImpl || ((...args) => globalThis.fetch(...args));
  const now = options.now || (() => Date.now());

  const state = {
    [SERVICE_KEYS.BACKEND]: createInitialServiceState(
      SERVICE_KEYS.BACKEND,
      'Backend API',
      backendHealthUrl
    ),
    [SERVICE_KEYS.AI]: createInitialServiceState(
      SERVICE_KEYS.AI,
      'AI Reasoning Service',
      aiHealthUrl
    ),
  };

  const listeners = new Set();
  const inFlightPromises = {
    [SERVICE_KEYS.BACKEND]: null,
    [SERVICE_KEYS.AI]: null,
  };
  const activeAbortControllers = new Set();
  const activeTimers = new Set();
  let disposed = false;

  function getSnapshot() {
    return {
      backend: { ...state[SERVICE_KEYS.BACKEND] },
      ai: { ...state[SERVICE_KEYS.AI] },
      isBackendReady: state[SERVICE_KEYS.BACKEND].status === SERVICE_STATUS.CONNECTED,
      isAiReady: state[SERVICE_KEYS.AI].status === SERVICE_STATUS.CONNECTED,
      isAnyWaking:
        state[SERVICE_KEYS.BACKEND].status === SERVICE_STATUS.CONNECTING ||
        state[SERVICE_KEYS.BACKEND].status === SERVICE_STATUS.WAKING ||
        state[SERVICE_KEYS.AI].status === SERVICE_STATUS.CONNECTING ||
        state[SERVICE_KEYS.AI].status === SERVICE_STATUS.WAKING,
      isAllConnected:
        state[SERVICE_KEYS.BACKEND].status === SERVICE_STATUS.CONNECTED &&
        state[SERVICE_KEYS.AI].status === SERVICE_STATUS.CONNECTED,
      hasAnyUnavailable:
        state[SERVICE_KEYS.BACKEND].status === SERVICE_STATUS.UNAVAILABLE ||
        state[SERVICE_KEYS.AI].status === SERVICE_STATUS.UNAVAILABLE,
    };
  }

  function notify() {
    if (disposed) return;
    const snapshot = getSnapshot();
    listeners.forEach((listener) => {
      try {
        listener(snapshot);
      } catch (err) {
        console.warn('[ServiceHealth] Subscriber callback error:', err);
      }
    });
  }

  function updateServiceState(key, patch) {
    state[key] = {
      ...state[key],
      ...patch,
    };
    notify();
  }

  function sleep(ms) {
    return new Promise((resolve) => {
      const id = setTimeout(() => {
        activeTimers.delete(id);
        resolve();
      }, ms);
      activeTimers.add(id);
    });
  }

  async function probeSingleAttempt(key, timeoutMs) {
    const targetUrl = state[key].healthUrl;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    if (controller) activeAbortControllers.add(controller);

    const startedAt = now();
    let timeoutId = null;

    try {
      if (controller) {
        timeoutId = setTimeout(() => {
          activeTimers.delete(timeoutId);
          controller.abort();
        }, timeoutMs);
        activeTimers.add(timeoutId);
      }

      const res = await fetchImpl(targetUrl, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        cache: 'no-store',
        signal: controller ? controller.signal : undefined,
      });

      const latencyMs = Math.max(1, now() - startedAt);

      if (!res || !res.ok) {
        return {
          ok: false,
          latencyMs,
          error: `HTTP ${res ? res.status : 'Error'} while checking ${state[key].name}`,
        };
      }

      let data = null;
      try {
        data = await res.json();
      } catch {
        return {
          ok: false,
          latencyMs,
          error: `${state[key].name} returned non-JSON response (still starting up)`,
        };
      }

      const validation = validateHealthPayload(key, data);
      if (!validation.valid) {
        return {
          ok: false,
          latencyMs,
          error: validation.reason,
        };
      }

      return {
        ok: true,
        latencyMs,
        data,
      };
    } catch (err) {
      const latencyMs = Math.max(1, now() - startedAt);
      const isAbort = err?.name === 'AbortError';
      return {
        ok: false,
        latencyMs,
        abortedByCleanup: disposed,
        error: isAbort
          ? `${state[key].name} request timed out (service may be waking from sleep)`
          : err?.message || `Network failure connecting to ${state[key].name}`,
      };
    } finally {
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
        activeTimers.delete(timeoutId);
      }
      if (controller) activeAbortControllers.delete(controller);
    }
  }

  function wakeService(key, { forceRetry = false } = {}) {
    if (!state[key]) {
      return Promise.resolve(null);
    }

    // Already confirmed healthy: do not run unnecessary health checks
    if (state[key].status === SERVICE_STATUS.CONNECTED) {
      return Promise.resolve({ ...state[key] });
    }

    // Deduplicate simultaneous wake-up checks for the same service
    if (inFlightPromises[key]) {
      return inFlightPromises[key];
    }

    // If unavailable and caller didn't explicitly ask to retry, return current unavailable state
    if (state[key].status === SERVICE_STATUS.UNAVAILABLE && !forceRetry) {
      return Promise.resolve({ ...state[key] });
    }

    disposed = false;

    const runLoop = (async () => {
      const wakeStart = now();
      let attempts = 0;

      updateServiceState(key, {
        status: SERVICE_STATUS.CONNECTING,
        attempts: 0,
        error: null,
      });

      while (!disposed) {
        const elapsed = now() - wakeStart;
        const remaining = overallTimeoutMs - elapsed;

        if (attempts > 0 && remaining <= 250) {
          break;
        }

        attempts += 1;
        updateServiceState(key, {
          attempts,
          status: attempts === 1 ? SERVICE_STATUS.CONNECTING : SERVICE_STATUS.WAKING,
        });

        // If the first probe exceeds the waking threshold, mark service as Waking Up
        let slowWakeTimer = null;
        if (attempts === 1 && wakingThresholdMs > 0) {
          slowWakeTimer = setTimeout(() => {
            activeTimers.delete(slowWakeTimer);
            if (!disposed && state[key].status === SERVICE_STATUS.CONNECTING) {
              updateServiceState(key, {
                status: SERVICE_STATUS.WAKING,
              });
            }
          }, Math.min(wakingThresholdMs, Math.max(50, remaining)));
          activeTimers.add(slowWakeTimer);
        }

        const perAttemptBudget = Math.max(1000, Math.min(attemptTimeoutMs, Math.max(1000, remaining)));
        const probe = await probeSingleAttempt(key, perAttemptBudget);

        if (slowWakeTimer !== null) {
          clearTimeout(slowWakeTimer);
          activeTimers.delete(slowWakeTimer);
        }

        if (disposed || probe.abortedByCleanup) {
          return { ...state[key] };
        }

        if (probe.ok) {
          updateServiceState(key, {
            status: SERVICE_STATUS.CONNECTED,
            latencyMs: probe.latencyMs,
            error: null,
            details: probe.data,
            lastCheckedAt: new Date(now()).toISOString(),
          });
          // Stop immediately once confirmed healthy
          return { ...state[key] };
        }

        const elapsedAfterProbe = now() - wakeStart;
        const remainingAfterProbe = overallTimeoutMs - elapsedAfterProbe;

        if (remainingAfterProbe <= 500) {
          updateServiceState(key, {
            status: SERVICE_STATUS.UNAVAILABLE,
            error: probe.error || `${state[key].name} could not be reached within timeout.`,
            lastCheckedAt: new Date(now()).toISOString(),
          });
          return { ...state[key] };
        }

        // Keep status in WAKING and retry after configured interval
        const waitMs = Math.min(retryDelayMs, Math.max(50, remainingAfterProbe - 250));
        updateServiceState(key, {
          status: SERVICE_STATUS.WAKING,
          error: probe.error,
          lastCheckedAt: new Date(now()).toISOString(),
        });

        await sleep(waitMs);
      }

      if (!disposed && state[key].status !== SERVICE_STATUS.CONNECTED) {
        updateServiceState(key, {
          status: SERVICE_STATUS.UNAVAILABLE,
          error:
            state[key].error ||
            `${state[key].name} did not respond within ${Math.round(overallTimeoutMs / 1000)}s.`,
          lastCheckedAt: new Date(now()).toISOString(),
        });
      }

      return { ...state[key] };
    })();

    inFlightPromises[key] = runLoop.finally(() => {
      inFlightPromises[key] = null;
    });

    return inFlightPromises[key];
  }

  function startAll() {
    return Promise.all([
      wakeService(SERVICE_KEYS.BACKEND),
      wakeService(SERVICE_KEYS.AI),
    ]).then(() => getSnapshot());
  }

  function retryService(key) {
    return wakeService(key, { forceRetry: true });
  }

  function retryAll() {
    const tasks = [];
    if (state[SERVICE_KEYS.BACKEND].status !== SERVICE_STATUS.CONNECTED) {
      tasks.push(wakeService(SERVICE_KEYS.BACKEND, { forceRetry: true }));
    }
    if (state[SERVICE_KEYS.AI].status !== SERVICE_STATUS.CONNECTED) {
      tasks.push(wakeService(SERVICE_KEYS.AI, { forceRetry: true }));
    }
    if (tasks.length === 0) {
      return Promise.resolve(getSnapshot());
    }
    return Promise.all(tasks).then(() => getSnapshot());
  }

  async function waitForServices({ backend = true, ai = false } = {}) {
    const pending = [];
    if (backend) {
      pending.push(wakeService(SERVICE_KEYS.BACKEND));
    }
    if (ai) {
      pending.push(wakeService(SERVICE_KEYS.AI));
    }
    if (pending.length > 0) {
      await Promise.all(pending);
    }
    return getSnapshot();
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function cleanup() {
    disposed = true;
    activeTimers.forEach((id) => clearTimeout(id));
    activeTimers.clear();
    activeAbortControllers.forEach((ctrl) => {
      try {
        ctrl.abort();
      } catch {
        // Ignore abort errors on teardown
      }
    });
    activeAbortControllers.clear();
    inFlightPromises[SERVICE_KEYS.BACKEND] = null;
    inFlightPromises[SERVICE_KEYS.AI] = null;
  }

  return {
    getSnapshot,
    startAll,
    wakeService,
    retryService,
    retryAll,
    waitForServices,
    subscribe,
    cleanup,
  };
}

// Singleton shared across the application lifecycle
export const serviceHealthManager = createServiceHealthManager();
