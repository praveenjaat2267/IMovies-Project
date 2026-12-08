const Sentry = require('@sentry/node');

// Initialize Sentry for the backend (Node.js/Express)
Sentry.init({
    dsn: process.env.SENTRY_DSN,
    environment: process.env.NODE_ENV || 'development',
    release: process.env.SENTRY_RELEASE || require('../../package.json').version,
    tracesSampleRate: parseFloat(process.env.SENTRY_TRACES_SAMPLE_RATE) || 0.0
});

// Sentry v8+ auto-instruments Express requests when initialized; keep no-op for middleware order compatibility
const requestHandler = (req, res, next) => next();

// Express error handler: must be registered before any custom error middleware
const errorHandler = Sentry.expressErrorHandler();

module.exports = { Sentry, requestHandler, errorHandler };
