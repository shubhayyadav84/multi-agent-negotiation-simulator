/**
 * Strategy Library & Gemini AI Doubt Assistant Routes
 */

const express = require('express');
const router = express.Router();
const { db } = require('../db/db');
const { answerStrategyDoubt } = require('../services/geminiTutorService');
const { verifyFirebaseToken, optionalFirebaseToken } = require('../middleware/authMiddleware');
const { createRateLimiter } = require('../middleware/rateLimiter');

const chatLimiter = createRateLimiter({
  windowMs: 60_000,
  maxRequests: 20,
  message: 'Too many AI tutor messages. Please wait a moment before asking again.',
});

/**
 * GET /api/strategies
 * List all strategies with optional filters
 */
router.get('/', optionalFirebaseToken, async (req, res) => {
  try {
    const { category, difficulty, search, scenarioId } = req.query;
    const strategies = await db.listStrategies({ category, difficulty, search, scenarioId });
    return res.json({ success: true, data: strategies });
  } catch (err) {
    console.error('[Strategy Routes] Error listing strategies:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/strategies/bookmarks
 * Get list of bookmarked strategy IDs for user
 */
router.get('/bookmarks', verifyFirebaseToken, async (req, res) => {
  try {
    const userId = req.user.uid;
    const bookmarks = await db.getUserBookmarks(userId);
    return res.json({ success: true, data: bookmarks });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Failed to retrieve bookmarks.' });
  }
});

/**
 * GET /api/strategies/conversations
 * List user's doubt assistant conversations
 */
router.get('/conversations', verifyFirebaseToken, async (req, res) => {
  try {
    const userId = req.user.uid;
    const convs = await db.listStrategyConversations(userId);
    return res.json({ success: true, data: convs });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Failed to retrieve conversations.' });
  }
});

/**
 * GET /api/strategies/conversations/:id
 * Get single conversation with all its messages (strictly owned by req.user.uid)
 */
router.get('/conversations/:id', verifyFirebaseToken, async (req, res) => {
  try {
    const { id } = req.params;
    const conv = await db.getStrategyConversation(id, req.user.uid);
    if (!conv) {
      return res.status(404).json({ success: false, error: 'Conversation not found' });
    }
    const messages = await db.getStrategyChatMessages(id);
    return res.json({ success: true, data: { ...conv, messages } });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Failed to load conversation.' });
  }
});

/**
 * DELETE /api/strategies/conversations/:id
 * Delete a chat conversation (strictly owned by req.user.uid)
 */
router.delete('/conversations/:id', verifyFirebaseToken, async (req, res) => {
  try {
    const { id } = req.params;
    const deleted = await db.deleteStrategyConversation(id, req.user.uid);
    if (!deleted) {
      return res.status(404).json({ success: false, error: 'Conversation not found or unauthorized.' });
    }
    return res.json({ success: true, message: 'Conversation deleted successfully' });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Failed to delete conversation.' });
  }
});

/**
 * POST /api/strategies/chat (also mounted under /api/strategy-library/chat)
 * Ask Gemini about negotiation strategies
 */
router.post('/chat', verifyFirebaseToken, chatLimiter, async (req, res) => {
  try {
    const {
      message,
      strategyId,
      conversationId,
    } = req.body || {};

    const effectiveUserId = req.user.uid;
    const effectiveUserEmail = req.user.email || null;

    if (typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({ success: false, error: 'Message cannot be empty.' });
    }
    if (message.length > 2000) {
      return res.status(400).json({ success: false, error: 'Message exceeds maximum length of 2000 characters.' });
    }

    const result = await answerStrategyDoubt({
      message: message.trim(),
      strategyId,
      conversationId,
      userId: effectiveUserId,
      userEmail: effectiveUserEmail,
    });

    return res.json({
      success: true,
      data: result
    });
  } catch (err) {
    console.error('[Strategy Assistant] Error generating response:', err);
    return res.status(500).json({
      success: false,
      error: 'Failed to process inquiry with negotiation tutor assistant. Please try again.'
    });
  }
});

/**
 * GET /api/strategies/:id
 * Get single strategy details
 */
router.get('/:id', optionalFirebaseToken, async (req, res) => {
  try {
    const { id } = req.params;
    const strategy = await db.getStrategy(id);
    if (!strategy) {
      return res.status(404).json({ success: false, error: 'Strategy not found' });
    }
    return res.json({ success: true, data: strategy });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Failed to retrieve strategy.' });
  }
});

/**
 * POST /api/strategies/:id/bookmark
 * Bookmark a strategy
 */
router.post('/:id/bookmark', verifyFirebaseToken, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.uid;
    const userEmail = req.user.email || null;
    await db.addBookmark(userId, userEmail, id);
    return res.json({ success: true, message: 'Strategy bookmarked' });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Failed to bookmark strategy.' });
  }
});

/**
 * DELETE /api/strategies/:id/bookmark
 * Remove bookmark
 */
router.delete('/:id/bookmark', verifyFirebaseToken, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.uid;
    await db.removeBookmark(userId, id);
    return res.json({ success: true, message: 'Bookmark removed' });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Failed to remove bookmark.' });
  }
});

module.exports = router;

