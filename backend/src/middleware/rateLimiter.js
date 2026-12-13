/**
 * Lightweight In-Memory Sliding Window Rate Limiter
 * Protects Express endpoints and LLM-backed routes from abuse and DoS without external dependencies.
 */

function createRateLimiter({
  windowMs = 60_000,
  maxRequests = 100,
  message = 'Too many requests. Please slow down and try again shortly.',
  keyGenerator = null,
} = {}) {
  const hits = new Map();

  // Periodic cleanup of expired entries to prevent unbounded memory growth
  const cleanupInterval = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits.entries()) {
      if (now >= entry.resetAt) {
        hits.delete(key);
      }
    }
  }, Math.max(30_000, windowMs));
  if (typeof cleanupInterval.unref === 'function') {
    cleanupInterval.unref();
  }

  return function rateLimitMiddleware(req, res, next) {
    const now = Date.now();
    const rawKey = keyGenerator
      ? keyGenerator(req)
      : req.user?.uid || req.ip || req.socket?.remoteAddress || 'unknown';
    const key = String(rawKey);

    let entry = hits.get(key);
    if (!entry || now >= entry.resetAt) {
      entry = { count: 1, resetAt: now + windowMs };
      hits.set(key, entry);
      return next();
    }

    entry.count += 1;
    if (entry.count > maxRequests) {
      const retryAfterSeconds = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSeconds));
      return res.status(429).json({
        success: false,
        error: message,
        code: 'RATE_LIMIT_EXCEEDED',
      });
    }

    return next();
  };
}

module.exports = { createRateLimiter };
