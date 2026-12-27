'use strict';
/**
 * Keeps the API answering while MongoDB is unreachable. Load-time safe: no config or DB
 * access at require time.
 *
 * - The first connection is retried with backoff (1 s doubling up to 30 s) until it
 *   succeeds, then onFirstConnect runs once (index setup, tailer start). After that the
 *   driver reconnects by itself.
 * - Reachability follows the driver's own server monitoring (topologyDescriptionChanged),
 *   so the API can answer 503 at once instead of each request waiting for the driver's
 *   30 s server-selection timeout and then never answering.
 * - isMongoUnavailableError() lets the process-level rejection guard ignore errors caused
 *   by a database outage: restarting the process does not bring the database back, and a
 *   restart drops in-memory work (signup payment polls).
 *
 * Driver 5.x: a failed client.connect() closes its own topology and the next connect()
 * builds a new one, so the same client is retried. Never call client.close() on a failed
 * attempt: a closed client cannot be connected again.
 */

const UNAVAILABLE_ERRORS = new Set([
	'MongoServerSelectionError',
	'MongoNetworkError',
	'MongoNetworkTimeoutError',
	'MongoNotConnectedError',
	'MongoTopologyClosedError',
	'MongoPoolClearedError',
]);

function isMongoUnavailableError(err) {
	for (let e = err, depth = 0; e && depth < 5; e = e.cause, depth++) {
		if (UNAVAILABLE_ERRORS.has(e.name)) return true;
	}
	return false;
}

let current = null;

function createDbConnection({ client, onFirstConnect, log = () => {}, minDelayMs = 1000, maxDelayMs = 30000, schedule = setTimeout }) {
	let connected = false;
	let reachable = false;
	let attempts = 0;

	// The test suites' mock clients have no event emitter: they count as always reachable.
	if (typeof client.on === 'function') {
		client.on('topologyDescriptionChanged', (ev) => {
			const now = Boolean(ev && ev.newDescription && ev.newDescription.hasDataBearingServers);
			if (connected && now !== reachable) {
				log(now ? 'MongoDB reachable again' : 'MongoDB unreachable: database routes answer 503 until it is back');
			}
			reachable = now;
		});
	}

	function attempt() {
		attempts++;
		Promise.resolve()
			.then(() => client.connect())
			.then((connectedClient) => {
				connected = true;
				reachable = true;
				log('MongoDB connected' + (attempts > 1 ? ' after ' + attempts + ' attempts' : ''));
				try {
					onFirstConnect(connectedClient || client);
				} catch (e) {
					log('setup after MongoDB connect failed: ' + (e && e.message));
				}
			}, (err) => {
				const delay = Math.min(maxDelayMs, minDelayMs * 2 ** (attempts - 1));
				log('MongoDB connect attempt ' + attempts + ' failed (' + ((err && (err.name || err.message)) || 'error') + '), retrying in ' + Math.round(delay / 1000) + ' s');
				schedule(attempt, delay);
			});
	}

	const connection = {
		isReady: () => connected && reachable,
		state: () => (!connected ? 'connecting' : reachable ? 'connected' : 'unavailable'),
	};
	current = connection;
	attempt();
	return connection;
}

// For the process-level rejection guard, which is registered before the connection exists.
function isDbReady() {
	return current ? current.isReady() : true;
}

module.exports = { createDbConnection, isMongoUnavailableError, isDbReady };
