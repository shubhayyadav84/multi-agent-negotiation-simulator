const express = require('express');
const router = express.Router();
const { verifyFirebaseToken } = require('../middleware/authMiddleware');
const { createRateLimiter } = require('../middleware/rateLimiter');
const {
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
} = require('../controllers/simulationController');

const simulationCreateLimiter = createRateLimiter({
  windowMs: 60_000,
  maxRequests: 25,
  message: 'Too many simulation start/run requests. Please wait a minute.',
});

// Enforce server-side Firebase authentication on all simulation endpoints
router.use(verifyFirebaseToken);

router.post('/start', simulationCreateLimiter, startSimulation);
router.get('/', listSimulations);
router.get('/:id/recommendations', getSimulationRecommendations);
router.get('/:id/summary', getSimulationSummary);
router.get('/:id', getSimulationState);
router.get('/:id/export', exportSimulation);
router.post('/:id/step', advanceSimulationStep);
router.post('/:id/deadlock/action', handleDeadlockResolutionAction);
router.post('/:id/run', simulationCreateLimiter, runFullSimulation);
router.post('/:id/pause', pauseSimulation);
router.post('/:id/resume', resumeSimulation);
router.post('/:id/end', endSimulation);
router.post('/:id/restart', restartSimulation);

module.exports = router;
