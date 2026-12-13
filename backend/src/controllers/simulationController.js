/**
 * Simulation Controller
 * HTTP API Controller connecting Express routes to the Orchestrator Agent service.
 */

const { db } = require('../db/db');
const { orchestratorService } = require('../services/orchestratorService');
const { generateTacticalCoaching } = require('../services/tacticalCoachingService');

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function sanitizePlainObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const clean = {};
  for (const [key, val] of Object.entries(obj)) {
    if (DANGEROUS_KEYS.has(key)) continue;
    if (val !== null && typeof val === 'object' && !Array.isArray(val)) {
      clean[key] = sanitizePlainObject(val);
    } else if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
      clean[key] = val;
    }
  }
  return clean;
}

function sanitizeCustomAgents(customAgents) {
  if (!Array.isArray(customAgents)) return null;
  const ALLOWED_PERSONALITIES = new Set(['Aggressive', 'Collaborative', 'Risk-Averse', 'Analytical', 'Human']);
  return customAgents.slice(0, 5).map((ag) => {
    if (!ag || typeof ag !== 'object') return {};
    const personality = ALLOWED_PERSONALITIES.has(ag.personality) ? ag.personality : 'Collaborative';
    return {
      id: typeof ag.id === 'string' ? ag.id.slice(0, 64) : undefined,
      role: typeof ag.role === 'string' ? ag.role.slice(0, 80) : undefined,
      name: typeof ag.name === 'string' ? ag.name.slice(0, 120) : undefined,
      goal: typeof ag.goal === 'string' ? ag.goal.slice(0, 500) : undefined,
      personality,
      is_human: ag.is_human === true || personality === 'Human',
    };
  });
}

function validateOfferValue(val) {
  if (val === null || val === undefined || val === '') return { valid: true, value: null };
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0 || num > 100_000_000) {
    return { valid: false, error: 'Offer value must be a finite number between 0 and 100,000,000.' };
  }
  return { valid: true, value: num };
}

/**
 * Verify user ownership of simulation (deny-by-default)
 */
function isUserAuthorizedForSim(sim, req) {
  if (!sim || !req?.user) return false;
  if (req.user.uid && sim.user_id && req.user.uid === sim.user_id) return true;
  if (req.user.email && sim.user_email && req.user.email.toLowerCase() === sim.user_email.toLowerCase()) return true;
  return false;
}

async function loadAuthorizedSim(id, req, res) {
  const sim = await db.getSimulation(id);
  if (!sim) {
    res.status(404).json({ success: false, error: 'Simulation not found' });
    return null;
  }
  if (!isUserAuthorizedForSim(sim, req)) {
    res.status(403).json({
      success: false,
      error: 'Forbidden: You do not have permission to access this simulation.',
    });
    return null;
  }
  return sim;
}

function sendSafeServerError(res, err, fallbackMsg = 'Internal server error.') {
  const msg = process.env.NODE_ENV === 'production' ? fallbackMsg : (err?.message || fallbackMsg);
  return res.status(500).json({ success: false, error: msg });
}

/**
 * Start or Initialize a Simulation
 * POST /api/simulations/start
 */
async function startSimulation(req, res) {
  try {
    const {
      scenarioId = 'vendor-pricing',
      customAgents = null,
      maxRounds = null,
    } = req.body || {};

    const effectiveUserId = req.user.uid;
    const effectiveUserEmail = req.user.email || null;

    let clampedRounds = null;
    if (maxRounds !== null && maxRounds !== undefined) {
      const parsedRounds = Number(maxRounds);
      if (!Number.isInteger(parsedRounds) || parsedRounds < 1 || parsedRounds > 20) {
        return res.status(400).json({ success: false, error: 'maxRounds must be an integer between 1 and 20.' });
      }
      clampedRounds = parsedRounds;
    }

    const fullState = await orchestratorService.initializeSimulation({
      scenarioId: typeof scenarioId === 'string' ? scenarioId.slice(0, 64) : 'vendor-pricing',
      customAgents: sanitizeCustomAgents(customAgents),
      maxRounds: clampedRounds,
      userEmail: effectiveUserEmail,
      userId: effectiveUserId,
    });

    return res.status(201).json({
      success: true,
      data: fullState,
    });
  } catch (err) {
    console.error('[Simulation Controller] Error starting simulation:', err);
    return sendSafeServerError(res, err, 'Failed to start simulation.');
  }
}

/**
 * Get Simulation by ID
 * GET /api/simulations/:id
 */
async function getSimulationState(req, res) {
  try {
    const sim = await loadAuthorizedSim(req.params.id, req, res);
    if (!sim) return;

    return res.json({ success: true, data: sim });
  } catch (err) {
    return sendSafeServerError(res, err, 'Failed to retrieve simulation.');
  }
}
/**
 * Generate Tactical Coaching Recommendations
 * GET /api/simulations/:id/recommendations
 */
async function getSimulationRecommendations(req, res) {
  try {
    const sim = await loadAuthorizedSim(req.params.id, req, res);
    if (!sim) return;

    const recommendations = generateTacticalCoaching(sim);

    return res.json({
      success: true,
      data: recommendations,
    });
  } catch (err) {
    console.error('[Simulation Controller] Coaching error:', err);

    return res.status(422).json({
      success: false,
      error: process.env.NODE_ENV === 'production' ? 'Unable to generate coaching recommendations.' : err.message,
    });
  }
}

/**
 * List all simulations scoped strictly to authenticated user
 * GET /api/simulations
 */
async function listSimulations(req, res) {
  try {
    const { limit = 50 } = req.query || {};
    const effectiveUserId = req.user.uid;
    const effectiveUserEmail = req.user.email || null;
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 50));

    const list = await db.listSimulations({
      userEmail: effectiveUserEmail,
      userId: effectiveUserId,
      limit: safeLimit,
    });
    return res.json({ success: true, data: list });
  } catch (err) {
    return sendSafeServerError(res, err, 'Failed to list simulations.');
  }
}

/**
 * Advance Simulation by One Step / Turn
 * POST /api/simulations/:id/step
 */
async function advanceSimulationStep(req, res) {
  try {
    const { id } = req.params;
    const sim = await loadAuthorizedSim(id, req, res);
    if (!sim) return;

    const { humanMove, message, offer_value, action, terms, stance, isDeadlockAction } = req.body || {};
    const rawMove = humanMove && typeof humanMove === 'object' ? humanMove : (message || action || offer_value !== undefined ? { message, offer_value, action, terms, stance, isDeadlockAction } : null);

    let customMove = null;
    if (rawMove) {
      if (rawMove.message !== undefined && typeof rawMove.message !== 'string') {
        return res.status(400).json({ success: false, error: 'Message must be a string.' });
      }
      if (rawMove.message && rawMove.message.length > 2000) {
        return res.status(400).json({ success: false, error: 'Message exceeds 2000 character limit.' });
      }
      const offerCheck = validateOfferValue(rawMove.offer_value);
      if (!offerCheck.valid) {
        return res.status(400).json({ success: false, error: offerCheck.error });
      }
      customMove = {
        message: rawMove.message || '',
        offer_value: offerCheck.value,
        action: typeof rawMove.action === 'string' ? rawMove.action.toUpperCase().slice(0, 32) : undefined,
        terms: sanitizePlainObject(rawMove.terms),
        stance: typeof rawMove.stance === 'string' ? rawMove.stance.slice(0, 64) : undefined,
        isDeadlockAction: Boolean(rawMove.isDeadlockAction),
      };
    }

    // If deadlock resolution is active and action is a deadlock resolution decision
    if (sim.deadlock_resolution?.active && customMove && (customMove.isDeadlockAction || ['ACCEPT', 'REJECT', 'COUNTER_OFFER', 'COUNTER'].includes((customMove.action || '').toUpperCase()))) {
      const result = await orchestratorService.handleDeadlockAction(id, customMove);
      return res.json({
        success: true,
        data: result.simulation,
        deadlockResolution: result.deadlockResolution,
        message: result.message,
      });
    }

    const result = await orchestratorService.advanceStep(id, customMove);

    return res.json({
      success: true,
      data: result.simulation,
      turnTaken: result.turnTakenBy,
      action: result.action,
      offerValue: result.offerValue,
      stoppingConditionMet: result.stoppingConditionMet,
      deadlockInitiated: result.deadlockInitiated,
      waitingForHuman: result.waitingForHuman,
      message: result.message,
    });
  } catch (err) {
    console.error('[Simulation Controller] Error in step:', err);
    return sendSafeServerError(res, err, 'Failed to advance simulation step.');
  }
}

/**
 * Handle Deadlock Resolution Action
 * POST /api/simulations/:id/deadlock/action
 */
async function handleDeadlockResolutionAction(req, res) {
  try {
    const { id } = req.params;
    const sim = await loadAuthorizedSim(id, req, res);
    if (!sim) return;

    const { action, offer_value, terms, message, sender_role, confirmDeadlock } = req.body || {};
    if (message && (typeof message !== 'string' || message.length > 2000)) {
      return res.status(400).json({ success: false, error: 'Message must be a string up to 2000 characters.' });
    }
    const offerCheck = validateOfferValue(offer_value);
    if (!offerCheck.valid) {
      return res.status(400).json({ success: false, error: offerCheck.error });
    }

    const result = await orchestratorService.handleDeadlockAction(id, {
      action: typeof action === 'string' ? action.toUpperCase().slice(0, 32) : action,
      offer_value: offerCheck.value,
      terms: sanitizePlainObject(terms),
      message: message || '',
      sender_role: typeof sender_role === 'string' ? sender_role.slice(0, 80) : undefined,
      confirmDeadlock: Boolean(confirmDeadlock),
    });

    return res.json({
      success: true,
      data: result.simulation,
      deadlockResolution: result.deadlockResolution,
      message: result.message,
    });
  } catch (err) {
    console.error('[Simulation Controller] Error in deadlock action:', err);
    return sendSafeServerError(res, err, 'Failed to process deadlock action.');
  }
}

/**
 * Run full simulation until completion or deadlock
 * POST /api/simulations/:id/run
 */
async function runFullSimulation(req, res) {
  try {
    const { id } = req.params;
    const sim = await loadAuthorizedSim(id, req, res);
    if (!sim) return;

    const { maxSteps = 25 } = req.body || {};
    const safeMaxSteps = Math.min(25, Math.max(1, Number(maxSteps) || 25));
    const result = await orchestratorService.runFullSimulation(id, safeMaxSteps);

    return res.json({
      success: true,
      data: result.simulation,
      stepsTaken: result.stepsTaken,
    });
  } catch (err) {
    console.error('[Simulation Controller] Error in runFullSimulation:', err);
    return sendSafeServerError(res, err, 'Failed to run simulation.');
  }
}

/**
 * Pause Simulation
 * POST /api/simulations/:id/pause
 */
async function pauseSimulation(req, res) {
  try {
    const { id } = req.params;
    const existing = await loadAuthorizedSim(id, req, res);
    if (!existing) return;

    const sim = await orchestratorService.pauseSimulation(id);
    return res.json({ success: true, data: sim });
  } catch (err) {
    return sendSafeServerError(res, err, 'Failed to pause simulation.');
  }
}

/**
 * Resume Simulation
 * POST /api/simulations/:id/resume
 */
async function resumeSimulation(req, res) {
  try {
    const { id } = req.params;
    const existing = await loadAuthorizedSim(id, req, res);
    if (!existing) return;

    const sim = await orchestratorService.resumeSimulation(id);
    return res.json({ success: true, data: sim });
  } catch (err) {
    return sendSafeServerError(res, err, 'Failed to resume simulation.');
  }
}

/**
 * End Simulation manually
 * POST /api/simulations/:id/end
 */
async function endSimulation(req, res) {
  try {
    const { id } = req.params;
    const existing = await loadAuthorizedSim(id, req, res);
    if (!existing) return;

    const { reason } = req.body || {};
    const safeReason = typeof reason === 'string' ? reason.slice(0, 300) : undefined;
    const sim = await orchestratorService.endSimulation(id, safeReason);
    return res.json({ success: true, data: sim });
  } catch (err) {
    return sendSafeServerError(res, err, 'Failed to end simulation.');
  }
}

/**
 * Restart Simulation
 * POST /api/simulations/:id/restart
 */
async function restartSimulation(req, res) {
  try {
    const { id } = req.params;
    const existing = await loadAuthorizedSim(id, req, res);
    if (!existing) return;

    const sim = await orchestratorService.restartSimulation(id);
    return res.status(201).json({ success: true, data: sim });
  } catch (err) {
    return sendSafeServerError(res, err, 'Failed to restart simulation.');
  }
}

/**
 * Export Simulation Data (JSON or CSV)
 * GET /api/simulations/:id/export?format=json|csv
 */
async function exportSimulation(req, res) {
  try {
    const { id } = req.params;
    const sim = await loadAuthorizedSim(id, req, res);
    if (!sim) return;

    const format = (req.query.format || 'json').toLowerCase();

    if (format === 'csv') {
      const messages = sim.messages || [];
      const headers = ['Round', 'Sender Name', 'Sender Role', 'Personality', 'Action', 'Offer Value', 'Message', 'Created At'];
      const escapeCsv = (val) => {
        if (val === null || val === undefined) return '""';
        let str = String(val);
        // Neutralize spreadsheet formula injection (=, +, -, @, tab, CR)
        if (/^[=+\-@\t\r]/.test(str)) {
          str = `'${str}`;
        }
        str = str.replace(/"/g, '""');
        return `"${str}"`;
      };

      const rows = messages.map(m => [
        m.round_number || '',
        escapeCsv(m.sender_name),
        escapeCsv(m.sender_role),
        escapeCsv(m.personality || ''),
        escapeCsv(m.action || ''),
        m.offer_value !== null && m.offer_value !== undefined ? m.offer_value : '',
        escapeCsv(m.message || ''),
        escapeCsv(m.created_at || ''),
      ].join(','));

      const csvContent = [headers.join(','), ...rows].join('\n');
      const safeId = String(id).replace(/[^a-zA-Z0-9_-]/g, '');
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="simulation_${safeId}_report.csv"`);
      return res.send(csvContent);
    }

    // Default JSON export
    const safeId = String(id).replace(/[^a-zA-Z0-9_-]/g, '');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="simulation_${safeId}_report.json"`);
    return res.send(JSON.stringify(sim, null, 2));
  } catch (err) {
    return sendSafeServerError(res, err, 'Failed to export simulation.');
  }
}

/**
 * Get Post-Interaction Summary for a completed simulation
 * GET /api/simulations/:id/summary
 */
async function getSimulationSummary(req, res) {
  try {
    const { id } = req.params;
    const sim = await loadAuthorizedSim(id, req, res);
    if (!sim) return;

    if (sim.post_summary) {
      return res.json({ success: true, data: sim.post_summary });
    }

    // Generate on the fly if not yet cached
    const { generatePostInteractionSummary } = require('../services/summaryAgentService');
    const summary = generatePostInteractionSummary(sim);

    try {
      await db.updateSimulation(id, { post_summary: summary });
    } catch (saveErr) {
      console.warn('[SimulationController] Failed to persist post_summary cache:', saveErr.message);
    }

    return res.json({ success: true, data: summary });
  } catch (err) {
    return sendSafeServerError(res, err, 'Failed to load simulation summary.');
  }
}

module.exports = {
  startSimulation,
  getSimulationState,
  getSimulationRecommendations,
  getSimulationSummary,
  listSimulations,
  advanceSimulationStep,
  runFullSimulation,
  pauseSimulation,
  resumeSimulation,
  endSimulation,
  restartSimulation,
  exportSimulation,
  handleDeadlockResolutionAction,
};
