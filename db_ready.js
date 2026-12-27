'use strict';
/**
 * Keeps the API answering while MongoDB is unreachable. Load-time safe: no config or DB
 * access at require time.
 *
 * - The first connection is retried with backoff (1 s doubling up to 30 s) until it
 *   succeeds, then onFirstConnect runs once (index setup, tailer start). After that the
 *   driver reconnects by itself.
 * - Each attempt is time-limited: a connect() that never settles (a frozen socket during
 *   the handshake) is abandoned, its client closed, and the next attempt uses a new one.
 * - Reachability follows the driver's own server monitoring (topologyDescriptionChanged),
 *   so the API answers 503 as soon as the driver marks the server down (immediately for a
 *   refused or reset connection, after the driver's timeouts for a stalled host) instead
 *   of each request waiting for the 30 s server-selection timeout and never answering.
 * - While the server is marked down, one ping is kept pending: the driver's monitor only
 *   checks every 10 s on its own, and the 503 gate stops the requests that would wake it,
 *   so without the ping a single reset connection would mean ~10 s of 503s.
 * - isMongoUnavailableError() lets the process-level rejection guard ignore errors caused
 *   by a database outage: restarting the process does not bring the database back, and a
 *   restart drops in-memory work (signup payment polls).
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

function createDbConnection({
	createClient,
	onFirstConnect,
	log = () => {},
	minDelayMs = 1000,
	maxDelayMs = 30000,
	attemptTimeoutMs = 45000,
	probeIntervalMs = 1000,
	schedule = setTimeout,
}) {
	let client = null;
	let connected = false;
	let reachable = false;
	let attempts = 0;
	let probing = false;

	function onTopology(ev) {
		const now = Boolean(ev && ev.newDescription && ev.newDescription.hasDataBearingServers);
		if (connected && now !== reachable) {
			log(now ? 'MongoDB reachable again' : 'MongoDB unreachable: database routes answer 503 until it is back');
		}
		reachable = now;
		if (connected && !now) probe();
	}

	function probe() {
		if (probing || reachable || typeof client.db !== 'function') return;
		probing = true;
		Promise.resolve()
			.then(() => client.db('admin').command({ ping: 1 }))
			.catch(() => {})
			.then(() => {
				probing = false;
				if (!reachable) {
					const t = schedule(probe, probeIntervalMs);
					if (t && t.unref) t.unref();
				}
			});
	}

	function newClient() {
		client = createClient();
		// The test suites' mock clients have no event emitter: they count as reachable once connected.
		if (typeof client.on === 'function') client.on('topologyDescriptionChanged', onTopology);
		return client;
	}

	function retry(reason) {
		const delay = Math.min(maxDelayMs, minDelayMs * 2 ** (attempts - 1));
		log('MongoDB connect attempt ' + attempts + ' failed (' + reason + '), retrying in ' + Math.round(delay / 1000) + ' s');
		schedule(attempt, delay);
	}

	function abandon(stale) {
		if (typeof stale.removeListener === 'function') stale.removeListener('topologyDescriptionChanged', onTopology);
		if (typeof stale.close === 'function') Promise.resolve().then(() => stale.close(true)).catch(() => {});
	}

	function attempt() {
		attempts++;
		const attemptClient = client || newClient();
		let settled = false;
		const timer = schedule(() => {
			if (settled) return;
			settled = true;
			abandon(attemptClient);
			client = null; // the next attempt builds a new client
			retry('no answer within ' + Math.round(attemptTimeoutMs / 1000) + ' s');
		}, attemptTimeoutMs);

		Promise.resolve()
			.then(() => attemptClient.connect())
			.then((connectedClient) => {
				if (settled) return; // this attempt already timed out and its client was abandoned
				settled = true;
				clearTimeout(timer);
				connected = true;
				// A real client has already reported its server through its events (connect()
				// resolves only once a server was selected); keep that, it may be newer.
				if (typeof attemptClient.on !== 'function') reachable = true;
				log('MongoDB connected' + (attempts > 1 ? ' after ' + attempts + ' attempts' : ''));
				try {
					onFirstConnect(connectedClient || attemptClient);
				} catch (e) {
					log('setup after MongoDB connect failed: ' + (e && e.message));
				}
			}, (err) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				retry((err && (err.name || err.message)) || 'error');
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
