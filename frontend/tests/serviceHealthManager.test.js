import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createServiceHealthManager,
  SERVICE_STATUS,
  SERVICE_KEYS,
  normalizeBaseUrl,
} from '../src/services/serviceHealthManager.js';

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    },
  };
}

function htmlColdStartResponse(status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      throw new SyntaxError('Unexpected token < in JSON');
    },
  };
}

test('1. Immediate healthy response marks both services connected and stops polling', async () => {
  const calls = { backend: 0, ai: 0 };

  const manager = createServiceHealthManager({
    backendHealthUrl: 'https://backend.example/api/health',
    aiHealthUrl: 'https://ai.example/health',
    fetchImpl: async (url) => {
      if (url.includes('backend.example')) {
        calls.backend += 1;
        return jsonResponse({ status: 'ONLINE', neon_database: 'CONNECTED' });
      }
      calls.ai += 1;
      return jsonResponse({ status: 'ONLINE', gemini_model: 'gemini-3.8-flash' });
    },
  });

  const snapshot = await manager.startAll();
  assert.equal(snapshot.backend.status, SERVICE_STATUS.CONNECTED);
  assert.equal(snapshot.ai.status, SERVICE_STATUS.CONNECTED);
  assert.equal(snapshot.isBackendReady, true);
  assert.equal(snapshot.isAiReady, true);
  assert.equal(snapshot.isAllConnected, true);
  assert.equal(calls.backend, 1);
  assert.equal(calls.ai, 1);

  // Calling startAll or waitForServices again must not issue extra checks once connected
  await manager.startAll();
  await manager.waitForServices({ backend: true, ai: true });
  assert.equal(calls.backend, 1);
  assert.equal(calls.ai, 1);

  manager.cleanup();
});

test('2. Cold start retries recover automatically and reject non-JSON Render splash responses', async () => {
  let backendAttempt = 0;
  let aiAttempt = 0;

  const manager = createServiceHealthManager({
    backendHealthUrl: 'https://backend.example/api/health',
    aiHealthUrl: 'https://ai.example/health',
    retryDelayMs: 20,
    attemptTimeoutMs: 500,
    overallTimeoutMs: 2000,
    wakingThresholdMs: 10,
    fetchImpl: async (url) => {
      if (url.includes('backend.example')) {
        backendAttempt += 1;
        if (backendAttempt === 1) return jsonResponse({ status: 'STARTING' }, 503);
        if (backendAttempt === 2) return htmlColdStartResponse(200); // Render proxy HTML must not count as ready
        return jsonResponse({ status: 'ONLINE', neon_database: 'CONNECTED' }, 200);
      }
      aiAttempt += 1;
      if (aiAttempt === 1) throw new Error('Network connection reset');
      return jsonResponse({ status: 'ONLINE', gemini_api_configured: true }, 200);
    },
  });

  const observedStatuses = [];
  manager.subscribe((snap) => observedStatuses.push(snap.backend.status));

  const snapshot = await manager.startAll();
  assert.equal(backendAttempt, 3);
  assert.equal(aiAttempt, 2);
  assert.equal(snapshot.backend.status, SERVICE_STATUS.CONNECTED);
  assert.equal(snapshot.ai.status, SERVICE_STATUS.CONNECTED);
  assert.ok(observedStatuses.includes(SERVICE_STATUS.WAKING));

  manager.cleanup();
});

test('3. Independent readiness: Backend-only wait resolves immediately even if AI service is unavailable', async () => {
  const manager = createServiceHealthManager({
    backendHealthUrl: 'https://backend.example/api/health',
    aiHealthUrl: 'https://ai.example/health',
    retryDelayMs: 20,
    attemptTimeoutMs: 100,
    overallTimeoutMs: 120,
    wakingThresholdMs: 10,
    fetchImpl: async (url) => {
      if (url.includes('backend.example')) {
        return jsonResponse({ status: 'ONLINE' }, 200);
      }
      return jsonResponse({ error: 'Service sleeping' }, 502);
    },
  });

  // Backend-only wait must resolve cleanly with backend connected without blocking on AI
  const backendOnlySnapshot = await manager.waitForServices({ backend: true, ai: false });
  assert.equal(backendOnlySnapshot.isBackendReady, true);

  // Full wait sees AI become unavailable after timeout without corrupting Backend readiness
  const finalSnapshot = await manager.waitForServices({ backend: true, ai: true });
  assert.equal(finalSnapshot.backend.status, SERVICE_STATUS.CONNECTED);
  assert.equal(finalSnapshot.ai.status, SERVICE_STATUS.UNAVAILABLE);
  assert.equal(finalSnapshot.isBackendReady, true);
  assert.equal(finalSnapshot.isAiReady, false);

  manager.cleanup();
});

test('4. Deduplication prevents duplicate simultaneous health-check requests during StrictMode / double starts', async () => {
  let backendCalls = 0;
  let aiCalls = 0;

  const manager = createServiceHealthManager({
    backendHealthUrl: 'https://backend.example/api/health',
    aiHealthUrl: 'https://ai.example/health',
    fetchImpl: async (url) => {
      await new Promise((r) => setTimeout(r, 30));
      if (url.includes('backend.example')) {
        backendCalls += 1;
        return jsonResponse({ status: 'ONLINE' }, 200);
      }
      aiCalls += 1;
      return jsonResponse({ status: 'ONLINE' }, 200);
    },
  });

  // Simulate React StrictMode double mount + concurrent callers
  await Promise.all([
    manager.startAll(),
    manager.startAll(),
    manager.waitForServices({ backend: true, ai: true }),
  ]);

  assert.equal(backendCalls, 1, 'Only one backend probe should execute concurrently');
  assert.equal(aiCalls, 1, 'Only one AI probe should execute concurrently');

  manager.cleanup();
});

test('5. Manual retry recovers unavailable service without re-checking already-connected service', async () => {
  let backendCalls = 0;
  let aiCalls = 0;
  let aiShouldSucceed = false;

  const manager = createServiceHealthManager({
    backendHealthUrl: 'https://backend.example/api/health',
    aiHealthUrl: 'https://ai.example/health',
    retryDelayMs: 15,
    attemptTimeoutMs: 80,
    overallTimeoutMs: 75,
    wakingThresholdMs: 10,
    fetchImpl: async (url) => {
      if (url.includes('backend.example')) {
        backendCalls += 1;
        return jsonResponse({ status: 'ONLINE' }, 200);
      }
      aiCalls += 1;
      if (!aiShouldSucceed) {
        return jsonResponse({ status: 'BOOTING' }, 503);
      }
      return jsonResponse({ status: 'ONLINE' }, 200);
    },
  });

  const initial = await manager.startAll();
  assert.equal(initial.backend.status, SERVICE_STATUS.CONNECTED);
  assert.equal(initial.ai.status, SERVICE_STATUS.UNAVAILABLE);
  const backendCallsAfterInit = backendCalls;

  // Now simulate AI service waking up and user clicking Retry All
  aiShouldSucceed = true;
  const retried = await manager.retryAll();

  assert.equal(retried.backend.status, SERVICE_STATUS.CONNECTED);
  assert.equal(retried.ai.status, SERVICE_STATUS.CONNECTED);
  assert.equal(backendCalls, backendCallsAfterInit, 'Retry must not re-check already connected Backend');
  assert.ok(aiCalls > 1);

  manager.cleanup();
});

test('6. URL normalization trims trailing slashes cleanly', () => {
  assert.equal(
    normalizeBaseUrl('https://negotiator-backend-28r5.onrender.com///', 'http://localhost:5000'),
    'https://negotiator-backend-28r5.onrender.com'
  );
  assert.equal(
    normalizeBaseUrl('', 'https://negotiator-ai-service.onrender.com/'),
    'https://negotiator-ai-service.onrender.com'
  );
  assert.equal(SERVICE_KEYS.BACKEND, 'backend');
  assert.equal(SERVICE_KEYS.AI, 'ai');
});
