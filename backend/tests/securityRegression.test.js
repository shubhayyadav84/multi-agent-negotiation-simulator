const assert = require('assert');
const { createRateLimiter } = require('../src/middleware/rateLimiter');
const { db } = require('../src/db/db');
const { orchestratorService } = require('../src/services/orchestratorService');
const simulationController = require('../src/controllers/simulationController');

function createMockRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    setHeader(k, v) {
      this.headers[k] = v;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    send(payload) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

async function runTests() {
  console.log('🔒 Starting Security Regression Test Suite...\n');
  let passed = 0;
  let failed = 0;

  async function test(name, fn) {
    try {
      await fn();
      console.log(`  ✅ PASS: ${name}`);
      passed++;
    } catch (err) {
      console.error(`  ❌ FAIL: ${name}`);
      console.error(`     ${err.message}`);
      failed++;
    }
  }

  await test('1. verifyFirebaseToken fails closed in production when Firebase Admin is unconfigured', async () => {
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    delete require.cache[require.resolve('../src/middleware/authMiddleware')];
    const { verifyFirebaseToken } = require('../src/middleware/authMiddleware');

    const req = { headers: { authorization: 'Bearer fake.jwt.token' } };
    const res = createMockRes();
    let nextCalled = false;
    await verifyFirebaseToken(req, res, () => {
      nextCalled = true;
    });

    process.env.NODE_ENV = prevEnv;
    assert.strictEqual(nextCalled, false);
    assert.strictEqual(res.statusCode, 503);
    assert.strictEqual(res.body.code, 'AUTH_SERVICE_UNAVAILABLE');
  });

  await test('2. verifyFirebaseToken ignores spoofed x-user-id headers in non-production fallback', async () => {
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'test';
    delete require.cache[require.resolve('../src/middleware/authMiddleware')];
    const { verifyFirebaseToken } = require('../src/middleware/authMiddleware');

    const req = {
      headers: {
        'x-user-id': 'victim_uid',
        'x-user-email': 'victim@example.com',
      },
    };
    const res = createMockRes();
    let nextCalled = false;
    await verifyFirebaseToken(req, res, () => {
      nextCalled = true;
    });

    process.env.NODE_ENV = prevEnv;
    assert.strictEqual(nextCalled, true);
    assert.strictEqual(req.user.uid, 'dev_user_1');
    assert.notStrictEqual(req.user.email, 'victim@example.com');
  });

  await test('3. simulationController blocks unauthenticated and cross-user IDOR access', async () => {
    const sim = await orchestratorService.initializeSimulation({
      scenarioId: 'vendor-pricing',
      userId: 'owner_uid_1',
      userEmail: 'owner1@example.com',
    });

    // Unauthenticated (controller deny-by-default)
    const resUnauth = createMockRes();
    await simulationController.getSimulationState({ params: { id: sim.id }, user: null }, resUnauth);
    assert.strictEqual(resUnauth.statusCode, 403);

    // Cross-user IDOR
    const resIdor = createMockRes();
    await simulationController.getSimulationState(
      { params: { id: sim.id }, user: { uid: 'attacker_uid', email: 'attacker@example.com' } },
      resIdor
    );
    assert.strictEqual(resIdor.statusCode, 403);

    // Owner allowed
    const resOwner = createMockRes();
    await simulationController.getSimulationState(
      { params: { id: sim.id }, user: { uid: 'owner_uid_1', email: 'owner1@example.com' } },
      resOwner
    );
    assert.strictEqual(resOwner.statusCode, 200);
    assert.strictEqual(resOwner.body.success, true);
  });

  await test('4. db.updateSimulation ignores unknown columns (SQL column allowlist)', async () => {
    const sim = await orchestratorService.initializeSimulation({
      scenarioId: 'vendor-pricing',
      userId: 'owner_uid_2',
      userEmail: 'owner2@example.com',
    });

    const badKey = "status = 'PAUSED' --";
    await db.updateSimulation(sim.id, { [badKey]: 'hacked' });
    const after = await db.getSimulation(sim.id);
    assert.strictEqual(after.status, sim.status);
    assert.strictEqual(after[badKey], undefined);
  });

  await test('5. db.listSimulations returns empty array without user identity', async () => {
    const list = await db.listSimulations(null, null);
    assert.deepStrictEqual(list, []);
  });

  await test('6. exportSimulation neutralizes CSV formula injection prefixes', async () => {
    const sim = await orchestratorService.initializeSimulation({
      scenarioId: 'vendor-pricing',
      userId: 'owner_uid_3',
      userEmail: 'owner3@example.com',
    });
    await db.addMessage({
      simulation_id: sim.id,
      round_number: 1,
      agent_id: 'buyer',
      agent_name: 'Buyer',
      agent_role: 'Buyer',
      message: '=CMD("calc")',
      action: 'OFFER',
      offer_value: 1000,
    });

    const res = createMockRes();
    await simulationController.exportSimulation(
      {
        params: { id: sim.id },
        query: { format: 'csv' },
        user: { uid: 'owner_uid_3', email: 'owner3@example.com' },
      },
      res
    );
    assert.strictEqual(res.statusCode, 200);
    assert.ok(String(res.body).includes("'=CMD"));
  });

  await test('7. createRateLimiter returns HTTP 429 after maxRequests', () => {
    const limiter = createRateLimiter({ windowMs: 60000, maxRequests: 2 });
    const req = { ip: '127.0.0.1', headers: {} };

    for (let i = 0; i < 2; i++) {
      const res = createMockRes();
      let called = false;
      limiter(req, res, () => {
        called = true;
      });
      assert.strictEqual(called, true);
    }

    const blockedRes = createMockRes();
    let blockedNext = false;
    limiter(req, blockedRes, () => {
      blockedNext = true;
    });
    assert.strictEqual(blockedNext, false);
    assert.strictEqual(blockedRes.statusCode, 429);
    assert.strictEqual(blockedRes.body.code, 'RATE_LIMIT_EXCEEDED');
  });

  console.log(`\nSecurity Regression Summary: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
