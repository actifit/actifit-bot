// Express 4 does not look at the promise an async route handler returns: when it rejects, the request
// is never answered and the rejection reaches the process-level logger in app.js, which restarts the
// process when many arrive together. This makes every route registered afterwards answer 500 instead.
// Load-time safe.

const METHODS = ['get', 'post', 'put', 'patch', 'delete', 'all'];

function answering(handler) {
	// an error handler (4 arguments) keeps its shape: Express recognises it by that
	if (typeof handler !== 'function' || handler.length > 3) return handler;
	return function (req, res, next) {
		const out = handler.call(this, req, res, next);
		if (out && typeof out.catch === 'function') {
			out.catch((err) => {
				console.error('route ' + req.method + ' ' + (req.route && req.route.path) + ' failed: ' + (err && err.stack ? err.stack : err));
				// no-store: a route may have allowed caching before it failed
				if (!res.headersSent) res.set('Cache-Control', 'no-store').status(500).send({ error: 'error' });
			});
		}
		return out;
	};
}

/** Call once, before the routes are registered. `app.get('setting')` keeps working. */
function answerFailedRoutes(app) {
	for (const method of METHODS) {
		const register = app[method];
		app[method] = function (path, ...handlers) {
			return register.call(this, path, ...handlers.flat(Infinity).map(answering));
		};
	}
}

module.exports = { answerFailedRoutes };
