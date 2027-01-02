var express = require('express');
var exphbs  = require('express-handlebars');
const MongoClient = require('mongodb').MongoClient;
var utils = require('./utils');
const keyRotation = require('./key_rotation');
const loginChallenge = require('./login_challenge');
const modActions = require('./mod_actions');
const { createFetchUserDataHandler } = require('./fetch_user_data');
const sessionToken = require('./session_token');
const sessionCount = require('./session_count');
const signupStepsLib = require('./signup_steps');
// Atomic off-chain AFIT balance writes + the shared per-user AFIT lock (load-time safe).
const afitBalance = require('./afit_balance');
const adReward = require('./ad_reward');
const badges = require('./badges');
const gadgetRules = require('./gadget_rules');
const gadgetExtras = require('./gadget_extras');
const hiveOrderDelivery = require('./hive_order_delivery');
const userSettings = require('./user_settings');
// Active bans, read once a minute (ban_check.js): every ban stops gadget buying and activation,
// a security hold also stops login and the session routes.
const banCheck = require('./ban_check').createBanCheck({ getDb: () => db, log: (m) => console.log(m) });
const ACCOUNT_SUSPENDED = { success: false, error: 'account_suspended', message: 'This account is suspended. Please contact Actifit support.' };
const GADGET_BAN_REFUSAL = { 'error': 'This account cannot buy or use gadgets', 'reason': 'banned' };
const cosmetics = require('./cosmetics');
const gadgetBoostCaps = require('./gadget_boost_caps');
const inviteRewards = require('./invite_rewards');
const spotlightStar = require('./spotlight_star');
const badgeClaims = require('./badge_claims');
const threespeakUpload = require('./threespeak_upload');
const aiProxy = require('./ai_proxy');
const afitTransfers = require('./afit_transfers');
const signedTx = require('./signed_tx');
const { pricingAfitHivePrice } = require('./afit_price_floor');
// Challenge Engine (Arena) — load-safe modules (no config/Firebase at require).
var arena = require('./arena');
var arenaApi = require('./arena_api');
var arenaStandings = require('./arena_standings');
var arenaMerits = require('./arena_merits');
var arenaPools = require('./arena_pools');
var arenaTier = require('./arena_tier');
var arenaJobs = require('./arena_jobs');
var arenaRoutes = require('./arena_routes');
var arenaSpotlight = require('./arena_spotlight');
const earnedSignups = require('./earned_signups');
const newAccountDelay = require('./new_account_delay');
const { accountRow } = require('./account_row');
const notifTokens = require('./notif_tokens');
var signupWithKeys = require('./signup_with_keys');
const recaptcha = require('./recaptcha');
const promoCampaigns = require('./promo_campaigns');
var featured = require('./featured');
const phishingAccounts = require('./phishing_accounts');
// Age assurance (18+): the one gate for the apps and the website (load-time safe)
const ageGateLib = require('./age_gate');
const userPrefs = require('./user_prefs');
// MongoDB connection with retry, reachability and the 503 gate (db_ready.js)
const dbReady = require('./db_ready');
const moment = require('moment')
var crypto = require('crypto');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');

const swaggerUi = require('swagger-ui-express');
const YAML = require('yamljs');

var appPort = process.env.PORT || 3120;

// A stray rejected promise is logged, not fatal. Node terminates the process on an
// unhandled rejection by default, and many calls in this file are fire-and-forget: one
// failing DB write or notification must not end every in-flight request with it. This is
// a last line of defence, not error handling - each path should still catch its own
// errors. A burst (more than REJECTION_BURST_MAX within REJECTION_BURST_MS) means the
// process is wedged, so it exits and pm2 restarts it. A database outage is not counted:
// a restart does not bring the database back (db_ready.js retries and reconnects), and it
// would drop in-memory work such as signup payment polls.
// Registered once per process (the test suites require app.js more than once).
const REJECTION_BURST_MAX = 20;
const REJECTION_BURST_MS = 60 * 1000;
if (!process.__actifitRejectionLogger) {
	process.__actifitRejectionLogger = true;
	const recentRejections = [];
	process.on('unhandledRejection', (reason) => {
		try {
			console.error('unhandledRejection (process kept running): ' + (reason && reason.stack ? reason.stack : reason));
		} catch (_) { /* logging must never throw */ }
		if (dbReady.isMongoUnavailableError(reason) || !dbReady.isDbReady()) return;
		const now = Date.now();
		recentRejections.push(now);
		while (recentRejections.length && recentRejections[0] < now - REJECTION_BURST_MS) recentRejections.shift();
		if (recentRejections.length > REJECTION_BURST_MAX && process.env.NODE_ENV !== 'test') {
			try { console.error('unhandledRejection: ' + recentRejections.length + ' in ' + (REJECTION_BURST_MS / 1000) + 's, exiting so the process manager restarts it'); } catch (_) { /* ignore */ }
			process.exit(1);
		}
	});
}

const app = express();
require('./async_routes').answerFailedRoutes(app); // before any route

const swaggerDocument = YAML.load('./swagger.yaml');

// Serve Swagger docs with the server URL resolved dynamically from the incoming
// request, so "Try it out" calls hit the instance the docs are served from
// (instead of the hardcoded localhost in swagger.yaml).
app.use('/api-docs', swaggerUi.serve, (req, res) => {
    const protocol = req.headers['x-forwarded-proto'] || req.protocol;
    const host = req.get('host');
    const dynamicDocument = Object.assign({}, swaggerDocument, {
        servers: [{ url: protocol + '://' + host, description: 'Current server' }]
    });
    res.send(swaggerUi.generateHTML(dynamicDocument));
});


app.engine('handlebars', exphbs({defaultLayout: 'main'}));
app.set('view engine', 'handlebars');

var config = utils.getConfig();
// Arena field sizes for podium badges leave our test accounts out (read per call).
badges.setTestAccounts(() => config.arena_test_accounts);

/*
 * Trust proxy + rate-limit client-IP key. Placed here (after config loads) so
 * the hop count can come from config.json, which is maintained PER BOX -- the
 * cleanest fit for a mixed fleet with different topologies:
 *   - api / api2.actifit.io    : Cloudflare -> nginx -> node       (2 hops)
 *   - actifitbot.herokuapp.com : client -> heroku-router -> dyno   (1 hop)
 * node listens on plain HTTP :3120; without this req.ip resolves to a proxy,
 * silently breaking every express-rate-limit bucket (login/modAction/appSignup)
 * and raising ERR_ERL_UNEXPECTED_X_FORWARDED_FOR. req.protocol/req.secure also
 * rely on it. Set the NUMBER OF PROXY HOPS, never `true` (which trusts the whole
 * X-Forwarded-For chain and lets a client forge its address):
 *   - config.json "trust_proxy_hops": 2 on api/api2, 1 on Heroku
 *   - env TRUST_PROXY_HOPS overrides only when the config key is absent
 *   - otherwise defaults to 1
 * Default 1 FAILS CLOSED: wrong on a 2-hop box, req.ip degrades to the CF edge
 * IP (coarse limiting, still not spoofable); a default of 2 on the 1-hop Heroku
 * path would let a forged X-Forwarded-For resolve req.ip to an attacker value.
 */
const trustProxyRaw = (config && config.trust_proxy_hops != null)
	? config.trust_proxy_hops
	: process.env.TRUST_PROXY_HOPS;
const trustProxyHops = parseInt(trustProxyRaw, 10);
app.set('trust proxy', Number.isInteger(trustProxyHops) && trustProxyHops >= 0 ? trustProxyHops : 1);

/*
 * Rate-limit key: the real client IP as resolved by express from trust proxy.
 * We deliberately do NOT read CF-Connecting-IP: Cloudflare sets/overwrites it on
 * the api/api2 path, but on the direct Heroku path nothing strips it, so a
 * client could send CF-Connecting-IP: <random> per request and evade every
 * limiter. req.ip, with a correct per-platform hop count, is un-forgeable once
 * the Cloudflare origin is locked to CF ranges and is inherently trustworthy on
 * Heroku (the dyno is only reachable via the router).
 *
 * Normalised through ipKeyGenerator: IPv4 as-is, IPv6 collapsed to its subnet,
 * so an IPv6 client cannot rotate the low bits for a fresh bucket per request --
 * which matters because appSignupRateLimit is the only control in front of the
 * unauthenticated, AFIT-minting /app/confirmPayment route.
 */
const clientIpKey = function (req) {
	return ipKeyGenerator(req.ip);
};

// For a route guarded by a shared secret: wrong secrets are limited per IP (20 per 15 minutes,
// then 429 with a JSON body). A request with the right secret is never counted or blocked, so this
// only slows guessing down; the secrets themselves must be long and random.
// `provided(req)` reads what was sent, `expected()` the configured secret.
function wrongSecretLimit(provided, expected) {
	return rateLimit({ windowMs: 15 * 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false, keyGenerator: clientIpKey,
		message: { error: 'Too many attempts, please try again later' },
		skip: (req) => adminSecretOk(provided(req), expected()) });
}
// every route that takes config.admin_ops_token shares one count per IP
const adminOpsLimit = wrongSecretLimit((req) => adminOpsTokenProvided(req), () => config.admin_ops_token);

let ObjectId = require('mongodb').ObjectId;

const axios = require("axios");

const ethutil = require('ethereumjs-util');

let hivePrice;
let hivePriceLastUpdate;


// Connection URL
let url = config.mongo_uri;
if (config.testing){
	url = config.mongo_local;
}

//console.log('verify gadget buy');

//console.log('--- ACTUAL NODE VERSION IN RUNTIME: ' + process.version + ' ---');


var db;
var collection;
// Database Name
const db_name = config.db_name;
const collection_name = 'user_tokens';

const { Web3 } = require('web3');

const bscrpc = 'https://bsc-dataseed1.binance.org:443';

const web3 = new Web3(bscrpc);

const minABI = [
  // balanceOf
  {
	constant: true,
	inputs: [{ name: "_owner", type: "address" }],
	name: "balanceOf",
	outputs: [{ name: "balance", type: "uint256" }],
	type: "function",
  }];

//console.log(config.afitTokenAddress);
const afitContract = new web3.eth.Contract(minABI, config.afitTokenBSC);
const afitxContract = new web3.eth.Contract(minABI, config.afitxTokenBSC);
const afitBNBLPContract = new web3.eth.Contract(minABI, config.afitBNBLPTokenBSC);
const afitxBNBLPContract = new web3.eth.Contract(minABI, config.afitxBNBLPTokenBSC);

// A BSC node that accepts a call and never answers must not hold a request (or a purchase lock)
// open: such reads give up after this long.
const BSC_READ_TIMEOUT_MS = 15 * 1000;
// A BSC address as web3 reads it (a mixed-case one must carry a valid checksum, or web3 throws), with
// 0x added when it was stored without (or as 0X); null for anything else.
const bscAddress = (a) => {
	if (typeof a !== 'string') return null;
	const s = a.trim().replace(/^(0x)?(?=[0-9a-f]{40}$)/i, '0x');
	return /^0x[0-9a-fA-F]{40}$/.test(s) && web3.utils.isAddress(s) ? s : null;
};
const isBscChain = (c) => c == null || (typeof c === 'string' && c.toUpperCase() === 'BSC');
// The user's BSC address, or null: the row stored under 'BSC' first (the one the wallet page writes),
// then an older row ('bsc', null or no chain) that holds an address.
async function bscWalletOf(user) {
	const rows = await db.collection('user_wallet_address').find({ user }).toArray();
	const valid = rows.filter((r) => isBscChain(r.chain) && bscAddress(r.wallet));
	const row = valid.find((r) => r.chain === 'BSC') || valid[0];
	return row ? bscAddress(row.wallet) : null;
}



let rewardBanList = ['gelvirglenn12', 'yasirgujrati'];

// Retries the first connection until MongoDB answers, then runs onDbConnected once.
const dbConnection = dbReady.createDbConnection({
	createClient: () => new MongoClient(url),
	onFirstConnect: onDbConnected,
	log: (m) => { try { utils.log(m, 'api'); } catch (_) { /* logging must not throw */ } },
});

// a request parameter that is there, once, as text
const isText = (v) => typeof v === 'string' && v !== '';

function onDbConnected (client) {
	  console.log("Connected successfully to server");

	  db = client.db(db_name);
	  
	  
	  //print version
	/*  var adminDb = db.admin();
    adminDb.serverStatus(function(err, info) {
        if (err){
			console.log(err);
		}else{
			console.log(info.version);
		}
    })*/

	  // Get the documents collection
	  collection = db.collection(collection_name);

	  //clearCorruptData();

	  //disableUserLogin();

	  // Challenge Engine (Trello #171): ensure the arena collection indexes.
	  aiProxy.ensureIndexes(db).catch((e) => console.log('ai_proxy indexes: ' + e.message));
	  userPrefs.ensureIndexes(db).catch((e) => console.log('user_prefs indexes: ' + e.message));
	  hiveDelivery.ensureIndexes().catch((e) => console.log('gadget HIVE order indexes: ' + e.message));

	  try {
	    arena.ensureArenaIndexes(db);
	    arenaStandings.ensureStandingsIndexes(db);
	    arenaMerits.ensureMeritsIndexes(db);
	    arenaPools.ensurePoolsIndexes(db);
	    // routine_completions (Trello #186): the unique per-day key makes check-ins
	    // idempotent under concurrency. Not awaited, so .catch() is load-bearing.
	    require('./arena_verify').ensureCompletionIndexes(db).catch((e) => { try { utils.log('ensureCompletionIndexes failed: ' + (e && e.message), 'arena'); } catch (_) { /* logging must not throw */ } });
	    // Not awaited, so .catch() is load-bearing (see the ensureAfitIndexes note below):
	    // an index-build rejection must not become an unhandled rejection and a crash loop.
	    arenaApi.ensureEventsIndexes(db).catch((e) => { try { utils.log('ensureEventsIndexes failed: ' + (e && e.message), 'arena'); } catch (_) { /* logging must not throw */ } });
	    // local require: arena_afit is declared far below (line ~804), unlike its
	    // siblings at the top of this file. Same pattern as the tailer require below.
	    // .catch() is LOAD-BEARING, not defensive noise: this call is not awaited, so
	    // the synchronous try/catch around it cannot see a rejected promise. The
	    // process-level unhandledRejection logger (top of this file) is only a last line
	    // of defence; without it Node terminates on an unhandled rejection - so an index
	    // build that failed would exit the process, pm2 would restart it, and it would re-issue the same
	    // build on a 23M-document collection in a crash loop. Unlike its siblings above
	    // (small arena-only collections where a duplicate is structurally impossible),
	    // a UNIQUE index over token_transactions has realistic ways to reject: E11000 on
	    // a future duplicate pair, IndexOptionsConflict, or an aborted build.
	    require('./arena_afit').ensureAfitIndexes(db)   // unique guard on arena credit rows
	    // The handler itself must be incapable of throwing: utils.log does a
	    // synchronous appendFileSync, so an unwritable log file would re-raise the very
	    // rejection this .catch() exists to absorb and we would be back to a boot crash
	    // loop. Verified: with a bare utils.log here, tests/middleware.test.js fails to
	    // boot the app at all.
	      .catch((e) => {
	        try {
	          utils.log('arena_credit_unique index build failed; the DB-level double-credit guard is NOT in place (the code-level guard still applies): ' + (e && e.message), 'api');
	        } catch (_) { /* a logging failure must never resurrect the rejection */ }
	      });
	    // Unique partial ledger indexes (one credit per deposit trx, one web reward per
	    // activity per day) are built by hand off-peak (scripts/build_ledger_indexes.md),
	    // never here: this only warns loudly if they are missing, and adds the TTL index on
	    // the small request_locks collection. It checks the verified_tx unique index on
	    // tx_id the same way. Never rejects; the .catch() is belt and braces.
	    signupWithKeys.ensureSignupIndexes(db, (m) => utils.log(m, 'api')); // signup claims; async, never throws
	    signupStepsLib.ensureStepIndexes(db, (m) => utils.log(m, 'api')); // campaign step counts; never throws
	    earnedSignups.ensureEarnedSignupIndexes(db, (m) => utils.log(m, 'api')); // earned signup caps/codes; never throws
	    afitBalance.ensureLedgerIndexes(db, (m) => { console.log(m); try { utils.log(m, 'api'); } catch (_) { /* logging must not throw */ } })
	      .catch(() => { /* never rejects; see afit_balance.ensureLedgerIndexes */ });
	    arenaJobs.ensureArenaJobIndexes(db); // {author,date} on verified_posts (aggregation hot path)
	    featured.ensureFeaturedIndexes(db); // Actifitter of the Month (Trello #110)
	    // Arena Spotlight: unique per round. Not awaited, so .catch() is load-bearing.
	    arenaSpotlight.ensureSpotlightIndexes(db).catch((e) => { try { utils.log('ensureSpotlightIndexes failed: ' + (e && e.message), 'arena'); } catch (_) { /* logging must not throw */ } });
	    threespeakUpload.ensureUploadIndexes(db); // 3Speak upload tokens per user
	  } catch (e) {
	    utils.log(e, 'api');
	  }

	  // Friends suggestions (Trello #43): the `recentVerifiedPosts` / `recentAuthorsData`
	  // aggregates filter verified_posts by a date range but the collection had no date index,
	  // forcing a full-collection scan that made those endpoints hang. Ensure it here (idempotent,
	  // background build so it never blocks startup).
	  try {
	    let verifiedPosts = db.collection('verified_posts');
	    if (typeof verifiedPosts.createIndex === 'function') {
	      verifiedPosts.createIndex({ date: 1 })
	        .then(() => console.log('verified_posts.date index ensured'))
	        .catch(e => utils.log(e, 'api'));
	    }
	  } catch (e) {
	    utils.log(e, 'api');
	  }

	  // Challenge Engine (Trello #171 / F1 #175): tail actifit_arena ops from
	  // chain into the index. Config-gated — off unless arena_tailer_enabled is set.
	  // Runs on the SECOND_API process ONLY: the tailer is single-instance (two
	  // would double-poll). SECOND_API is the live singleton marker in this app
	  // (see disableUserLogin) - MAIN is no longer honoured for singleton work in
	  // app.js, and BOT_THREAD is unset on both api and Heroku, so a MAIN guard
	  // would never fire.
	  // This lets arena_tailer_enabled be set on every instance safely.
	  try {
	    if (config.arena_tailer_enabled && process.env.BOT_THREAD == 'SECOND_API') {
	      const arenaTailer = require('./arena_tailer');
	      arenaTailer.startArenaTailer(db, {
	        nodes: config.alt_hive_nodes,
	        officialAccount: arenaOfficialAccount,
	        startBlock: config.arena_tailer_start_block || 0,
	        // Authoritative §7.4 tier gate on ingest — the signer's real tier
	        // decides whether a community/official create is accepted (#180).
	        resolveTier: resolveArenaTier,
	        // Creator-funded challenges: lock the creator's off-chain AFIT into the
	        // prize pool at ingest (debit + 5% burn + pool). Rejects the create if
	        // the creator can't cover it, so no unfunded prize is ever indexed.
	        fundChallenge: arenaFundChallenge,
	        // Same posting-key rotation rule as the HTTP routes: ops signed by a flagged
	        // account (or before a cleared account's key change) are held, not indexed.
	        keyRotationCheck: keyRotationTracker.checkChainOp,
	        // Ops must be signed with the account's own keys.
	        signedWithOwnKeys: signedTx.signedWithOwnKeys,
	        getAccounts: utils.getHiveAccounts,
	        // JoinChallenge CAPI event for consented campaign accounts (fire and forget)
	        onJoined: (ev) => promoJoinConversions(ev),
	        // Age assurance (18+): join, checkin and challenge_create from a flagged signer are refused,
	        // and the same for an account on a security hold (an unreadable ban list retries the block)
	        isAgeRestricted: async (u) => {
	          if (await ageGate.isFlagged(u)) return true;
	          const ban = await banCheck.status(u);
	          if (ban === null) throw new Error('ban list unavailable');
	          return ban.hold;
	        },
	        log: (m) => utils.log(m, 'arena'),
	      });
	      console.log('Arena tailer started');
	    }
	  } catch (e) {
	    utils.log(e, 'api');
	  }
}

async function clearCorruptData(){
	let res = await db.collection('token_transactions').deleteMany({exchange: 'HE'});
	console.log(res);
	console.log('done');
}

let schedule = require('node-schedule')

const SSC = require('sscjs');
const ssc = new SSC(config.steem_engine_rpc);

const hsc = new SSC(config.hive_engine_rpc);

let rule = new schedule.RecurrenceRule();

//tracking AFITX data
let usersAFITXBal = [];
let usersAFITXBalSE = [];
let usersAFITXBalHE = [];
let fullSortedAFITXList = [];



//similarly fetch AFIT data
let usersAFITBal = [];
let usersAFITBalSE = [];
let usersAFITBalHE = [];
let fullSortedAFITList = [];

//initial fetch

//fetchAFITXBal(0);

//fetchAFITBal(0);

if (process.env.NODE_ENV !== 'test') {
  launchHEFetch();
}
//setTimeout(launchHEFetch, 10000);

async function launchHEFetch(){
	console.log('looking up HE data')
	fetchAFITXBalHE();

	fetchAFITBalHE();
}



  
//fetch new AFITX user account balance every 5 mins
let scJob;
if (process.env.NODE_ENV !== 'test') {
  scJob = schedule.scheduleJob('*/5 * * * *', async function(){
    //NOTE: do NOT clear usersAFITBal / usersAFITXBal here. The HE fetchers
    //below build a complete list and swap it in atomically only on success,
    //so a failed/partial refresh keeps the last known-good balances live
    //instead of zeroing everyone out for that round.
    //fetchAFITXBal(0);

    //fetchAFITBal(0);

    setTimeout(launchHEFetch, 10000);
    
    //reset to zero, might need to revisit this when reputting SE to action
  /*usersAFITBal = [];
  usersAFITXBal = [];
  
  fetchAFITXBalHE(0);

  fetchAFITBalHE(0);
  */
  
    //only run cleanup on secondary thread to avoid duplication of effort and collision
    if (process.env.BOT_THREAD == 'SECOND_API'){
      disableUserLogin();
      link3SpeakUploads();
    }
  });
}

// Links uploaded videos to their report posts on 3Speak (mandatory, or the video never
// shows in 3Speak's feeds). SECOND_API only, so each video is linked once.
const link3SpeakUploads = threespeakUpload.createLinker(() => threespeakUpload.linkPendingUploads(db, {
	apiKey: config.threespeak_embed_api_key,
	getContent: (author, permlink) => utils.hive.api.getContentAsync(author, permlink),
}));

////CORS IS NOW HANDLED AT LEVEL OF NGINX
//allows setting acceptable origins to be included across all function calls

if (process.env.BOT_THREAD != 'SECOND_API'){
	app.use(function(req, res, next) {
	  
		res.setHeader('Access-Control-Allow-Origin', '*');
		res.setHeader('Access-Control-Allow-Headers', 'Origin,  X-Requested-With, Content-Type, Accept, x-acti-token');
	  
		next();
	});
}



/**************  only start API endpoint calls after here ************************/

app.get('/', function (req, res) {
    res.send('{}');
});

// Process and database state, for monitoring. 503 while the database is not reachable.
app.get('/health', function (req, res) {
	const ready = dbConnection.isReady();
	res.status(ready ? 200 : 503).send({ status: ready ? 'ok' : 'degraded', db: dbConnection.state() });
});

// While the driver reports the database unreachable, the routes below answer 503 instead
// of failing on an undefined db or waiting for the driver's 30 s timeout and never
// answering. retryable/retry_after: clients that poll (the signup page) keep polling.
// CORS preflights pass, so browsers see the real answer instead of a network error.
app.use(function (req, res, next) {
	if (req.method === 'OPTIONS' || dbConnection.isReady()) return next();
	res.set('Retry-After', '30');
	return res.status(503).send({ error: 'Service temporarily unavailable, please retry shortly', retryable: true, retry_after: 30 });
});

var bodyParser = require('body-parser');
app.use(bodyParser.json()); // support json encoded bodies
app.use(bodyParser.urlencoded({ extended: true })); // support encoded bodies

// Request fields are plain values. Reject any request carrying object keys that start
// with '$' (database query operators) anywhere in the query string or body, and treat
// input nested deeper than 10 levels as invalid too.
function hasOperatorKey(value, depth) {
	if (!value || typeof value !== 'object') return false;
	if (depth > 10) return true;
	return Object.keys(value).some(k => k.startsWith('$') || hasOperatorKey(value[k], depth + 1));
}
app.use(function (req, res, next) {
	if (hasOperatorKey(req.query, 0) || hasOperatorKey(req.body, 0)) {
		return res.status(400).send({ error: 'Invalid request' });
	}
	next();
});


let jwt = require('jsonwebtoken');

// Age assurance (18+), see age_gate.js and CLAUDE.md. Off with age_gate_enabled: false.
const ageGate = ageGateLib.createAgeGate({ getDb: () => db, getConfig: () => config, log: (m) => utils.log(m, 'api') });

//function ensures user is properly logged in
//TODO consider adjusting to first token auth then move user auth to inner functions or skip it
let checkHdrs = (req, res, next) => {
	let token = req.headers['x-acti-token'] || req.headers['authorization']; // Express headers are auto converted to lowercase
	  
	  if (token) {
		if (token.startsWith('Bearer ')) {
			// Remove Bearer from string
			token = token.slice(7, token.length);
		}
		req.query.token = token;
		jwt.verify(token, config.secret, async (err, decoded) => {
		  if (err) {
			if (req.sessionOptional) return next();
			return res.json({
			  success: false,
			  message: 'Token is not valid'
			});
		  } else {
			if (!decoded.username) {
				return res.send({error: 'Invalid token payload'});
			}
			const user = decoded.username;
			// if caller also supplies ?user=, it must match the token identity
			if (req.query && req.query.user && req.query.user !== user) {
				return res.send({error: 'User mismatch'});
			}
			// age assurance (18+): a flagged account has no session routes. Checked before the
			// session lookup: flagging ends the sessions, and the app must still get this answer.
			// Only for a name from a verified token.
			try {
				if (await ageGate.isFlagged(user)) return res.status(403).send(ageGateLib.REFUSAL);
			} catch (e) {
				console.error('age gate: lookup failed - ' + (e && e.message ? e.message : e));
				return res.status(503).send({error: 'Please try again shortly'});
			}
			// a security hold ends every session route (ban_check.js)
			const ban = await banCheck.status(user);
			if (ban === null) return res.status(503).send({error: 'Please try again shortly'});
			if (ban.hold) return res.status(403).send(ACCOUNT_SUSPENDED);
			//check if user is validated with stored encrypted posting key
			let db_col = db.collection('user_login_token');
			//find existing login entry in DB
			// caught here: nothing waits for this callback, so a failed read would leave the request open
			let user_tkn;
			try {
				user_tkn = await db_col.find(sessionToken.sessionFilter(user, req.query.token)).toArray();
			} catch (e) {
				console.error('session lookup failed - ' + (e && e.message ? e.message : e));
				return res.status(503).send({error: 'Please try again shortly'});
			}
			if (!Array.isArray(user_tkn) || user_tkn.length == 0){
				if (req.sessionOptional) return next();
				console.error('Authentication failed. Key not found');
				return res.send({error: 'Authentication failed. Key not found'});
			}
			req.user = { _id: user };
			req.query.user = user; // ensure handlers always see the verified identity
			req.ppkey = user_tkn[0].ppkey;
			req.decoded = decoded;
			next();
		  }
		});
	  } else {
		return res.json({
		  success: false,
		  message: 'Auth token is not provided'
		});
	  }
};	

// How many gadget and friend confirm calls come with a login (session_count.js). Counts only.
const sessionCounter = sessionCount.createSessionCounter({
	userOf: (token) => { try { return jwt.verify(token, config.secret).username || null; } catch (_) { return null; } },
	hasSession: async (user, token) => !!(await db.collection('user_login_token').findOne(sessionToken.sessionFilter(user, token), { projection: { _id: 1 }, maxTimeMS: 5000 })),
	log: (m) => console.log(m),
});
app.use(sessionCounter.middleware);
setInterval(sessionCounter.flush, 10 * 60 * 1000);

// Posting-key rotation notice and gate for flagged accounts (see key_rotation.js).
const keyRotationTracker = keyRotation.createTracker({
	getCollection: () => db.collection('key_rotation_required'),
	getAccount: async (username) => { let data = await utils.getAccountData(username, 'HIVE'); return data && data.HIVE; },
	checkRotation: utils.checkKeyRotation,
	endSessions: (username) => db.collection('user_login_token').deleteMany({ user: username }),
});
const keyRotationStatus = keyRotationTracker.status;
const keyRotationGate = keyRotationTracker.gate;
const keyRotationGateByQuery = keyRotationTracker.gateForUser((req) => req.query && req.query.user);
// Workout routes: their transaction is claimed via claimVerifiedTx, which only accepts
// transactions included after a cleared account's key change. Gadget routes are not gated
// (see KEY_ROTATION_EXEMPT in signed_tx.js).
const keyRotationGateByParam = keyRotationTracker.gateForUser((req) => req.params && req.params.user, { exactTx: true });
// Friend routes: userA signs the transaction and is the one acting (sending, cancelling,
// accepting or dropping); its transaction is claimed via claimVerifiedTx too.
const keyRotationGateByUserA = keyRotationTracker.gateForUser((req) => req.params && req.params.userA, { exactTx: true });
// A security hold also covers the routes that take a signed transaction instead of a session.
// The account must be one plain name (a repeated or bracketed parameter arrives as an array).
function holdGateFor(getUser) {
	return async (req, res, next) => {
		const user = getUser(req);
		if (typeof user !== 'string') return res.send({ status: 'error' });
		const ban = await banCheck.status(user);
		if (ban === null) return res.status(503).send({ error: 'Please try again shortly' });
		if (ban.hold) return res.status(403).send(ACCOUNT_SUSPENDED);
		next();
	};
}
const holdGateByQuery = holdGateFor((req) => req.query.user);
const holdGateByParam = holdGateFor((req) => req.params.user);
const holdGateByUserA = holdGateFor((req) => req.params.userA);
// For session routes that take the user from the URL: it must be the session's user.
function sameUserParam(req, res, next) {
	if (!req.params || req.params.user !== req.user._id) return res.send({ error: 'User mismatch' });
	next();
}
const KEY_ROTATION_MESSAGE = keyRotation.KEY_ROTATION_MESSAGE;

/*************************** WORKOUT API *************************/



// Use POST for sending data in the request body
app.post('/saveworkout', checkHdrs, async function (req, res){
    try {
        // Ensure DB connection is available
        if (!db) {
             console.error("Database connection not available.");
             return res.status(500).json({ success: false, error: 'Database not connected.' });
        }

        // --- 1. Get User ID from Authentication Middleware ---
        // Assuming checkHdrs successfully authenticated and set req.user
        // Access the user ID from the authenticated user object attached by checkHdrs
        const userId = req.user ? (req.user._id || req.user.userId) : null; // Get user ID from req.user (_id for Mongoose/Native, userId for custom)

        if (!userId) {
            // This should ideally be handled by checkHdrs, but double-check
            console.error("Authenticated user ID is missing after checkHdrs.");
            return res.status(401).json({ success: false, error: 'Authenticated user not identified.' });
        }
		
        // --- 2. Receive Workout Data from Request Body ---
        // bodyParser.json() middleware makes req.body available
        // Now expect 'workoutName' along with 'description' and 'exercises'
        const { workoutName, description, exercises, explanation } = req.body; // Get workoutName

        // Basic validation - Add workoutName check
        if (!workoutName || typeof workoutName !== 'string' || workoutName.trim().length === 0 || // Check for non-empty string name
            !description || !exercises || !Array.isArray(exercises)) {
             console.warn("Invalid request body format: missing or invalid required fields");
             return res.status(400).json({ success: false, error: 'Invalid request data. Missing workout name, description, or exercises array, or workout name is empty.' });
        }

        // --- 3. Prepare Document for Insertion ---
        const documentToInsert = {
            userId: userId, // Use the authenticated user ID from req.user
            workoutName: workoutName.trim(), // Store the name (trim whitespace)
            description: description,
            timestamp: new Date(), // Add current server timestamp (safer than client timestamp)
            exercises: exercises,
            // Add explanation if you received it
            // explanation: explanation,
        };

        // --- 4. Get the 'userworkouts' Collection and Insert ---
        const collection = db.collection('user_workouts'); // Get the collection instance

        // Use insertOne for a single document
        const result = await collection.insertOne(documentToInsert);
		console.log(result);
        // Check if insertion was acknowledged
        if (result.acknowledged || result.insertedCount > 0) {
            console.log(`Workout '${workoutName}' saved for user ${userId}. Inserted _id: ${result.insertedId}`);
            // Send a success response
            res.status(201).json({ // Use 201 Created for successful creation
                success: true,
                message: 'Workout plan saved successfully!',
                insertedId: result.insertedId // Optionally return the new document's ID
            });
        } else {
             console.error(`Workout insertion not acknowledged for user ${userId}.`);
             res.status(500).json({ success: false, error: 'Failed to save workout plan.', details: 'Insertion not acknowledged.' });
        }

    } catch (err) {
        console.error('Server error saving workout:', err);
        // Send an error response
        res.status(500).json({
            success: false,
            error: 'Internal server error saving workout plan.'
        });
    }
});

// --- API Endpoint to Fetch ALL Workouts for Authenticated User (INCLUDING EXERCISES) ---
// Path: /workouts
// Method: GET
app.get('/workouts', checkHdrs, async function(req, res) {
     try {
         // Ensure DB connection is available
         if (!db) {
              console.error("Database connection not available.");
              return res.status(500).json({ success: false, error: 'Database not connected.' });
         }

         // --- 1. Get User ID from Authentication Middleware ---
         const userId = req.user ? (req.user._id || req.user.userId) : null;
         if (!userId) {
             console.error("Authenticated user ID is missing after checkHdrs for GET /api/workouts.");
             return res.status(401).json({ success: false, error: 'Authenticated user not identified.' });
         }

         // --- 2. Get the 'userworkouts' Collection and Query ---
         const collection = db.collection('user_workouts');

         // Find all workouts for the user
         const workouts = await collection.find(
                 { userId: userId } // Filter by authenticated user ID
                 // *** REMOVED projection: { exercises: 0, ... } ***
                 // This will now return the full documents including the exercises array
             )
             .sort({ timestamp: -1 }) // Sort by most recent first
             .toArray(); // Get all results as an array

         // Send the list of full workout documents
         res.status(200).json({
             success: true,
             message: 'User workouts fetched successfully.',
             data: workouts // This will be an array of FULL workout documents
         });

     } catch (err) {
          console.error('Server error fetching user workouts list:', err);
         res.status(500).json({
             success: false,
             error: 'Internal server error fetching workout list.'
         });
     }
});


// --- API Endpoint to Fetch a Specific Workout by ID for Authenticated User ---
// Path: /api/workouts/:workoutId
// Method: GET
// :workoutId is a URL parameter representing the MongoDB _id of the workout document
app.get('/workouts/:workoutId', checkHdrs, async function(req, res) {
     try {
         // Ensure DB connection is available
         if (!db) {
              console.error("Database connection not available.");
              return res.status(500).json({ success: false, error: 'Database not connected.' });
         }

         // --- 1. Get User ID from Authentication Middleware ---
         const userId = req.user ? (req.user._id || req.user.userId) : null;
         if (!userId) {
             console.error("Authenticated user ID is missing after checkHdrs for GET /api/workouts/:workoutId.");
             return res.status(401).json({ success: false, error: 'Authenticated user not identified.' });
         }

         // --- 2. Get the Workout ID from URL Parameters ---
         const workoutIdParam = req.params.workoutId;

         // --- 3. Validate and Convert workoutId to MongoDB ObjectId ---
         let objectId;
         try {
             objectId = new ObjectId(workoutIdParam);
         } catch (e) {
             console.warn(`Invalid workout ID format received: ${workoutIdParam}`, e);
             return res.status(400).json({ success: false, error: 'Invalid workout ID format.' });
         }

         // --- 4. Get the 'userworkouts' Collection and Query ---
         const collection = db.collection('user_workouts');

         // Fetch the specific workout by its _id AND ensure it belongs to the authenticated user
         // This already fetches the full document by default
         const workout = await collection.findOne({
             _id: objectId, // Match the workout document's MongoDB _id
             userId: userId // AND match the authenticated user ID (SECURITY CHECK!)
         });

         // --- 5. Handle Result ---
         if (!workout) {
             // Document not found with that _id OR found but doesn't belong to this user
             console.warn(`Workout with ID ${workoutIdParam} not found for user ${userId} or unauthorized access attempt.`);
              return res.status(404).json({ success: false, message: 'Workout not found or does not belong to this user.' });
         }

         // Send the full workout document (including exercises)
         res.status(200).json({
             success: true,
             message: 'Workout fetched successfully.',
             data: workout // This will be the full document, including the exercises array
         });

     } catch (err) {
          console.error('Server error fetching specific workout:', err);
         res.status(500).json({
             success: false,
             error: 'Internal server error fetching workout.'
         });
     }
});


// --- NEW API Endpoint to Update a Specific Workout by ID for Authenticated User ---
// Path: /workouts/:workoutId
// Method: PUT (Used for full replacement or significant update of a resource)
app.put('/workouts/:workoutId', checkHdrs, async function (req, res) {
    try {
        // Ensure DB connection is available
        if (!db) {
            console.error("Database connection not available.");
            return res.status(500).json({ success: false, error: 'Database not connected.' });
        }

        // --- 1. Get User ID from Authentication Middleware ---
        // Assuming checkHdrs successfully authenticated and set req.user
        const userId = req.user ? (req.user._id || req.user.userId) : null;
        if (!userId) {
            console.error("Authenticated user ID is missing after checkHdrs for PUT /workouts/:workoutId.");
            return res.status(401).json({ success: false, error: 'Authenticated user not identified.' });
        }

        // --- 2. Get the Workout ID from URL Parameters ---
        const workoutIdParam = req.params.workoutId;

        // --- 3. Validate and Convert workoutId to MongoDB ObjectId ---
        let objectId;
        try {
            objectId = new ObjectId(workoutIdParam);
        } catch (e) {
            console.warn(`Invalid workout ID format received for update: ${workoutIdParam}`, e);
            return res.status(400).json({ success: false, error: 'Invalid workout ID format.' });
        }

        // --- 4. Receive Updated Workout Data from Request Body ---
        // Expect workoutName, description, exercises, and optionally explanation
        const { workoutName, description, exercises, explanation } = req.body;

        // Basic validation for required update fields, ensuring consistency with saveworkout
        if (!workoutName || typeof workoutName !== 'string' || workoutName.trim().length === 0 ||
            !description || typeof description !== 'string' || description.trim().length === 0 ||
            !exercises || !Array.isArray(exercises) || exercises.length === 0) { // Ensure exercises is a non-empty array
            console.warn("Invalid request body format for update, missing or invalid required fields");
            return res.status(400).json({ success: false, error: 'Invalid request data. Missing workout name, description, or non-empty exercises array, or workout name/description is empty.' });
        }

        // --- 5. Prepare Document for Update ---
        const updatedFields = {
            workoutName: workoutName.trim(),
            description: description.trim(),
            exercises: exercises,
            lastModified: new Date(), // Add/update a last modified timestamp
        };

        // Conditionally add explanation if provided in the request body
        // This allows updating it, setting it if it wasn't there, or effectively removing it if sent as null/empty string.
        if (explanation !== undefined) {
            updatedFields.explanation = explanation;
        }

        // --- 6. Get the 'user_workouts' Collection and Update ---
        const collection = db.collection('user_workouts');

        // Update the specific workout by its _id AND ensure it belongs to the authenticated user (SECURITY CHECK!)
        const result = await collection.updateOne(
            {
                _id: objectId, // Match the workout document's MongoDB _id
                userId: userId // AND match the authenticated user ID
            },
            { $set: updatedFields } // Use $set to update specific fields
        );

        // --- 7. Handle Result ---
        if (result.matchedCount === 0) {
            // Document not found with that _id OR found but doesn't belong to this user
            console.warn(`Workout with ID ${workoutIdParam} not found for user ${userId} or unauthorized access attempt for update.`);
            return res.status(404).json({ success: false, message: 'Workout not found or does not belong to this user.' });
        }

        if (result.modifiedCount === 0) {
            // Document found, but no changes were applied (e.g., submitted data was identical to existing)
            return res.status(200).json({ success: true, message: 'Workout found, but no changes were applied (data might be identical).', workoutId: workoutIdParam });
        }

        // Successfully updated
        res.status(200).json({
            success: true,
            message: 'Workout updated successfully!',
            workoutId: workoutIdParam,
            modifiedCount: result.modifiedCount // Number of documents modified
        });

    } catch (err) {
        console.error('Server error updating workout:', err);
        res.status(500).json({
            success: false,
            error: 'Internal server error updating workout.'
        });
    }
});

// --- NEW API Endpoint to Delete a Specific Workout by ID for Authenticated User ---
// Path: /workouts/:workoutId
// Method: DELETE
app.delete('/workouts/:workoutId', checkHdrs, async function (req, res) {
    try {
        // Ensure DB connection is available
        if (!db) {
            console.error("Database connection not available.");
            return res.status(500).json({ success: false, error: 'Database not connected.' });
        }

        // --- 1. Get User ID from Authentication Middleware ---
        // Assuming checkHdrs successfully authenticated and set req.user
        const userId = req.user ? (req.user._id || req.user.userId) : null;
        if (!userId) {
            console.error("Authenticated user ID is missing after checkHdrs for DELETE /workouts/:workoutId.");
            return res.status(401).json({ success: false, error: 'Authenticated user not identified.' });
        }

        // --- 2. Get the Workout ID from URL Parameters ---
        const workoutIdParam = req.params.workoutId;

        // --- 3. Validate and Convert workoutId to MongoDB ObjectId ---
        let objectId;
        try {
            objectId = new ObjectId(workoutIdParam);
        } catch (e) {
            console.warn(`Invalid workout ID format received for delete: ${workoutIdParam}`, e);
            return res.status(400).json({ success: false, error: 'Invalid workout ID format.' });
        }

        // --- 4. Get the 'user_workouts' Collection and Delete ---
        const collection = db.collection('user_workouts');

        // Delete the specific workout by its _id AND ensure it belongs to the authenticated user (SECURITY CHECK!)
        const result = await collection.deleteOne({
            _id: objectId, // Match the workout document's MongoDB _id
            userId: userId // AND match the authenticated user ID
        });

        // --- 5. Handle Result ---
        if (result.deletedCount === 0) {
            // Document not found with that _id OR found but doesn't belong to this user
            console.warn(`Workout with ID ${workoutIdParam} not found for user ${userId} or unauthorized access attempt for delete.`);
            return res.status(404).json({ success: false, message: 'Workout not found or does not belong to this user.' });
        }

        // Successfully deleted
        res.status(200).json({
            success: true,
            message: 'Workout deleted successfully!',
            workoutId: workoutIdParam,
            deletedCount: result.deletedCount // Number of documents deleted (should be 1)
        });

    } catch (err) {
        console.error('Server error deleting workout:', err);
        res.status(500).json({
            success: false,
            error: 'Internal server error deleting workout.'
        });
    }
});

/***************** end of workouts API *****************/
/*******************************************************/


/*

sample query data
1|app  |       ad_network: 'xxxxxxxxxxxxxxxxxxx',
1|app  |       ad_unit: 'xxxxxxxxxx',
1|app  |       custom_data: 'tier-1',
1|app  |       reward_amount: '1',
1|app  |       reward_item: 'Reward',
1|app  |       timestamp: '1656954784154',
1|app  |       transaction_id: '123456789',
1|app  |       user_id: '123',
1|app  |       signature: 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
1|app  |       key_id: 'xxxxxxxxxx'

*/
//show transactions for gadgets bought using HIVE
app.get('/gadgetPurchaseTrx', async function (req, res){
	let startDate = moment(moment(new Date()).utc().toDate()).format('YYYY-MM-DD');//subtract(1, 'days').
	console.log('startDate:'+startDate);
	if (req.query.startDate){
		startDate = moment(moment(req.query.startDate).utc().startOf('date').add(1, 'days').toDate()).format('YYYY-MM-DD');
	}
	let query = {
					date: {
						$gte: new Date(startDate)
					},
					// refused orders (to be refunded) are not purchases
					status: { $ne: 'refused' }
				}
	let results = await db.collection('gadget_transactions_hive').find(query, { projection: hiveOrderDelivery.PUBLIC_PROJECTION }).sort({date: -1}).toArray();
	res.send(results);
})

// Challenge Engine (Arena) — public READ API (#180, §8). Thin wrappers over
// arena_api.js in arena_routes.js; getDb() resolves the live handle per-request.
// Rate-limited: these are public, unauthenticated reads.
const arenaReadRateLimit = rateLimit({ windowMs: 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false, keyGenerator: clientIpKey });
// Server-side arena tier derivation (#180, §7.4): official = the @actifit account;
// community = an active moderator (team collection); everyone else = friendly.
// Injected into BOTH the ingest indexer (authoritative — keyed on the op's real
// SIGNER) and the advisory validate endpoint, so a prediction can't drift from
// what actually indexes. `isModerator` is defined later in this module; the arrow
// only calls it at request/tailer time, well after that assignment.
// LIMITATION (tracked follow-up): community is moderator-only for now; the §7.4
// getRank-threshold branch (a rank-qualified non-moderator) is not yet wired —
// it drops straight into the isCommunity hook below when added. Under-permissive
// (fail-safe): it can only EXCLUDE a legit community leader, never upgrade anyone.
const arenaOfficialAccount = config.arena_official_account || config.account || 'actifit';
// Community-tier eligibility (§7.4): an active moderator, OR a holder of at least
// `arena_funded_min_afit` off-chain AFIT — the holdings gate for creating a
// FUNDED challenge (the creator must own real AFIT to fund a real prize). Reusing
// the community tier means the existing tier gate already lets these callers
// attach a pool (friendly challenges still can't).
const arenaFundedMinAfit = Number.isFinite(config.arena_funded_min_afit) ? config.arena_funded_min_afit : 20000;
const arenaAfit = require('./arena_afit');
const arenaFund = require('./arena_fund');
const resolveArenaTier = (username) => arenaTier.resolveTier(username, {
	officialAccount: arenaOfficialAccount,
	isCommunity: async (u) => (await isModerator(u)) || (await arenaAfit.balanceOf(db, u)) >= arenaFundedMinAfit,
});
// Injected into the tailer's ingest so a funded create locks the creator's AFIT.
// AFIT-funded challenges are paused: the create is rejected before any AFIT is debited.
const ARENA_FUNDING_PAUSED = true;
const arenaFundChallenge = (params) => ARENA_FUNDING_PAUSED
	? Promise.resolve({ ok: false, reason: 'AFIT-funded challenges are temporarily paused' })
	: arenaFund.fundChallenge(db, Object.assign({
	cutPct: config.arena_fund_cut_pct,
	minPool: config.arena_fund_min_pool,
}, params));
// The validate endpoint is unauthenticated (chain-first: the CLIENT signs + the
// tailer is the real gate), so the tier here is ADVISORY — derived from an
// optional `username` in the body. A spoofed username can only get a misleading
// "ok"; the signed broadcast still faces the authoritative signer-based gate at
// ingest. Absent username → the safe 'friendly' floor.
arenaRoutes.registerArenaRoutes(app, () => db, {
	log: utils.log,
	limiter: arenaReadRateLimit,
	resolveTier: (req) => resolveArenaTier(req && req.body ? req.body.username : null),
	// our own test accounts, left out of public participant lists and standings
	// (default ['vevita', 'mynewtestsample'] when unset; [] hides nobody)
	testAccounts: () => config.arena_test_accounts,
});

// Actifitter of the Month (Trello #110) — public read of the editorial spotlight
// (sanitized doc, or null when unset so the web section hides). Rate-limited.
featured.registerFeaturedRoute(app, () => db, { log: utils.log, limiter: arenaReadRateLimit });

// @hiveio's phishing blacklist (hacked / fake-airdrop accounts), cached 10 minutes: the one
// list the website and both apps use to hide those accounts' content behind a warning.
phishingAccounts.registerPhishingAccountsRoute(app, { limiter: arenaReadRateLimit });

// Spirit animal ("companion") the user picked in the apps, kept per account so every
// device shows it and other users can see it (user_prefs.js). The save takes the account
// from the session (checkHdrs), never from the body; the read is public and rate-limited.
const userPrefsWriteRateLimit = rateLimit({ windowMs: 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false, keyGenerator: clientIpKey });
userPrefs.registerUserPrefsRoutes(app, () => db, {
	auth: checkHdrs,
	log: utils.log,
	readLimiter: arenaReadRateLimit,
	writeLimiter: userPrefsWriteRateLimit,
});

app.get('/hivePrice', async function (req, res){
	let refetch = false;
	if (hivePriceLastUpdate == null || hivePrice == null){
		refetch = true;
	}else{
		try{
			let curTime = new Date();
			let lastFetch = new Date(hivePriceLastUpdate);
			let timesDiff = curTime.getTime() - lastFetch.getTime();
			let diffInMins = Math.ceil(timesDiff / 1000 / 60);
			console.log('last hive price fetched '+diffInMins+' mins ago');
			if (diffInMins > 5){
				refetch = true;
			}
		}catch(err){
			console.log(err);
		}
	}
	if (refetch){
		const fresh = await fetchHivePriceUsd();
		if (fresh != null){
			hivePrice = { hive: { usd: fresh } };
			hivePriceLastUpdate = new Date();
		}
	}
	// Always answer. The previous version awaited a bare fetch().json() with no
	// try/catch, so when CoinGecko started returning an HTML error page instead of
	// JSON the handler threw, NEVER sent a response, and the request hung until the
	// client timed out - leaking a socket each time. Clients read the missing price
	// as a default of 1, which silently turned HIVE amounts into "USD" figures
	// across the site (vote values were ~17x overstated).
	if (hivePrice == null){
		res.status(503).send({error: 'hive price unavailable'});
		return;
	}
	res.send({hive: hivePrice.hive});
})

/**
 * Resolve the HIVE price in USD, or null if every source fails.
 *
 * Primary source is the blockchain's own median price feed. It needs no API key,
 * cannot be rate-limited, and is the exact rate the chain uses to value rewards -
 * which makes it the right number for anything payout-shaped. It is quoted in HBD,
 * which is dollar-pegged, so base/quote is already a USD figure.
 *
 * Binance is the fallback for the case where the feed is unreadable. CoinGecko is
 * deliberately NOT used: its free endpoint now requires a key and answers with an
 * HTML error page, which is what broke this endpoint in the first place.
 */
async function fetchHivePriceUsd(){
	try{
		const feed = await axios.post(config.active_hive_node || 'https://api.hive.blog', {
			jsonrpc: '2.0', method: 'condenser_api.get_current_median_history_price', params: [], id: 1
		}, { timeout: 10000 });
		const r = feed && feed.data && feed.data.result;
		if (r && r.base && r.quote){
			const base = parseFloat(String(r.base).split(' ')[0]);   // HBD
			const quote = parseFloat(String(r.quote).split(' ')[0]); // HIVE
			if (base > 0 && quote > 0) return base / quote;
		}
	}catch(err){
		console.log('hivePrice: median feed failed - ' + (err && err.message));
	}
	try{
		const tick = await axios.get('https://api.binance.com/api/v3/ticker/price?symbol=HIVEUSDT', { timeout: 10000 });
		const px = tick && tick.data && parseFloat(tick.data.price);
		if (px > 0) return px;
	}catch(err){
		console.log('hivePrice: binance fallback failed - ' + (err && err.message));
	}
	return null;
}

app.get('/adjustBannedRewards/:user/?:date', async function(req, res){
	res.send({});
	return;
	let startDate = moment(moment(req.params.date).utc().startOf('date').add(1, 'days').toDate()).format('YYYY-MM-DD');
	console.log(startDate);
	//res.send(startDate);
	//return;
	let query = {
					user: req.params.user,
					reward_activity:'Ad Reward',
					date:{
						$gte: new Date(startDate)
					}
				}
	let results = await db.collection('token_transactions').find(query).toArray();

// Use a for...of loop or a standard for loop with 'await' inside
	for (let i = 0; i < results.length; i++) {
		if (parseFloat(results[i].token_count) > 0) {
			
			// 1. Prepare the modified object
			results[i].old_reward = results[i].token_count;
			results[i].token_count = 0;
			results[i].old_note = results[i].note;
			results[i].note = 'Cancelled reward due to system abuse.';
			results[i].old_date = results[i].date;
			results[i].date = new Date();

			// 2. Replace the old .save() with replaceOne and AWAIT it
			await db.collection('token_transactions').replaceOne(
				{ _id: results[i]._id }, 
				results[i], 
				{ upsert: true }
			);
		}
	}
	//console.log(results);
	res.send(results);
});


app.get('/adRewardsReview/', async function (req, res) {
	let queryType = {
		reward_activity: 'Ad Reward',
		token_count: {
			$gt: 0
		}
	}
	if (req.query && req.query.date){
		let startDate = moment(moment(req.query.date).utc().startOf('date').toDate()).format('YYYY-MM-DD');
		let endDate = moment(moment(startDate).utc().add(1, 'days').toDate()).format('YYYY-MM-DD');
		queryType['date'] =  {
			$gt: new Date(startDate),
			$lt: new Date(endDate)
		};
	}
	
	console.log(queryType);
	
	let results = await db.collection('token_transactions').aggregate([
		{
			$match: queryType
		},
		{
			$group:{
				   _id: '$user',
				   /*reward_entries: { $sum: "$count" },*/
				   reward_entries: { $sum: 1 }
				}
		},
		{
		  $sort: {
			"reward_entries": -1,
		  }
		}
	   ]).toArray();
	res.send(results);
	console.log(results);
})

/*http://localhost:3120/ssv-verify?ad_network=54...55&ad_unit=12345678&reward_amount=10&reward_item=coins&timestamp=150777823&custom_data=mcfarhat_1_1_free&transaction_id=12...DEF&user_id=1234567&signature=ME...Z1c&key_id=1234567
*/

// AdMob rewarded-ad server-side verification; see adReward.handleCallback
app.get('/ssv-verify', async (req, res) => {
	const q = req.originalUrl.indexOf('?');
	try {
		const out = await adReward.handleCallback(db, q >= 0 ? req.originalUrl.slice(q + 1) : '', {
			adUnits: config.admob_ad_units,
			legacyUntil: config.ad_legacy_until,
			// an unreadable ban list throws: the intent is put back and the callback retried
			banned: async (user) => {
				if (rewardBanList != null && rewardBanList.includes(user)) return true;
				const ban = await banCheck.status(user);
				if (ban === null) throw new Error('ban list unavailable');
				return ban.banned;
			},
			// age assurance (18+), after the ban check: for a flagged account the reward is
			// recorded as held (age_held_rewards) and it gets the banned answer; the legacy
			// format (no proof of the user) is refused for it, nothing held
			hold: ageGate.holdIfRestricted,
			restricted: (user) => ageGate.isFlagged(user, { fresh: true }),
			notify: (user, amount, tier) => utils.sendNotification(db, user, 'actifit', 'receive_afit', 'payment', 'You received "' + amount + ' AFIT" via actifit app gadget prize in tier '+tier, 'https://actifit.io/'+user+'/wallet'),
		});
		return typeof out.body === 'string' ? res.status(out.status).end(out.body) : res.status(out.status).send(out.body);
	} catch (err) {
		console.log('ssv-verify', err && err.message ? err.message : err);
		return res.status(500).end('Try again');
	}
});

// One-time id for a rewarded ad (see ad_reward.js). Follows /ssv-verify: paused while ad
// rewards are disabled, so the app can tell the user instead of showing an unpaid ad.
app.get('/adRewardIntent', checkHdrs, async function (req, res) {
	if (!req.query.user || req.query.user !== req.user._id) {
		return res.send({status: 'error'});
	}
	if (rewardBanList!=null && rewardBanList.includes(req.query.user)){
		return res.send({status: 'error', error: 'banned'});
	}
	try{
		const out = await adReward.createIntent(db, req.query.user, req.query.tier);
		if (out.error) return res.send({status: 'error', error: out.error});
		return res.send({status: 'success', id: out.id});
	}catch(err){
		console.log('adRewardIntent', err && err.message ? err.message : err);
		return res.send({status: 'error'});
	}
});

// Today's paid ad rewards per tier ({ "2": 3.141 }), so the app can show the amount: it is
// picked only when AdMob confirms the view, after the ad has closed.
app.get('/adRewardsToday', checkHdrs, async function (req, res) {
	if (!req.query.user || req.query.user !== req.user._id) {
		return res.send({status: 'error'});
	}
	try{
		return res.send({status: 'success', rewards: await adReward.rewardsToday(db, req.query.user)});
	}catch(err){
		console.log('adRewardsToday', err && err.message ? err.message : err);
		return res.send({status: 'error'});
	}
});

app.get('/getDailyDelegationPool/', async function(req, res){
	
//app.get('/afitDailyDelegatorRewards', async function (req, res){
	
	let hive_pool = await utils.rewardCap('HIVE'); 
	let steem_pool = await utils.rewardCap('STEEM'); 
	
	//res.send({'hive': weekly_rewd_cap, 'steem': weekly_rewd_cap});
	res.send({'hive_pool': hive_pool, 'steem_pool': steem_pool});
})

app.get('/dailyTip', async function (req, res){
	let tipEntry = await db.collection('daily_tip').find().toArray();
	res.send(tipEntry);
})

app.get('/proposalNotified', async function (req, res){
	let propNotif = await db.collection('proposal_notified').find().toArray();
	res.send(propNotif);
})

app.get('/loginImg', async function (req, res){
	res.send({'imgUrl':'https://raw.githubusercontent.com/actifit/actifit-landingpage/master/static/img/insta_achive_earn.png'});
})

app.get('/tutorialVidUrl', async function (req, res){
	//res.send({'vidUrl':'https://www.youtube.com/watch?v=oWbpau6H5Qs'});
	//res.send({'vidUrl':'https://www.youtube.com/watch?v=BU2sueXr3gY'});
	res.send({'vidUrl':'https://www.youtube.com/watch?v=kUBZJ3EpoKY'});
})

app.get('/queryPost', async function (req, res){
	if (!req.query || !req.query.permlink){
		res.send({error:''});
		return;
	}
	let outc = await db.collection('posts').find({permlink: req.query.permlink}).toArray();
	res.send(outc);
})

app.get('/news', async function (req, res){
	let outc = await db.collection('news').find({enabled: true}).sort({date: -1}).toArray();
	res.send(outc);
})

app.get('/surveys', async function (req, res){
	let outc = await db.collection('surveys').find({enabled: true}).sort({date: -1}).toArray();
	res.send(outc);
})


//schedule restart intervals due to memory drain down
async function restartApiNode() {
	try {
		const response = await axios.post(
			'https://api.heroku.com/apps/' + config.heroku_app_id + '/dynos/' + config.heroku_app_dyno + '/actions/stop',
			{},
			{
				headers: {
					'Content-Type': 'application/json',
					'Accept': 'application/vnd.heroku+json; version=3',
					'Authorization': 'Bearer ' + config.heroku_app_token
				}
			}
		);
		console.log(response.status);
		console.log(response.data);
	} catch (error) {
		console.error('Error restarting dyno:', error.message);
	}
}

if (process.env.BOT_THREAD == 'SECOND_API'){
	// Challenge Engine (Arena) — periodic aggregation sweep (F2 verify + F3
	// standings). SECOND_API-only (single-instance, like the tailer) and config-gated
	// (arena_jobs_enabled, off by default). Reads verified_posts and materializes
	// challenge_participants.score + the per-challenge standings board. It emits no
	// Merits and broadcasts nothing — settlement/payout is a separate job (F5).
	if (config.arena_jobs_enabled) {
		// Arena notifications (results + closing-soon reminders): an inbox entry plus a
		// phone push through the existing sendNotification, under the 'arena' settings
		// category so users can switch them off. ON by default; set
		// arena_notify_enabled: false in config.json to stop them.
		const arenaNotifyUser = (config.arena_notify_enabled === false || config.arena_notify_enabled === 'false') ? null
			: (n) => utils.sendNotification(db, n.user, 'actifit', n.type, n.category, n.details, n.url);
		const aggCron = config.arena_aggregate_cron || '*/15 * * * *';
		// In-flight guard: node-schedule fires on the clock regardless of whether the
		// previous async invocation finished. A sweep that outruns its own interval
		// would otherwise overlap itself INSIDE this one process — the single-instance
		// BOT_THREAD guard does not help, because both runs are the same process.
		let aggRunning = false;
		schedule.scheduleJob(aggCron, async function(){
			if (aggRunning) { utils.log('arena aggregation: previous sweep still running, skipping this tick', 'arena'); return; }
			aggRunning = true;
			try {
				await arenaJobs.aggregateActiveChallenges(db, { log: (m) => utils.log(m, 'arena') });
				// Remind participants whose multi-day challenge closes soon and who haven't
				// posted today. Once per (user, challenge); never fails the sweep.
				if (arenaNotifyUser) {
					try {
						const closing = await require('./arena_notify').notifyClosingSoon(db, {
							notify: arenaNotifyUser, log: (m) => utils.log(m, 'arena'),
						});
						if (closing.notified) utils.log('arena notify: ' + closing.notified + ' closing-soon reminder(s) sent', 'arena');
					} catch (e) {
						utils.log('arena notify: closing-soon sweep failed: ' + (e && e.message), 'arena');
					}
					// Routine (check-in) challenges: tell a carried-over player once that they
					// are in, and remind who has not checked in today from
					// arena_checkin_reminder_hour UTC (default 18). Deduped in arena_notify_marks.
					try {
						const hourCfg = config.arena_checkin_reminder_hour;
						const routine = await require('./arena_notify').notifyRoutineChallenges(db, {
							notify: arenaNotifyUser, log: (m) => utils.log(m, 'arena'),
							reminderHour: (hourCfg === undefined || hourCfg === null || hourCfg === '') ? undefined : Number(hourCfg),
						});
						if (routine.enrolled || routine.reminded) utils.log('arena notify: ' + routine.enrolled + ' enrolment notice(s), ' + routine.reminded + ' check-in reminder(s) sent', 'arena');
					} catch (e) {
						utils.log('arena notify: routine sweep failed: ' + (e && e.message), 'arena');
					}
				}
				// Heartbeat check for the RESOLVE sweep, from here because this job ticks
				// 4x more often and keeps running when resolve does not. recordResolveHealth
				// can only report on sweeps that happen - it says nothing when the cron
				// stops firing or a hung read wedges the in-flight guard, and nothing else
				// polls the record.
				try {
					const hb = await arenaJobs.checkResolveHeartbeat(db);
					if (hb.alert) {
						utils.log('arena aggregate: ALERT (' + hb.alert.kind + ') ' + hb.alert.subject, 'arena');
						const to = config.report_emails;
						if (to && to.length) {
							await require('./mail').sendPlainMail(hb.alert.subject, hb.alert.body, to)
								.catch((e) => utils.log('arena aggregate: alert mail failed: ' + (e && e.message), 'arena'));
						}
					}
				} catch (e) {
					utils.log('arena aggregate: heartbeat check failed: ' + (e && e.message), 'arena');
				}
			} catch (e) {
				utils.log(e, 'arena');
			} finally {
				aggRunning = false;
			}
		});
		console.log('Arena aggregation job scheduled ('+aggCron+')');

		// Resolution / settlement sweep (F5): resolves DUE challenges (window
		// closed) → emits Merits + records results → broadcasts the on-chain settle
		// op as @actifit → rolls recurring defaults into their next window. Requires
		// the tailer enabled to complete the chain-first loop (state→settled, next
		// occurrence indexed). Merit emission + the resolution record are idempotent.
		const resolveCron = config.arena_resolve_cron || '35 * * * *'; // hourly at :35 (offset from the :00/:15/:30/:45 aggregation ticks)
		// Build the @actifit settle/recurrence broadcaster once (POSTING authority
		// only — never active). Absent posting_key → Merits/results/events still
		// write, but settle/recurrence broadcasts are skipped.
		let arenaBroadcastOp = null;
		if (config.posting_key) {
			// Guard the key parse: a malformed posting_key must NOT crash the whole
			// api2 boot — just disable settle/recurrence broadcasts (Merits/results/
			// events still write). Use the whole node list for failover.
			try {
				const dhive = require('@hiveio/dhive');
				const arenaNodes = [config.active_hive_node, ...(config.alt_hive_nodes || [])]
					.filter(Boolean);
				const arenaBcClient = new dhive.Client(arenaNodes.length ? arenaNodes : ['https://api.hive.blog']);
				const arenaBcKey = dhive.PrivateKey.fromString(config.posting_key);
				arenaBroadcastOp = (body) => arenaBcClient.broadcast.json({
					required_auths: [],
					required_posting_auths: [arenaOfficialAccount],
					id: arena.ARENA_JSON_ID,
					json: JSON.stringify(body),
				}, arenaBcKey);
			} catch (e) {
				utils.log('arena resolve: could not init broadcaster (' + (e && e.message) + ') — settle/recurrence disabled', 'arena');
				arenaBroadcastOp = null;
			}
		} else {
			utils.log('arena resolve: no posting_key — settle/recurrence broadcasts disabled', 'arena');
		}
		// Arena Spotlight chain adapter (votes + Wave/Thread from the official account,
		// POSTING authority only). Built only when arena_spotlight_enabled is on.
		let arenaSpotlightChain = null;
		if (config.arena_spotlight_enabled === true || config.arena_spotlight_enabled === 'true') {
			if (!config.posting_key) {
				utils.log('arena spotlight: enabled but no posting_key - spotlight disabled', 'arena');
			} else {
				try {
					const dhive = require('@hiveio/dhive');
					const spotNodes = [config.active_hive_node, ...(config.alt_hive_nodes || [])].filter(Boolean);
					const spotClient = new dhive.Client(spotNodes.length ? spotNodes : ['https://api.hive.blog']);
					arenaSpotlightChain = arenaSpotlight.createHiveAdapter({
						client: spotClient,
						key: dhive.PrivateKey.fromString(config.posting_key),
						account: arenaOfficialAccount,
						// The bot's existing manabar math (utils.getVotingPower). A failed
						// read throws, and the vote is tried again on a later sweep.
						votingPowerPct: async (who) => utils.getVotingPower(accountRow(await spotClient.database.getAccounts([who]), who)),
					});
					console.log('Arena spotlight enabled (runs after each resolve sweep)');
				} catch (e) {
					utils.log('arena spotlight: could not init (' + (e && e.message) + ') - spotlight disabled', 'arena');
				}
			}
		}
		// Same in-flight guard as the aggregation sweep, and it matters more here:
		// resolveDueChallenges credits AFIT, so two overlapping runs in this one
		// process are exactly the double-credit the single-instance guard exists to
		// prevent. resolveDueChallenges handles up to 200 challenges per sweep, so it
		// can outrun an hourly cron on a busy week.
		let resolveRunning = false;
		// Resolve arena_afit_daily_cap tolerantly but NEVER silently. A bare
		// Number.isFinite() test sent a string "500" - a perfectly ordinary config typo -
		// straight to the 0 fallback, i.e. a mistyped cap silently DISABLED the cap. Coerce
		// numerically so "500" means 500, and shout if it is genuinely unparseable rather
		// than quietly picking a number the operator did not choose.
		const arenaDailyCap = () => {
			const raw = config.arena_afit_daily_cap;
			if (raw === undefined || raw === null || raw === '') return 0; // documented default: off for prizes
			const n = Number(raw);
			if (!Number.isFinite(n) || n < 0) {
				utils.log('arena resolve: arena_afit_daily_cap is not a valid number ('
					+ JSON.stringify(raw) + ') - falling back to 0 (no per-user daily cap). Fix config.json.', 'arena');
				return 0;
			}
			return n;
		};

		schedule.scheduleJob(resolveCron, async function(){
			if (resolveRunning) { utils.log('arena resolve: previous sweep still running, skipping this tick', 'arena'); return; }
			resolveRunning = true;
			try {
				const resolveSummary = await arenaJobs.resolveDueChallenges(db, {
					officialAccount: arenaOfficialAccount,
					broadcastOp: arenaBroadcastOp,
					notify: arenaNotifyUser,
					// The GLOBAL weekly budget is the treasury guard and stays defaulted ON:
					// it is correct-by-default and cannot silently ship off. An explicit 0 in
					// config disables it (Number.isFinite(0) === true); only an ABSENT key
					// takes the default.
					//
					// The PER-USER DAILY cap now defaults OFF for contest prizes (product
					// decision, 2026-09-27). It was built as anti-farming for ACTIVITY
					// rewards, where someone could otherwise mint unbounded AFIT by posting.
					// A contest prize cannot be farmed - you have to out-rank everyone - and
					// each contest's own schedule already bounds what one person can take.
					//
					// The numbers, since the first version of this comment got them wrong by
					// comparing a WEEKLY average against a PER-DAY cap: rank 1 in all six on
					// a day they coincide is 5+100+80+50+250+400 = 885 AFIT, i.e. 1.77x OVER
					// the 500 cap - so the cap really did clip a legitimate multi-contest
					// winner, and that clipped figure went on-chain as the prize, forever.
					// The peak WEEK for one person is 915 AFIT, 1.8% of the weekly budget.
					// The cadences are 1/7/7/7/14/30 days from a common anchor so all six
					// rarely coincide - but they can, and re-phasing after a stall makes it
					// likelier.
					//
					// What this does NOT bound: with the cap off, the only per-user limit is
					// the global weekly budget, so a large backlog replay could in principle
					// pay one account far more than 915 in a week. The weekly budget (50,000,
					// still ON) is the backstop. Set arena_afit_daily_cap to re-enable.
					afitDailyCap: arenaDailyCap(), // 0 = no per-user daily cap on contest prizes
					afitWeeklyBudget: Number.isFinite(config.arena_afit_weekly_budget) ? config.arena_afit_weekly_budget : 50000, // global weekly emission budget (explicit 0 = off)
					// our own test accounts never take a place, prize or podium badge (default
					// ['vevita', 'mynewtestsample'] when unset; [] = nobody)
					testAccounts: config.arena_test_accounts,
					// age assurance (18+): flagged accounts take no place, prize or badge
					restrictedAmong: (users) => ageGate.flaggedAmong(users),
					log: (m) => utils.log(m, 'arena'),
				});
				// The summary used to be DISCARDED here, which is why a fully stalled
				// Arena was indistinguishable from a healthy idle one: the only trace was
				// a line in arena.log on one box, while every documented health check (the
				// tailer cursor advancing, /arena/challenges returning rows) kept passing.
				// Record it, and mail on a state CHANGE so a week of exhaustion is one
				// page and one all-clear rather than 168 identical messages.
				try {
					// `settled` only counts successful BROADCASTS, so with no posting key the
					// sweep reports failed:0 settled:0 and the record reads healthy while
					// nothing reaches the chain. Tell it, so that has its own alarm.
					const h = await arenaJobs.recordResolveHealth(db, resolveSummary, {
						canBroadcast: !!arenaBroadcastOp,
					});
					if (h.alert) {
						utils.log('arena resolve: ALERT (' + h.alert.kind + ') ' + h.alert.subject, 'arena');
						const to = config.report_emails;
						if (to && to.length) {
							// Never let a mail failure take down the sweep - it runs inside the
							// in-flight guard, so an escaping throw would leave it wedged.
							// local require: app.js does not import mail at the top, and this
							// path runs at most twice per incident, so there is nothing to gain
							// from loading the SMTP transport at boot.
							await require('./mail').sendPlainMail(h.alert.subject, h.alert.body, to)
								.catch((e) => utils.log('arena resolve: alert mail failed: ' + (e && e.message), 'arena'));
						} else {
							utils.log('arena resolve: no report_emails configured - alert not delivered', 'arena');
						}
					}
				} catch (e) {
					utils.log('arena resolve: health recording failed: ' + (e && e.message), 'arena');
				}
				// Carry a recurring default's roster into the occurrence it rolled into
				// (a join is scoped to ONE challenge id, so every new occurrence used to
				// start empty). DEFERRED by design: it enrols only into a target the tailer
				// has already indexed, so it runs a tick BEHIND the roll it follows, and its
				// own failures never abort settlement above.
				//
				// DEFAULT OFF, and deliberately its OWN flag rather than riding on
				// arena_jobs_enabled. The official reward schedules pay per-FINISHER
				// (def_daily_focus is `flat: 5`, four others carry `participation`), so
				// emission scales with roster size and a carried roster spends real treasury
				// AFIT on people who never asked to play. Enabling this is an economic
				// decision that wants the schedules re-costed against the expected roster
				// first - and it must be switchable OFF without also stopping settlement,
				// payouts and recurrence.
				if (config.arena_autoenroll_enabled) {
					try {
						await arenaJobs.autoEnrollRecurrences(db, {
							officialAccount: arenaOfficialAccount,
							broadcastOp: arenaBroadcastOp,
							lookbackDays: Number.isFinite(config.arena_autoenroll_lookback_days)
								? config.arena_autoenroll_lookback_days
								: undefined,
							maxRoster: Number.isInteger(config.arena_autoenroll_max_roster)
								? config.arena_autoenroll_max_roster
								: undefined,
							log: (m) => utils.log(m, 'arena'),
						});
					} catch (e) {
						utils.log(e, 'arena');
					}
				}
				// Arena Spotlight (arena_spotlight.js): after rounds settle, a verifiable
				// random draw among each qualifying round's finishers, an @actifit vote
				// (arena_spotlight_vote_weight, default 30%) on each winner's Actifit thread
				// reply and one Wave + one Thread naming them. OFF by default
				// (arena_spotlight_enabled). Idempotent per round and resumable, so it simply
				// continues on the next tick (it also waits up to 48h for a winner's reply).
				if (arenaSpotlightChain) {
					try {
						const spot = await arenaSpotlight.runSpotlight(db, Object.assign(
							arenaSpotlight.optionsFromConfig(config),
							{
								chain: arenaSpotlightChain,
								// Same blacklist the site and apps use to flag hacked/phishing accounts.
								// and age-restricted (18+) accounts, treated like banned ones
								isBlocked: ageGate.orRestricted((u) => phishingAccounts.isPhishingAccount(u)),
								// "You've been drawn" notices (inbox + push, 'arena' category).
								notify: arenaNotifyUser,
								log: (m) => utils.log(m, 'arena'),
							}));
						if (spot.rounds) utils.log('arena spotlight: ' + JSON.stringify(spot), 'arena');
					} catch (e) {
						utils.log('arena spotlight: sweep failed: ' + (e && e.message), 'arena');
					}
				}
				// Sleigh Bell (invite_rewards.js): an invited account's first official Arena finish
				// gives it and its inviter a free reward-only gadget (inviter max 3 a month). OFF by
				// default (sleigh_bell_enabled + sleigh_bell_product_id). Idempotent, so a failed
				// sweep simply continues on the next tick.
				if (config.sleigh_bell_enabled === true || config.sleigh_bell_enabled === 'true') {
					try {
						const bell = await inviteRewards.runInviteRewards(db, Object.assign(
							inviteRewards.optionsFromConfig(config),
							{
								isBlocked: (u) => phishingAccounts.isPhishingAccount(u),
								// age-restricted (18+) accounts, after the checks above: the copy is
								// recorded as held for them (age_held_rewards), as for a refused side
								holdIfRestricted: ageGate.holdIfRestricted,
								blockListReady: () => phishingAccounts.isLoaded(),
								lock: (u) => acquireUserLock('gadget-activate', u, 0),
								notify: (u, text, url) => utils.sendNotification(db, u, 'actifit', 'gadget_reward', 'market', text, url),
								log: (m) => utils.log(m, 'arena'),
							}));
						if (!bell.ok || bell.rounds) utils.log('sleigh bell: ' + JSON.stringify(bell), 'arena');
					} catch (e) {
						utils.log('sleigh bell: sweep failed: ' + (e && e.message), 'arena');
					}
				}
				// Spotlight Star (spotlight_star.js): every Arena Spotlight winner gets a free
				// reward-only gadget, one per round won. OFF by default (spotlight_star_enabled +
				// spotlight_star_product_id). Idempotent, so a failed sweep continues next tick.
				if (config.spotlight_star_enabled === true || config.spotlight_star_enabled === 'true') {
					try {
						const star = await spotlightStar.runSpotlightStar(db, Object.assign(
							spotlightStar.optionsFromConfig(config),
							{
								isBlocked: (u) => phishingAccounts.isPhishingAccount(u),
								// age-restricted (18+) accounts, after the checks above: the copy is
								// recorded as held for them (age_held_rewards)
								holdIfRestricted: ageGate.holdIfRestricted,
								blockListReady: () => phishingAccounts.isLoaded(),
								lock: (u) => acquireUserLock('gadget-activate', u, 0),
								notify: (u, text, url) => utils.sendNotification(db, u, 'actifit', 'gadget_reward', 'market', text, url),
								log: (m) => utils.log(m, 'arena'),
							}));
						if (!star.ok || star.granted || star.failed) utils.log('spotlight star: ' + JSON.stringify(star), 'arena');
					} catch (e) {
						utils.log('spotlight star: sweep failed: ' + (e && e.message), 'arena');
					}
				}
			} catch (e) {
				utils.log(e, 'arena');
			} finally {
				resolveRunning = false;
			}
		});
		console.log('Arena resolution job scheduled ('+resolveCron+')'+(config.arena_autoenroll_enabled ? ' with recurrence auto-enrolment' : '; recurrence auto-enrolment DISABLED (arena_autoenroll_enabled)'));
	}
}

// Badge claim reminders (badge_claims.js): once a day, users who posted in the last week
// hear once per badge that they have badges to claim (inbox + push, category 'badges', so
// they can switch it off). SECOND_API only, so one server sends them. ON by default; set
// badge_reminders_enabled: false in api2's config.json and pm2 restart app to stop it.
if (process.env.BOT_THREAD == 'SECOND_API' && !(config.badge_reminders_enabled === false || config.badge_reminders_enabled === 'false')){
	const reminderCron = config.badge_reminders_cron || '10 15 * * *';
	let reminderRunning = false;
	schedule.scheduleJob(reminderCron, async function(){
		if (reminderRunning) return;
		reminderRunning = true;
		try{
			const summary = await badgeClaims.runReminders(db,
				(user, details, url) => utils.sendNotification(db, user, 'actifit', 'badge_claim', 'badges', details, url),
				{ max: Number.isInteger(config.badge_reminders_max) && config.badge_reminders_max >= 0 ? config.badge_reminders_max : 300 });
			console.log('badge reminders: ' + JSON.stringify(summary));
		}catch(err){
			console.log('badge reminders failed: ' + (err && err.message ? err.message : err));
		}finally{
			reminderRunning = false;
		}
	});
	console.log('Badge claim reminders scheduled (' + reminderCron + ')');
}

// Legacy MAIN-gated dyno restarts. BOT_THREAD is not set to 'MAIN' on any
// app.js process any more (api is unset, api2 is SECOND_API, Heroku is unset),
// so these do not currently run. Kept as-is and deliberately NOT moved onto
// SECOND_API: reviving four daily Heroku dyno stops is a separate decision
// from running the Arena, and the heroku_app_* credentials are live.
if (process.env.BOT_THREAD == 'MAIN'){
	let j = schedule.scheduleJob({hour: 0, minute: 20}, function(){
		restartApiNode();
	});
	let k = schedule.scheduleJob({hour: 6, minute: 20}, function(){
		restartApiNode();
	});
	let l = schedule.scheduleJob({hour: 12, minute: 20}, function(){
		restartApiNode();
	});
	let m = schedule.scheduleJob({hour: 18, minute: 20}, function(){
		restartApiNode();
	});
}

//initial load
let account = null;
let accountRefresh = false;
let accountQueries = 0;
loadAccountData();

async function disableUserLogin(){
	console.log('check outdated logins');
	const removed = await sessionToken.cleanOldSessions(db);
	console.log(removed ? 'moved ' + removed + ' old logins' : 'noting to clean');
}

let exchangeAfitPrice = {};
let priorExchangeAfitHivePrice = {};

if (process.env.NODE_ENV !== 'test') {
  loadExchAfitPrice();

  //reload every 5 mins
  setInterval(loadExchAfitPrice, 5*60000);
}


function switchHENode(){
	try{
		console.log('switching hive engine node');
		//pick a random node that is not the current one
		let heNodeOptions = config.hive_engine_rpc_options.filter(item => item !== hsc.axios.defaults.baseURL);
		const randomIndex = Math.floor(Math.random() * heNodeOptions.length);
		const heNodeSelection = heNodeOptions[randomIndex];
		hsc.axios.defaults.baseURL = heNodeSelection;
		console.log('new node')
		console.log(hsc.axios.defaults.baseURL);
	}catch(err){
		console.log(err);
	}
}

async function loadExchAfitPrice(){
	try{
		console.log('loading AFIT exchange prices');
		let afitSEPrice;
		try{
			afitSEPrice	= await ssc.find('market', 'metrics', {symbol : 'AFIT' }, 1000, 0, '', false);
		}catch(innErr){
			//fall back to AFIT price on HE
			afitSEPrice = await hsc.find('market', 'metrics', {symbol : 'AFIT' }, 1000, 0, '', false);/*.catch((err)=>{
				console.log(err)
				if (err.message.includes('timeout')){
					switchHENode();
				}
			});*/
		}
		//let afitSEPrice = await hsc.find('market', 'metrics', {symbol : 'AFIT' }, 1000, 0, '', false);
		//await switchHENode();
		let afitHEPrice = await hsc.find('market', 'metrics', {symbol : 'AFIT' }, 1000, 0, '', false);/*.catch((err)=>{
				console.log(err)
				if (err.message.includes('timeout')){
					switchHENode();
				}
			});*/
		console.log('AFIT HE PRICE');
		console.log(afitHEPrice);
		
		//grab STEEM price
		let steemPriceQuery = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=steem&vs_currencies=usd');
		let steemPrice = await steemPriceQuery.json();
		console.log('steemPrice');
		console.log(steemPrice);
	  
	  //grab HIVE price
		let hivePriceQuery = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=hive&vs_currencies=usd');
		hivePrice = await hivePriceQuery.json();
		hivePriceLastUpdate = new Date();
		console.log('hivePrice');
		console.log(hivePrice);
		//json.hive.usd
		
		//AFIT/HIVE price used for pricing (gadgets, signup cap, the site): the highest of the floor,
		//the market last price and the cheapest sell offer, so one dust sale cannot make HIVE
		//gadget buys cheaper than buying the AFIT on the market
		const afitHiveMarketPrice = parseFloat(afitHEPrice[0].lastPrice);
		const afitHivePrice = pricingAfitHivePrice(afitHEPrice[0]);

		//set prior hive value for reference and reuse if needed
		if (exchangeAfitPrice.afitHiveLastPrice){
			priorExchangeAfitHivePrice = exchangeAfitPrice.afitHiveLastPrice;
		}else{
			exchangeAfitPrice.afitHiveLastPrice = afitHivePrice;
		}



		exchangeAfitPrice.afitSEPrice = afitSEPrice;
		exchangeAfitPrice.afitHEPrice = afitHEPrice;

		exchangeAfitPrice.afitSteemLastUsdPrice = parseFloat(afitSEPrice[0].lastPrice) * steemPrice.steem.usd;
		exchangeAfitPrice.afitHiveLastUsdPrice = afitHivePrice * hivePrice.hive.usd;

		exchangeAfitPrice.afitSteemLastPrice = parseFloat(afitSEPrice[0].lastPrice);
		exchangeAfitPrice.afitHiveLastPrice = afitHivePrice;
		exchangeAfitPrice.afitHiveMarketPrice = afitHiveMarketPrice;
		exchangeAfitPrice.afitHiveMarketUsdPrice = afitHiveMarketPrice * hivePrice.hive.usd;
		
		exchangeAfitPrice.lastMedianPrice = (exchangeAfitPrice.afitSteemLastUsdPrice + exchangeAfitPrice.afitHiveLastUsdPrice)/2;
		exchangeAfitPrice.lastUpdated = new Date();
		
		console.log(exchangeAfitPrice);
	}catch(exc){
		console.log('problem fetching AFIT price');
		console.log(exc);
	}
}


async function loadAccountData(bchain){
	//load main account data
	
	account = await utils.getAccountData(config.account, bchain);
}

async function fetchAFITXBal(offset){
  try{
  console.log('--- Fetch new AFITX token balance ---');
  console.log(offset);
  let tempArr = await ssc.find('tokens', 'balances', { symbol : 'AFITX' }, 1000, offset, '', false) //max amount, offset,
  if (offset == 0 && tempArr.length > 0){
	  console.log('>>Found new results, reset older ones');
	  //reset existing data if we have fresh new data
	  usersAFITXBalSE = [];
  }
  usersAFITXBalSE = usersAFITXBalSE.concat(tempArr);

  if (tempArr.length > 999){
	//we possibly have more entries, let's call again
	setTimeout(function(){
		fetchAFITXBal(usersAFITXBalSE.length);
	}, 1000);
  }else{
	//if we were not able to fetch entries, we need to try API again
	if (offset == 0 && tempArr.length < 1){
		console.log('no AFITX data, fetch again in 30 secs');
		setTimeout(function(){
			fetchAFITXBal(0);
		}, 30000);
	}/*else{
		//done with AFITX SE, proceed with AFITX HE
		fetchAFITXBalHE(0);
	}*/
  }
  }catch(err){
	  console.log(err);
	  if (offset == 0){
		console.log('no AFITX data, fetch again in 30 secs');
		setTimeout(function(){
			fetchAFITXBal(0);
		}, 30000);
	  }
	  //either way, call HE version
	  //fetchAFITXBalHE(0);
  }
  //console.log(usersAFITXBal);
}

function heSleep(ms){ return new Promise(resolve => setTimeout(resolve, ms)); }

/* Fetch a single page of token balances from Hive-Engine, retrying transient
   failures (timeouts / node errors / non-array responses) on the SAME offset.
   Throws if every retry fails, so the caller can abort the run rather than
   silently building an incomplete list. */
async function heFindBalancesPage(symbol, offset, limit, maxRetries){
	for (let attempt = 1; attempt <= maxRetries; attempt++){
		try{
			let page = await hsc.find('tokens', 'balances', { symbol : symbol }, limit, offset, '', false);
			if (!Array.isArray(page)){
				throw new Error('non-array response from HE node');
			}
			return page;
		}catch(err){
			console.log('HE balance fetch error ['+symbol+'] offset '+offset+' attempt '+attempt+': '+err);
			if (err && typeof err.message === 'string' && err.message.includes('timeout')){
				switchHENode();
			}
			if (attempt === maxRetries){
				throw err;
			}
			await heSleep(2000);
		}
	}
}

/* Fetch the COMPLETE set of balances for a token symbol from Hive-Engine by
   paging until the final (short) page. Guards against the historical bug where
   a flaky empty/short response mid-pagination was misread as "end of list",
   silently dropping the highest-_id (newest) holders. Returns the full array,
   or throws if a complete run can't be achieved. */
async function fetchAllHEBalances(symbol){
	const LIMIT = 1000;
	const MAX_RETRIES = 4;
	const MAX_PAGES = 1000; // safety cap (1M holders) against a runaway loop
	let rows = [];
	let offset = 0;
	for (let pageNum = 0; pageNum < MAX_PAGES; pageNum++){
		let page = await heFindBalancesPage(symbol, offset, LIMIT, MAX_RETRIES);
		// An empty page partway through is far more likely a node hiccup than a
		// real end-of-list; retry the same offset before trusting it.
		if (page.length === 0 && offset > 0){
			let recovered = false;
			for (let attempt = 1; attempt <= MAX_RETRIES; attempt++){
				await heSleep(2000);
				page = await heFindBalancesPage(symbol, offset, LIMIT, MAX_RETRIES);
				if (page.length > 0){ recovered = true; break; }
			}
			if (!recovered){ break; } // genuinely the end of the list
		}
		rows = rows.concat(page);
		if (page.length < LIMIT){
			break; // reached the final (partial) page
		}
		offset = rows.length;
		await heSleep(1000);
	}
	return rows;
}

/* Merge a Steem-Engine base list with a Hive-Engine list into a single
   per-account balance list (SE+HE combined). Reproduces the original merge
   semantics without mutating the SE source array. */
function mergeSEandHE(seList, heList){
	let merged = seList.map(e => Object.assign({}, e));
	for (let i = 0; i < merged.length; i++){
		merged[i].seholder = true;
		let match = heList.find(entry => entry.account === merged[i].account);
		if (match){
			merged[i].sebalance = merged[i].balance;
			merged[i].hebalance = match.balance;
			merged[i].balance = parseFloat(merged[i].balance) + parseFloat(match.balance);
			merged[i].heholder = true;
		}
	}
	//append HE-only holders
	for (let i = 0; i < heList.length; i++){
		heList[i].heholder = true;
		if (!merged.find(entry => entry.account === heList[i].account)){
			merged.push(heList[i]);
		}
	}
	return merged;
}

async function fetchAFITXBalHE(){
	console.log('--- Fetch new AFITX token balance (HE) ---');
	try{
		let newHE = await fetchAllHEBalances('AFITX');
		if (newHE.length < 1){
			//a fully-empty result is treated as a failed refresh, not a real wipe
			throw new Error('empty AFITX HE balance list');
		}
		//commit atomically only once we have a complete, non-empty list
		usersAFITXBalHE = newHE;
		usersAFITXBal = mergeSEandHE(usersAFITXBalSE, usersAFITXBalHE);
		console.log('AFITX HE balances refreshed: '+usersAFITXBalHE.length+' HE holders, '+usersAFITXBal.length+' merged total');
	}catch(err){
		console.log('AFITX HE refresh failed, keeping previous list of '+usersAFITXBal.length+' holders: '+err);
		//retry soon; the last known-good list stays live in the meantime
		setTimeout(fetchAFITXBalHE, 30000);
	}
}

async function getAFITXUserData(user){
	
	//using usersAFITXBal instead of fullSortedAFITXList
	let ind = usersAFITXBal.findIndex(v => v.account == user)
	let entry = usersAFITXBal.find(v => v.account == user)
	return {ind: ind, entry: entry}
}


async function fetchAFITBal(offset){
  try{
  console.log('--- Fetch new AFIT token balance ---');
  console.log(offset);
  let tempArr = await ssc.find('tokens', 'balances', { symbol : 'AFIT' }, 1000, offset, '', false) //max amount, offset,
  if (offset == 0 && tempArr.length > 0){
	  console.log('>>Found new results, reset older ones');
	  //reset existing data if we have fresh new data
	  usersAFITBalSE = [];
  }
  usersAFITBalSE = usersAFITBalSE.concat(tempArr);

  if (tempArr.length > 999){
	//we possibly have more entries, let's call again
	setTimeout(function(){
		fetchAFITBal(usersAFITBalSE.length);
	}, 1000);
  }else{
	//if we were not able to fetch entries, we need to try API again
	if (offset == 0 && tempArr.length < 1){
		console.log('no AFIT data, fetch again in 30 secs');
		setTimeout(function(){
			fetchAFITBal(0);
		}, 30000);
	}else{
		//done with AFIT SE, proceed with AFIT HE
		//fetchAFITBalHE(0);
	}
  }
  }catch(err){
	  console.log(err);
	  if (offset == 0){
		console.log('no AFIT data, fetch again in 30 secs');
		setTimeout(function(){
			fetchAFITBal(0);
		}, 30000);
	  }
	   //either way, call HE version
	  //fetchAFITBalHE(0);
  }
  //console.log(usersAFITBal);
}

async function fetchAFITBalHE(){
	console.log('--- Fetch new AFIT token balance (HE) ---');
	try{
		let newHE = await fetchAllHEBalances('AFIT');
		if (newHE.length < 1){
			//a fully-empty result is treated as a failed refresh, not a real wipe
			throw new Error('empty AFIT HE balance list');
		}
		//commit atomically only once we have a complete, non-empty list
		usersAFITBalHE = newHE;
		usersAFITBal = mergeSEandHE(usersAFITBalSE, usersAFITBalHE);
		console.log('AFIT HE balances refreshed: '+usersAFITBalHE.length+' HE holders, '+usersAFITBal.length+' merged total');
	}catch(err){
		console.log('AFIT HE refresh failed, keeping previous list of '+usersAFITBal.length+' holders: '+err);
		//retry soon; the last known-good list stays live in the meantime
		setTimeout(fetchAFITBalHE, 30000);
	}
}




/* function handles calculating and returning user token count */
const grabUserTokensFunc = async function (username, fullBal){
	let user = await db.collection('user_tokens').findOne({_id: username});
	console.log(user);
	//fixing token amount display for 3 digits
	if (typeof user!= "undefined" && user!=null){
		if (typeof user.tokens!= "undefined"){
			// A balance that is not a real number (NaN, a string) reads as 0. Every "enough
			// AFIT" check compares parseFloat(this) < x, which a NaN balance PASSES - so this
			// one place makes all of them fail closed. (A string also crashed .toFixed.)
			const tokens = utils.finiteAmount(user.tokens);
			user.tokens = (tokens === null ? 0 : tokens).toFixed(3)
		}
	}else{
		user = new Object();
		user._id=username;
		user.name=username;
		// same "x.xxx" string as an existing user's balance: the iOS app decodes `tokens`
		// as a String, so a bare number here failed to decode for brand-new accounts
		user.tokens=(0).toFixed(3);
	}
	
	if (fullBal){
		//also append tokens on hive-engine & steem-engine
		let heEntry = usersAFITBal.find(entry => entry.account === username);
		//let heEntry = fullSortedAFITList.find(entry => entry.account === username);
		console.log('AFIT entry list');
		console.log(fullSortedAFITList.length);
		if (heEntry && !isNaN(heEntry.balance) && heEntry.balance>0){
			user.tokens = parseFloat(user.tokens) + parseFloat(heEntry.balance);
			console.log('HE');
			console.log(user.tokens);
		}
		
		//also append tokens on BSC
			//check if user has a BSC wallet
		const bscWallet = await bscWalletOf(username);
		try{
			if (bscWallet){
				//fetch wallet balance		
				let result = await afitContract.methods.balanceOf(bscWallet).call();
				
				let format = web3.utils.fromWei(result.toString(), 'ether'); // Web3 v4: unit is required, BigInt needs toString()
				const afitBSC = parseFloat(format);
				//console.log(format);
				user.tokens = parseFloat(user.tokens) + afitBSC;
			}
		}catch(exc){
			console.log(exc);
			console.log('error fetching wallet balance / BSC')
		}
		console.log(user.tokens);
		
		
	}
	return user;
}

/* function handles returning product specific data */
const grabProductInfo = async function(product_id){
	let o_id;
	try {
		o_id = new ObjectId(product_id);
	} catch (e) {
		console.log('Invalid product ID format: ' + product_id);
		return null;
	}
	let product = await db.collection('products').findOne({_id: o_id});
	return product;
}

/* function handles generating a random password/access_token */
const generatePassword = function (multip) {
	const crypto = require('crypto');
	const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
	let passString = '';
	const needed = multip * 13;
	const bytes = crypto.randomBytes(needed);
	for (let i = 0; i < needed; i++) {
		passString += chars[bytes[i] % chars.length];
	}
	return passString;
  };
  




//const key = crypto.randomBytes(32);
//const iv = crypto.randomBytes(16);

// Redacts secrets before a request object is logged.
//
// WHY THIS EXISTS: handleConfirmPayment does `req.query = { ...req.body }` and the body
// carries `new_pass` - the MASTER PASSWORD of the account about to be created. It is fed
// to utils.createAccount(), which derives owner/active/posting/memo keys from it via
// PrivateKey.fromLogin(). Logging that object wrote an owner-key-equivalent secret to
// stdout for every account created through paid signup, readable by anyone with pm2 /
// Heroku log access.
//
// Returns a shallow copy; never mutates the request. Unknown-but-suspicious keys are
// caught by the substring pass so a newly added field does not silently start leaking.
const SENSITIVE_LOG_KEYS = ['new_pass', 'pass', 'ppkey', 'password', 'active_key', 'posting_key',
	'userKey', 'wif', 'token', 'confirm_payment_token', 'secret', 'memo_key'];
function redactForLog(obj){
	if (!obj || typeof obj !== 'object'){ return obj; }
	const out = {};
	for (const k of Object.keys(obj)){
		const lower = k.toLowerCase();
		const sensitive = SENSITIVE_LOG_KEYS.indexOf(k) !== -1 ||
			lower.indexOf('pass') !== -1 || lower.indexOf('key') !== -1 ||
			lower.indexOf('secret') !== -1 || lower.indexOf('token') !== -1;
		out[k] = sensitive ? '[REDACTED]' : obj[k];
	}
	return out;
}

function decrypt(text) {
 // Returns null rather than throwing. Every call site is
 // `const receivedPlaintext = decrypt(req.ppkey);` inside an ASYNC route handler with
 // no try/catch, and there is no Express error handler, so a throw here is
 // an unhandled rejection - which used to end the API process (the process-level logger
 // at the top of this file now catches it, but the request still gets no answer).
 //
 // It is reachable without anything being wrong: checkHdrs assigns
 // `req.ppkey = user_tkn[0].ppkey` with no existence check, and the Keychain login path
 // only PRESERVES a previously stored ppkey - a Keychain-only user has none. So
 // `Buffer.from(undefined, 'hex')` threw for any such user on a route that calls
 // this. decipher.final() throws 'bad decrypt' the same
 // way if user_ppkey_db/_iv ever differ between hosts sharing one Mongo.
 if (typeof text !== 'string' || text === '') {
  return null;
 }
 try {
  let encryptedText = Buffer.from(text, 'hex');
  let decipher = crypto.createDecipheriv(config.ppkey_enc_mode, config.user_ppkey_db, config.user_ppkey_iv);
  let decrypted = decipher.update(encryptedText);
  decrypted = Buffer.concat([decrypted, decipher.final()]);
  return decrypted.toString();
 } catch (err) {
  console.log('decrypt failed - ' + (err && err.message ? err.message : err));
  return null;
 }
}

const getTotalSupplyAFIT = async function (){
	let url = new URL('https://api.bscscan.com/api?module=stats&action=tokensupply&contractaddress=0x4516bb582f59befcbc945d8c2dac63ef21fba9f6&apikey='+config.bscscan_api);
	
	try{
		let connector = await fetch(url);
		let data = await connector.json();
		//return back the count as a number
		//structure: {"status":"1","message":"OK","result":"51000000000000000000000000"}
		let count= parseFloat(data.result)/Math.pow(10,18);///10**18;
		return ''+count;
	}catch(exc){
		return 'error';
	}
}


let pancakeSwapAbi =  [
{"inputs":[{"internalType":"uint256","name":"amountIn","type":"uint256"},{"internalType":"address[]","name":"path","type":"address[]"}],"name":"getAmountsOut","outputs":[{"internalType":"uint256[]","name":"amounts","type":"uint256[]"}],"stateMutability":"view","type":"function"},
];
let tokenAbi = [
{"inputs":[],"name":"decimals","outputs":[{"internalType":"uint256","name":"","type":"uint256"}],"stateMutability":"view","type":"function"},
];
//const Web3 = require('web3');


let pancakeSwapContract = "0x10ED43C718714eb63d5aA57B78B54704E256024E".toLowerCase();
//const web3 = new Web3("https://bsc-dataseed1.binance.org");
async function calcSell( tokensToSell, tokenAddres){
    const web3 = new Web3("https://bsc-dataseed1.binance.org");
    const BNBTokenAddress = "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c" //BNB

    let tokenRouter = await new web3.eth.Contract( tokenAbi, tokenAddres );
    let tokenDecimals = Number(await tokenRouter.methods.decimals().call()); // Web3 v4 returns BigInt

    tokensToSell = setDecimals(tokensToSell, tokenDecimals);
    let amountOut;
    try {
        let router = await new web3.eth.Contract( pancakeSwapAbi, pancakeSwapContract );
        amountOut = await router.methods.getAmountsOut(tokensToSell, [tokenAddres ,BNBTokenAddress]).call();
        amountOut = web3.utils.fromWei(amountOut[1].toString(), 'ether'); // Web3 v4: unit is required, BigInt needs toString()
    } catch (error) { console.error('calcSell error:', error); }

    if(!amountOut) return 0;
    return amountOut;
}
async function calcBNBPrice(){
    const web3 = new Web3("https://bsc-dataseed1.binance.org");
    const BNBTokenAddress = "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c" //BNB
    const USDTokenAddress  = "0x55d398326f99059fF775485246999027B3197955" //USDT
    let bnbToSell = web3.utils.toWei("1", "ether").toString(); // Web3 v4 returns BigInt; toString() for compat
    let amountOut;
    try {
        let router = await new web3.eth.Contract( pancakeSwapAbi, pancakeSwapContract );
        amountOut = await router.methods.getAmountsOut(bnbToSell, [BNBTokenAddress ,USDTokenAddress]).call();
        amountOut = web3.utils.fromWei(amountOut[1].toString(), 'ether'); // Web3 v4: unit is required, BigInt needs toString()
    } catch (error) { console.error('calcBNBPrice error:', error); }
    if(!amountOut) return 0;
    return amountOut;
}
function setDecimals( number, decimals ){
    number = number.toString();
    let numberAbs = number.split('.')[0]
    let numberDecimals = number.split('.')[1] ? number.split('.')[1] : '';
    while( numberDecimals.length < decimals ){
        numberDecimals += "0";
    }
    return numberAbs + numberDecimals;
}



const getAFITPCSPrice = async function (token, api){
	let tokenAddress = '0x4516bb582f59befcbc945d8c2dac63ef21fba9f6';//AFIT default
	if (token == 'AFITX'){
		tokenAddress = '0x246d22ff6e0b90f80f2278613e8db93ff7a09b95';
	}
	
    let bnbPrice = await calcBNBPrice() // query pancakeswap to get the price of BNB in USDT
    console.log(`CURRENT BNB PRICE: ${bnbPrice}`);
    // Them amount of tokens to sell. adjust this value based on you need, you can encounter errors with high supply tokens when this value is 1.
    let tokens_to_sell = 1; 
    let priceInBnb = await calcSell(tokens_to_sell, tokenAddress)/tokens_to_sell; // calculate TOKEN price in BNB
    console.log( 'TOKEN VALUE IN BNB : ' + priceInBnb + ' | Just convert it to USD ' );
    let afitPrice = priceInBnb*bnbPrice;
	
	console.log(`TOKEN VALUE IN USD: ${priceInBnb*bnbPrice}`); // convert the token price from BNB to USD based on the retrived BNB value
	return afitPrice;
	
}

// reCAPTCHA siteverify with the configured secret (recaptcha.js): /verifyLoginCaptcha and
// the promo signup path. Returns what Google said; each caller judges it.
function verifyCaptchaToken(token) {
	return recaptcha.verifyRecaptcha({ token, url: config.captchaVerifyUrl, secret: config.captchaVerifySecret,
		post: (u, body, opts) => axios.post(u, body, opts) });
}

app.get('/verifyLoginCaptcha', async function (req, res){
	// NOTE the missing `return` below used to be a bug in waiting: without a token
	// this responded AND then carried on to call Google with response:undefined.
	if (!req.query.token){
		return res.send({error:'error', reason:'missing-token'})
	}
	const verdict = await verifyCaptchaToken(req.query.token);
	const data = verdict.data;
	if (verdict.unreachable) {
		// A failed call to Google is NOT the same as a rejected token, and the old
		// code could not tell them apart: the throw escaped the handler, so the
		// client saw a 500 with no explanation and the server logged nothing.
		utils.log('verifyLoginCaptcha: siteverify call failed - ' + (verdict.error || verdict.codes.join(',')), 'api');
		return res.status(502).send({error:'error', reason:'verify-unreachable'});
	}

	if (verdict.ok) {
		return res.send({success: true});
	}

	// Google says exactly WHY it refused, in error-codes. The previous version
	// discarded it and answered a bare {error:'error'} for every cause, which made
	// a login outage undiagnosable from outside: a wrong secret, an expired or
	// reused token and a hostname mismatch all looked identical. The codes are not
	// sensitive - they describe the request, never the secret - so they are logged
	// AND returned.
	//
	// The ones worth recognising:
	//   invalid-input-secret    - the configured secret is wrong/revoked
	//   invalid-input-response  - the token is malformed or not ours
	//   timeout-or-duplicate    - token already used, or older than ~2 minutes
	//   hostname-mismatch       - token minted on a domain not registered to this key
	//   bad-request             - malformed call
	const codes = (data && data['error-codes']) || [];
	utils.log('verifyLoginCaptcha: rejected - ' + JSON.stringify(codes)
		+ ' hostname=' + ((data && data.hostname) || 'n/a')
		+ ' score=' + ((data && data.score) !== undefined ? data.score : 'n/a'), 'api');

	// 'browser-error' means reCAPTCHA could not COMPLETE its checks in the browser,
	// not that the visitor failed them. reCAPTCHA v3 scores by fingerprinting
	// (canvas, WebGL, audio context); a browser that randomises those - Brave with
	// Shields up and "Block fingerprinting" on, Firefox strict mode, several privacy
	// extensions - makes that impossible, and the token comes back encoding this.
	//
	// Treat it as CAPTCHA UNAVAILABLE and let the login proceed. This does not weaken
	// anything: the captcha is bot-deterrence in FRONT of the real check, and
	// loginAuth still verifies the posting key against the chain. An attacker who
	// suppresses the captcha this way still has to present a valid key.
	//
	// Found 2026-10-06, after posting-key login started failing for every Brave user
	// with no code change on either side - Brave and reCAPTCHA each update
	// independently, so a working combination can break silently. Worse than the
	// outage was the message: the client reported "your account and/or private
	// posting key is incorrect", sending people to hunt a key problem that did not
	// exist. Nobody reports that as a captcha bug.
	//
	// Deliberately narrow. Only this one code falls through. invalid-input-secret
	// (our config is broken), invalid-input-response (token not ours),
	// timeout-or-duplicate (expired or replayed) and hostname-mismatch all still
	// fail CLOSED - none of them indicates a visitor who simply cannot be scored.
	if (codes.length === 1 && codes[0] === 'browser-error') {
		utils.log('verifyLoginCaptcha: allowing browser-error through - captcha could not run '
			+ 'in this browser; posting key is still verified by loginAuth', 'api');
		return res.send({success: true, degraded: 'browser-error'});
	}

	return res.send({error:'error', reason: codes.join(',') || 'unknown'});
})

//for the purposes of this document
app.get('/totalSupplyAFIT', async function (req,res){
	let outcome = await getTotalSupplyAFIT();
	res.send(outcome);
	
})
//for the purposes of real circulating supply
app.get('/circulatingSupplyAFIT', async function (req,res){
	let totSupply = await getTotalSupplyAFIT();
	let cirSupply = 0;
	if (!isNaN(totSupply)){
		totSupply = parseFloat(totSupply);
		cirSupply = totSupply;
		//grab balances of well-known actifit wallets, and deduct balance from total supply
		for (let i=0;i<config.actifitSpWallets.length;i++){
			let result = await afitContract.methods.balanceOf(config.actifitSpWallets[i]).call(); // 29803630997051883414242659
			let format = web3.utils.fromWei(result.toString(), 'ether'); // Web3 v4: unit is required, BigInt needs toString()
			const afitBSC = parseFloat(format);
			cirSupply -= afitBSC;
		}
		res.send(''+Math.round(cirSupply))
	}else{
		res.send('1036231');
	}	
})

app.get('/BNBPrice', async function (req, res){
	let price = await calcBNBPrice()
	res.send({token: 'BNB', price: parseFloat(price).toFixed(6)});
})

app.get('/AFITBSCPrice', async function (req, res){
	let price = await getAFITPCSPrice();
	let jsonData = {token: 'AFIT', price: parseFloat(price.toFixed(6))};
	res.send(jsonData);
})

app.get('/AFITXBSCPrice', async function (req, res){
	let price = await getAFITPCSPrice('AFITX');
	let jsonData = {token: 'AFITX', price: parseFloat(price.toFixed(6))};
	res.send(jsonData);
})

//for dex-trade price action
app.get('/dex-trade/afit-usdt', async function (req,res){
	//grab price from PCS
	//https://api.pancakeswap.info/api/v2/tokens/0x4516bb582f59befcbc945d8c2dac63ef21fba9f6
	let price = await getAFITPCSPrice();
	let jsonData = {
	  "AFIT/USDT": {  // pair name
		"price": parseFloat(price.toFixed(6)),//0.122, // central price
		"up": 0.1, // percent deviation top line 15% = 0.15
		"down": 0.05  // percent deviation bottom line 10% = 0.1
	  }
	}
	res.send(jsonData);
	
})

app.get('/getChainInfo', async function (req, res){
	let outc = await utils.getChainInfo(req.query.bchain);
	res.send(outc);
});

app.get('/getAccountData', async function (req, res){
	if (!req.query || !req.query.user){
		res.send({})
		return;
	}
	let outc = await utils.getAccountData(req.query.user, req.query.bchain, { markErrors: req.query.markErrors == '1' });
	res.send(outc);
})

app.get('/pendingRewards', async function (req, res){
	let bchain = (req.query&&req.query.bchain?req.query.bchain:'');
	if (!req.query || !req.query.user){
		res.send({})
		return;
	}
	let outc = await utils.fetchPendingRewards(req.query.user, req.query.bchain);
	res.send({pendingRewards: outc});
})
  
  
app.get('/votingStatus', async function (req, res) {
	let votingStatus = await db.collection('voting_status').findOne({});
	accountQueries += 1;
	if (accountQueries > 10){
		accountQueries = 0;
		accountRefresh = true;
	}
	let bchain = (req.query&&req.query.bchain?req.query.bchain:'HIVE');
	//fetch anew account data if account is empty or we need to refresh account data
	if (!account || accountRefresh){
		console.log('refreshing account data');
		account = await utils.getAccountData(config.account, bchain);
		accountRefresh = false;
	}
	//console.log(account);
	let vp_res = await utils.getVotingPower(account[bchain]);
	
	let reward_start = utils.toHrMn(utils.timeTilKickOffVoting(vp_res * 100));

	res.send({'status': votingStatus, 'vp': vp_res, 'reward_start': reward_start});
});



app.get('/userVotedSurvey', async function (req, res){
	if (!req.query || !req.query.user || !req.query.id){
		res.send({'error':''})
		return
	}
	let existing_vote = await db.collection('user_survey_votes').findOne({user: req.query.user, survey_id: req.query.id});
	if (existing_vote == null){
		res.send ({voted: false});
	}else{
		res.send ({voted: true});
	}
});

app.get('/voteSurvey', checkHdrs, keyRotationGate, async function (req, res){
	return securityDisabled(res, '/voteSurvey');
	if (!req.query || !req.query.user || !req.query.id || !req.query.option){
		res.send({'error':''})
		return
	}
	
	//find matching survey
	let matching_survey;
	try {
		matching_survey = await db.collection('surveys').findOne({_id: new ObjectId(req.query.id)});
	} catch (e) {
		res.send({'error': 'Invalid survey ID format'});
		return;
	}
	console.log(matching_survey);
	if (matching_survey){
			
		const receivedPlaintext = decrypt(req.ppkey);
		
		let userKey = receivedPlaintext;
		
		let voteSurveyTrans = {
			user: req.query.user,
			survey_id: req.query.id,
			option: req.query.option,
			reward: matching_survey.survey_reward,
			date: new Date(),
		}
		
		//store vote
		try{
			console.log(voteSurveyTrans);
			let transaction = await db.collection('user_survey_votes').insertOne(voteSurveyTrans);
			console.log('success inserting post data');
		}catch(err){
			console.log(err);
			res.send({'error': 'Error performing vote action. DB storing issue'});
			return;
		}
		
		
		//check if user voted already
		let existing_vote = await db.collection('surveys').findOne({user: req.query.user, survey_id: req.query.id});
		let rewarded = 0;
		if (existing_vote == null){
			
			//store reward
			let recordTrans = {
				user: req.query.user,
				reward_activity: 'Poll_vote',
				vote_option: req.query.option,
				token_count: matching_survey.survey_reward,
				note: 'Reward for voting on actifit poll "'+matching_survey.title+'"',
				date: new Date(),
			}
			try{
				console.log(recordTrans);
				let transaction = await db.collection('token_transactions').insertOne(recordTrans);
				rewarded = matching_survey.survey_reward;
				
				//also notify user of AFIT payment
				utils.sendNotification(db, req.query.user, 'actifit', 'receive_afit', 'payment', 'You received "' + rewarded + ' AFIT" for participating in actifit app Poll ', 'https://actifit.io/'+req.query.user+'/wallet');
				
				console.log('success inserting post data');
			}catch(err){
				console.log(err);
				res.send({'error': 'Error storing action. DB storing issue'});
				return;
			}
		}
		
		
		res.send({status: 'success', rewarded: rewarded});
	}else{
		res.send({error:'no matching survey'})
	}
});



// Temporarily disabled pending security review; each route stays off until it is
// reworked and re-reviewed.
function securityDisabled(res, route) {
	console.log('blocked disabled route: ' + route);
	return res.status(503).send({ error: 'This feature is temporarily disabled for security maintenance.' });
}

// Admin / cron shared secrets. Fails CLOSED: when the configured secret is missing or not
// a non-empty string, nothing matches - `req.query.token !== config.admin_ops_token` let
// every request through whenever the key was absent from config (undefined === undefined).
// Constant-time comparison, so the secret cannot be guessed byte by byte from timings.
function adminSecretOk(provided, expected) {
	if (typeof expected !== 'string' || expected.length === 0) return false;
	if (typeof provided !== 'string' || provided.length === 0) return false;
	const a = Buffer.from(provided, 'utf8');
	const b = Buffer.from(expected, 'utf8');
	return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// config.admin_ops_token, from the `x-admin-token` header or (for the existing cron
// callers) the `token` query parameter.
function adminOpsTokenProvided(req) {
	const header = req.headers && req.headers['x-admin-token'];
	return (typeof header === 'string' && header) ? header : (req.query && req.query.token);
}
function adminOpsTokenOk(req) {
	return adminSecretOk(adminOpsTokenProvided(req), config.admin_ops_token);
}

// Funds passwords are retired: account actions are authorised by the login session
// (checkHdrs) only. The old funds-password routes stay registered so older clients get a
// clear JSON answer instead of a 404 page.
const FUNDS_PASS_RETIRED = { error: 'Funds passwords have been retired. Your login session is used instead.', code: 'FUNDS_PASS_RETIRED' };
function fundsPassRetired(req, res) {
	return res.status(410).send(FUNDS_PASS_RETIRED);
}

app.get('/availableHiveNodes', async function(req, res){
	
	res.send({'hiveNodes':config.alt_hive_nodes})
});

app.get('/afitMarkets', async function (req, res){
	let markets = [
		{
				'chain': 'BSC',
				'exchange': 'Digifinex',
				'link': 'https://links.actifit.io/digi',
				'icon': '',
				'pairs': [
						{
							'name': 'AFIT/USDT',
							'link': 'https://www.digifinex.com/en-ww/trade/USDT/AFIT'
						}
					]
			},
		{
				'chain': 'BSC',
				'exchange': 'Dex-trade',
				'link': 'https://dex-trade.com/spot/trading/AFITUSDT',
				'icon': '',
				'pairs': [
						{
							'name': 'AFIT/USDT',
							'link': 'https://dex-trade.com/spot/trading/AFITUSDT'
						},
						{
							'name': 'AFIT/BTC',
							'link': 'https://dex-trade.com/spot/trading/AFITBTC'
						}
					],
					
		},
		{
				'chain': 'BSC',
				'exchange': 'PCS',
				'link': 'https://pancakeswap.finance/swap?inputCurrency=0x4516bb582f59befcbc945d8c2dac63ef21fba9f6&outputCurrency=BNB',
				'icon': '',
				'pairs': [
						{
							'name': 'AFIT/USDT',
							'link': 'https://pancakeswap.finance/swap?inputCurrency=0x4516bb582f59befcbc945d8c2dac63ef21fba9f6&outputCurrency=BNB'
						}
					]
			},
		{
				'chain': 'Hive',
				'exchange': 'Hive-Engine',
				'link': 'https://hive-engine.com',
				'icon': '',
				'pairs': [
						{
							'name': 'AFIT/HIVE',
							'link': 'https://tribaldex.com/trade/AFIT'
						}
					]
		},
	];
	res.send(markets);
});


app.get('/recalculateUserTokens', checkHdrs, async function (req, res){
	if (req.query && req.query.user){
		let user = req.query.user;
		// only the session's own balance (checkHdrs already refuses a different ?user=; this
		// keeps it true if the middleware ever changes)
		if (user !== req.user._id){
			res.send({error: 'User mismatch'});
			return;
		}
		try {
			// Rebuild this user's cached balance from the ledger - under the shared per-user
			// AFIT lock. Spends take the AFIT from the cache first and write the ledger row
			// right after, and credits do the reverse; a rebuild in between those two writes
			// would count the operation once too few (a spend) or once too many (a credit)
			// and hand the user AFIT they do not have. Every balance writer in this file
			// holds the same lock, so the rebuild waits for them.
			const outcome = await withAfitLock(user, async () => {
				let results = await db.collection('token_transactions').aggregate([
					// only real numbers: one NaN row would make the whole sum NaN
					{ $match: {user: user, token_count: utils.FINITE_AMOUNT} },
					{ $group: { _id: null, token_balance: { $sum: "$token_count" } } }
				]).toArray();
				// no numeric rows -> 0. NOT clamped at 0: the balance is exactly the ledger sum,
				// the same value the daily rebuild (delegations.updateUserTokens) writes. Clamping
				// a negative sum to 0 forgave an overspend until the next daily rebuild.
				const tokens = results.length > 0 ? Number(results[0].token_balance) : 0;
				// $set only the balance, so no other field of the document is overwritten
				await db.collection('user_tokens').updateOne({ _id: user }, { $set: { tokens: tokens, user: user } }, { upsert: true });
				return tokens;
			});
			if (outcome.busy) {
				res.send({error: AFIT_BUSY_ERROR});
				return;
			}
			res.send('success recalculating & updating user token count: ' + outcome.value);
		} catch (err) {
			console.error('Database Error:', err);
			res.status(500).send('Error updating tokens');
		}
	}else{
		res.send({error: 'error'});
	}
});

// Session restore on page load. checkHdrs authenticates the session; the handler returns
// the account from the chain. It no longer decrypts a stored posting key: none is stored
// since the signed-challenge login, so that check logged every typed-key user out.
app.get('/fetchUserData', checkHdrs, createFetchUserDataHandler({ getAccountData: (user, bchain) => utils.getAccountData(user, bchain) }));

app.get('/resetFundsPass', fundsPassRetired);

app.get('/resetLogin', checkHdrs, async function (req, res) {
	let db_col = db.collection('user_login_token');
	let result = await db_col.deleteMany(sessionToken.sessionFilter(req.query.user, req.query.token));
	res.send({success: true});
});



app.get('/updateSettingsKeychain/:trxID', holdGateByQuery, async function (req, res){
	// these accept a Hive transaction only
	if (req.query && req.query.bchain !== undefined && req.query.bchain !== 'HIVE') return res.send({status: 'error'});
	if (!req.query || !req.query.operation || !req.query.user){
		res.send({status:'error'})
	}else{
		try{
			//third param to find verify is to avoid storing transaction as its not needed
			let conf_trx = await utils.findVerifyTrx(req, db, true);
			/*console.log('settings trx found:')
			console.log(conf_trx.operations[0][1].required_posting_auths[0]);
			console.log(req.query.user);*/
			// only the user's own settings operation counts, not any custom_json they signed
			if (!conf_trx || conf_trx.error || req.query.user != conf_trx.operations[0][1].required_posting_auths[0]
				|| conf_trx.operations[0][0] !== 'custom_json' || conf_trx.operations[0][1].id !== 'actifit-settings'){
				res.send({status: 'error'});
				return;
			}
			//cleanup json
			let json;
			try {
				json = JSON.parse(conf_trx.operations[0][1].json);
			} catch (e) {
				res.send({status: 'error'});
				return;
			}
			const clean = userSettings.sanitizeSettings(json, settingsRuleOpts()).settings;
			if (!clean){
				res.send({status: 'error'});
				return;
			}
			let setgs = await db.collection('user_settings').replaceOne({user: req.query.user}, {user: req.query.user, settings: clean}, {upsert : true });
			//console.log(setgs);
			res.send({success: true});
		}catch(err){
			res.send({error: 'error'});
		}
	}
})

app.get('/deleteAccountKeychain/:trxID', holdGateByQuery, keyRotationGateByQuery, async function (req, res){
	// these accept a Hive transaction only
	if (req.query && req.query.bchain !== undefined && req.query.bchain !== 'HIVE') return res.send({status: 'error'});
	if (!req.query || !req.query.user){
		res.send({status:'error'})
	}else{
		try{
			//third param to find verify is to avoid storing transaction as its not needed
			let conf_trx = await utils.findVerifyTrx(req, db, true);
			/*console.log('settings trx found:')
			console.log(conf_trx.operations[0][1].required_posting_auths[0]);
			console.log(req.query.user);*/
			// only the user's own account-deletion operation counts, not any custom_json they signed
			if (!conf_trx || conf_trx.error || req.query.user != conf_trx.operations[0][1].required_posting_auths[0]
				|| conf_trx.operations[0][0] !== 'custom_json' || conf_trx.operations[0][1].id !== 'actifit-delete-acct'){
				res.send({status: 'error'});
				return;
			}
			let result = await db.collection('deleted_accounts').insertOne({   
				"user": req.query.user,
				"date": new Date(),
				"approach": req.query.approach,
				"platform": req.query.platform
			});
			res.send({success: true});
		}catch(err){
			res.send({error: 'error'});
		}
	}
})



app.get('/deleteAccount/', checkHdrs, keyRotationGate, async function (req, res) {
	if (!req.query || !req.query.user){
		res.send({error:'invalid request'})
		return;
	}
	//var dt = new Date().toJSON()
	//dt.substring(0,dt.indexOf("."));
	console.log('deleteAccount');

	let result = await db.collection('deleted_accounts').insertOne({   
		"user": req.query.user,
		"date": new Date(),
		"approach": req.query.approach,
		"platform": req.query.platform
	});
	res.send({success: true});
});

app.get('/updateSettings/', checkHdrs, async function (req, res) {
	let newSettings;
	if (req.query && req.query.user && req.query.settings){
		try {
			newSettings = JSON.parse(req.query.settings);
		} catch (e) {
			res.send({error:'Invalid settings format'});
			return;
		}
	}else{
		res.send({error:'invalid request'})
		return;
	}
	// known keys with valid values only (user_settings.js); anything else is dropped
	newSettings = userSettings.sanitizeSettings(newSettings, settingsRuleOpts()).settings;
	if (!newSettings){
		res.send({error:'Invalid settings format'});
		return;
	}
	try{
		let setgs = await db.collection('user_settings').replaceOne({user: req.query.user}, {user: req.query.user, settings: newSettings}, {upsert : true });
		//console.log(setgs);
		res.send({success: true});
	}catch(err){
		res.send({error: true});
	}
});


function settingsRuleOpts() {
	return { notificationTypes: config.notificationTypes, mainNotificationsControl: config.mainNotificationsControl };
}

app.get('/userSettings/:user', async function (req, res) {
	let setgs = await db.collection('user_settings').findOne({user: req.params.user}, {projection : { _id:0} });
	if (!setgs){
		res.send({});
	}else{
		res.send(userSettings.publicRow(setgs, settingsRuleOpts()));
	}
});

// Every user's settings: only for Actifit's own services (the voter's notifier reads it), with
// the x-admin-token header. Anyone else gets an empty list (an array, as before, so an older
// caller does not break).
app.get('/userSettings/', adminOpsLimit, async function (req, res) {
	if (!adminSecretOk(req.headers['x-admin-token'], config.admin_ops_token)) return res.send([]);
	let setgs = await db.collection('user_settings').find({}, {projection : { _id:0, user: 1, settings: 1} }).toArray();
	res.send(setgs.map((r) => userSettings.publicRow(r, settingsRuleOpts())));
});


app.get('/notificationTypes/', async function (req, res) {
	// Arena notifications use the 'arena' category; list it even where a server's config
	// predates it, so the settings screens always offer the opt-out.
	const types = Array.isArray(config.notificationTypes) ? config.notificationTypes.slice() : [];
	if (!types.some((t) => t && t.category === 'arena')) types.push({ category: 'arena', name: 'Arena' });
	// badge claim reminders (badge_claims.js) use 'badges'
	if (!types.some((t) => t && t.category === 'badges')) types.push({ category: 'badges', name: 'Badges' });
	// gadget notices (gifts, Sleigh Bell and other reward copies, purchases) use 'market'
	if (!types.some((t) => t && t.category === 'market')) types.push({ category: 'market', name: 'Market' });
	res.send(types);
});

const loginRateLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false, keyGenerator: clientIpKey });
// the specPass admin routes share one count
const adminPassRateLimit = wrongSecretLimit((req) => specPassProvided(req), () => config.specPass);
const modActionRateLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 5, standardHeaders: true, legacyHeaders: false, keyGenerator: clientIpKey });
// moderator actions: one action uses two requests (challenge + signed approval)
const modSignedRateLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 40, standardHeaders: true, legacyHeaders: false, keyGenerator: clientIpKey });

/* Issue a session for a user whose control of the account was just proven (posting key
   checked against the chain, or a signed login challenge). Applies the key-rotation notice
   and flag clearing, and answers the request. */
async function completeLogin(req, res, username, account, loginsrc) {
	// a security hold gets no session (the key has already proved control of the account)
	const ban = await banCheck.status(username);
	if (ban === null) return res.status(503).json({ success: false, message: 'Please try again shortly' });
	if (ban.hold) return res.status(403).json(ACCOUNT_SUSPENDED);
	let db_col = db.collection('user_login_token');
	//find existing login entry in DB to override
	let user_tkn = await db_col.findOne({user: username});
	// Flagged accounts still log in, but are asked to change their posting key.
	let securityNotice = null;
	let rotatedFlag = false;
	let rotatedBlock = null;
	try {
		let rotation = await keyRotationStatus(username, account, { fresh: true });
		if (rotation.flagged && !rotation.rotated) {
			securityNotice = { code: 'KEY_ROTATION_RECOMMENDED', message: KEY_ROTATION_MESSAGE };
		}
		rotatedFlag = rotation.flagged && rotation.rotated;
		if (rotatedFlag) rotatedBlock = rotation.rotatedBlock;
	} catch (err) {
		console.log('login: key rotation status failed for ' + username + ' - ' + (err && err.message ? err.message : err));
	}
	let token = jwt.sign({username: username},
	  config.secret,
	  { expiresIn: '24h' // expires in 24 hours
	  }
	);
	// Ensure user_tkn is initialized if it wasn't found in a previous findOne
	if (!user_tkn) {
		user_tkn = {}; // Modern shorthand for new Object()
	}

	user_tkn.user = username;
	// only a hash of the session token is stored; the token itself goes back to the client
	user_tkn.token_hash = sessionToken.hashToken(token);
	delete user_tkn.token;
	delete user_tkn.ppkey; // also drop any key stored before this fix
	user_tkn.lastlogin = new Date();

	// Keep record free from deletion on cleanup
	// (iOS sends the text 'true'); a login without it ends the earlier choice
	user_tkn.keeploggedin = sessionToken.KEEP_LOGGED_IN.includes(req.body && req.body.keeploggedin);

	// Keep record of login source
	if (loginsrc) {
		user_tkn.loginsrc = loginsrc;
	}

	try {
		// We use { user: username } as the filter to identify the record.
		// This handles both the update of an existing doc and the creation of a new one.
		let db_save = await db_col.replaceOne(
			{ user: username }, 
			user_tkn, 
			{ upsert: true }
		);

		// age assurance (18+): a flag set while this login was in flight ends the session just
		// written (read fresh: the session clean-up of the flag may have run before this write)
		if (ageGate.enabled() && await ageGateLib.isFlagged(db, username, { fresh: true })) {
			await db_col.deleteOne({ user: username, token_hash: user_tkn.token_hash });
			return res.status(403).json(ageGateLib.REFUSAL);
		}

		// A flagged account just logged in with its new key: drop any other
		// session rows, then clear the flag. If either step fails the flag stays.
		if (rotatedFlag) {
			try {
				await db_col.deleteMany({ user: username, token_hash: { $ne: user_tkn.token_hash } });
				await keyRotationTracker.clear(username, token, rotatedBlock);
				// a concurrent login may have replaced this session meanwhile
				if (!(await db_col.findOne({ user: username, token_hash: user_tkn.token_hash }))) {
					await keyRotationTracker.unclear(username);
				}
			} catch (err) {
				console.log('login: clearing key rotation flag failed for ' + username + ' - ' + (err && err.message ? err.message : err));
			}
		}

		// return the JWT token for the future API calls
		let loginRes = {
			success: true,
			message: 'Authentication successful!',
			token: token,
			userdata: account
		};
		if (securityNotice) loginRes.security_notice = securityNotice;
		res.json(loginRes);
	} catch (err) {
		console.error("Database save error:", err);
		res.status(500).json({ success: false, message: "Database error" });
	}
}

/* Signed-challenge login (see login_challenge.js). The client gets a one-time challenge,
   signs it with the account's posting key (Hive Keychain, HiveAuth, or locally), and sends
   back only the signature. The private key never reaches this server. */
// Rate limited per IP: challenges have their own allowance, so a signed login does not use
// up the shared login limit twice. There is deliberately no per-username limit: a signature
// cannot be guessed, and a per-username limit would let anyone lock a user out.
const loginChallengeRateLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false, keyGenerator: clientIpKey });
const loginHandlers = loginChallenge.createHandlers({
	getDb: () => db,
	getAccount: async (username) => { let data = await utils.getAccountData(username, 'HIVE'); return data && data.HIVE; },
	isDeleted: async (username) => !!(await db.collection('deleted_accounts').findOne({ user: username })),
	completeLogin: completeLogin,
	// age assurance (18+), checked once the signature is verified
	ageGate: ageGate,
});
app.post('/loginChallenge', loginChallengeRateLimit, loginHandlers.challenge);
app.post('/loginVerify', loginRateLimit, loginHandlers.verify);

/* Age assurance (18+): the apps send the OS age bracket for the logged-in account. Under 18
   flags the account, ends all its sessions and answers 403 {error: 'age_restricted'};
   18_plus or no signal answers {ok: true}. A flagged account never gets here (checkHdrs
   refuses it first): an app-signal flag is cleared by 18_plus at login. See age_gate.js. */
const ageSignalRateLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false, keyGenerator: clientIpKey });
app.post('/app/ageSignal', ageSignalRateLimit, checkHdrs, (req, res) => ageGate.signalHandler(req, res));

app.post('/loginAuth', loginRateLimit, async function (req, res) {
	console.log('login');
	let username = null;
	if (req.body && req.body.username){
		username = req.body.username;
	}
    let ppkey = null;
	if (req.body && req.body.ppkey){
		ppkey = req.body.ppkey;
	}
	// same username rule as /loginVerify: a non-string or malformed name never reaches the DB or the chain
	// ('Name' or '@name ' is read as 'name', as Hive names are)
	if (typeof username === 'string') username = username.trim().replace(/^@/, '').toLowerCase();
	if (username !== null && !loginChallenge.validUsername(username)) {
		return res.status(400).send({ success: false, message: 'Authentication failed! Please check the request' });
	}
    
	let result = await db.collection('deleted_accounts').findOne({user: username});
		if (!result){

			if (username && ppkey) {

				// The posting key is verified against the chain here and never stored.

				let bchain = 'HIVE';
				if (req.body && req.body.bchain){
					bchain = req.body.bchain;
				}
				// Hive login only for now.
				if (bchain !== 'HIVE') {
					return res.status(403).json({ success: false, message: 'Only Hive login is currently supported.' });
				}

				//validate proper data used
				let isValidUser = await utils.validateAccountLogin(username, ppkey, bchain);
				console.log('isValidUser');
				//console.log(isValidUser);
				//if (username === mockedUsername && ppkey === mockedPpkey) {
				if (isValidUser.result){
					try {
						// age assurance (18+): only now that the key proved control of the account
						if (await ageGate.loginRefused(username, req.body)) return res.status(403).json(ageGateLib.REFUSAL);
						return await completeLogin(req, res, username, isValidUser.account, req.body && req.body.loginsource);
					} catch (err) {
						console.error('loginAuth error:', err && err.message ? err.message : err);
						if (!res.headersSent) return res.status(500).json({ success: false, message: 'Database error' });
					}
				  } else if (isValidUser.node_error){
					// the account could not be read, so nothing is known about the key
					res.status(503).send({ success: false, message: 'Please try again shortly' });
				  } else {
					res.status(403).send({
					  success: false,
					  message: 'Incorrect username or ppkey'
					});
				}
			} else {
			  res.status(400).send({
				success: false,
				message: 'Authentication failed! Please check the request'
			  });
			}
	}else {
		res.status(403).send({
		  success: false,
		  message: 'Incorrect username or ppkey'
		});
	}
});


/* end point for user total token count display */
app.get('/user/:user', async function (req, res) {
	let user; 
	if (req.query && req.query.fullBalance){
		user = await grabUserTokensFunc(req.params.user, true);
	}else{
		user = await grabUserTokensFunc(req.params.user);
	}
    res.send(user);
});

app.get('/userFullBal/:user', async function (req, res) {
	let user = await grabUserTokensFunc(req.params.user, true);
	res.send(user);
});
app.get('/thread_param/', async function(req, res) {
	res.send(process.env.BOT_THREAD);
})

// How many rows a public list returns: the number asked for, at most `max`; `max` for anything that is
// not a positive number. Never 0: MongoDB reads limit(0) as no limit.
const listLimit = (asked, max) => { const n = parseInt(asked, 10); return n > 0 ? Math.min(n, max) : max; };

/* end point for user transactions display (per user or general actifit token transactions, limited by 1000) */
app.get('/transactions/:user?', async function (req, res) {
	let query = {};
	var transactions;
	const pageSize = listLimit(req.query.itemCount, 1000);
	const pageNumber = req.query.page || 1; // default page is 1
	const skip = (pageNumber - 1) * pageSize;
	
	if(req.params.user){
		query = {user: req.params.user}
		transactions = await db.collection('token_transactions')
			.find(query, {projection : { _id:0} })
			.sort({date: -1})
			.skip(skip)
			.limit(pageSize).toArray();
	}else{
		//only limit returned transactions in case this is a general query
		transactions = await db.collection('token_transactions')
			.find(query, {projection : { _id:0} })
			.sort({date: -1})
			.skip(skip)
			.limit(pageSize).toArray();
	}
    res.send(transactions);
});

/* end point for the latest posts with a tag (limited by 1000) */
app.get('/postsbytag/:tag', async function (req, res) {
	let posts = {};
	if(req.params.tag){
		let query = {"json_metadata.tags": {$all: [req.params.tag]}};
		posts = await db.collection('verified_posts').find(query, {projection : { _id:0} }).sort({date: -1}).limit(1000).toArray();
	}
	res.send(posts);
});

/* end point for transactions display by type (limited by 1000) */
app.get('/transactionsByType/', async function (req, res) {
	let query = {};
	let transactions = {};
	let proceed = false;
	let sortQuery = {};
	const direction = (v) => (parseInt(v) < 0 ? -1 : 1);
	if (req.query.type){
		proceed = true;
		query = {reward_activity: req.query.type}
		
	}
	if (req.query.chain){
		query['chain'] = req.query.chain;
	}
	if (req.query.datesort){
		sortQuery = {date: direction(req.query.datesort)};
	}else if (req.query.sortByToken && !isNaN(req.query.sortByToken)){
		sortQuery = {token_count: direction(req.query.sortByToken)};
	}
	console.log(sortQuery);
	//default end date as yesterday
	let endDate = moment(moment().utc().subtract(1, 'days').toDate()).format('YYYY-MM-DD');
	//default start date as day before
	let startDate = moment(moment(endDate).utc().subtract(1, 'days').toDate()).format('YYYY-MM-DD');;	
	console.log('startDate:'+startDate);
	console.log('endDate:'+endDate);
	if (req.query.startDate){
		startDate = moment(moment(req.query.startDate).utc().startOf('date').add(1, 'days').toDate()).format('YYYY-MM-DD');
	}
	if (req.query.endDate){
		//let endDate = moment(moment(startDate).utc().add(1, 'days').toDate()).format('YYYY-MM-DD');
		endDate = moment(moment(req.query.endDate).utc().endOf('date').add(1, 'days').toDate()).format('YYYY-MM-DD');
	}
	if (startDate && endDate){
		query['date'] = {
					"$lt": new Date(endDate),
					"$gte": new Date(startDate)
				};
	}else if (startDate){
		query['date'] = {
					"$gte": new Date(startDate)
				};
	}
	console.log(query);
	if (proceed){
		transactions = await db.collection('token_transactions').find(query).sort(sortQuery).limit(1000).toArray();
	}
    res.send(transactions);
});


/* end point for user signup display (per user or general signups */
// Only the fields the website and apps need are returned.
const SIGNUP_PUBLIC_PROJECTION = { _id: 0, account_name: 1, date: 1, account_created: 1, referrer: 1,
	referrer_afit_reward: 1, payment_confirmed: 1, signup_reward: 1, afit_reward: 1 };

app.get('/signups/:user?', async function (req, res) {
	let query = {account_created: true};
	var referrals;
	if(req.params.user){
		query['referrer'] = req.params.user;
		referrals = await db.collection('signup_transactions').find(query, {projection : SIGNUP_PUBLIC_PROJECTION}).sort({date: -1}).toArray();
	}else{
		//only limit returned referrals in case this is a general query
		referrals = await db.collection('signup_transactions').find(query, {projection : SIGNUP_PUBLIC_PROJECTION}).sort({date: -1}).limit(1000).toArray();
	}
    res.send(referrals);
});

app.get('/referrals/:user?', async function (req, res) {
	let query = {account_created: true, referrer:{$ne:null}};
	let referrals;
	if(req.params.user){
		query['referrer'] = req.params.user;
		referrals = await db.collection('signup_transactions').find(query, {projection : SIGNUP_PUBLIC_PROJECTION}).sort({date: -1}).toArray();
	}else{
		//only limit returned referrals in case this is a general query
		referrals = await db.collection('signup_transactions').find(query, {projection : SIGNUP_PUBLIC_PROJECTION}).sort({date: -1}).limit(1000).toArray();
	}
    res.send(referrals);
});

app.get('/signupInfo/:user', async function (req, res) {
	let query = {account_name: req.params.user, account_created: true};
	let referrals = await db.collection('signup_transactions').findOne(query, {projection : SIGNUP_PUBLIC_PROJECTION});
    if (!referrals){
		referrals = {};
	}
	res.send(referrals);
});


/* end point for fetching all verified newbie accounts */
app.get('/activeVerifiedNewbies/', async function (req, res) {
	let maxRewardDate = moment(moment().utc().subtract(config.newbie_rewards_days, 'days').toDate()).toDate();
	console.log(maxRewardDate);
	let query = {
					verify_date: {
						$gte: new Date(maxRewardDate),
					}
				};
	
	console.log(query);
	let data = await db.collection('verified_newbie').find(query).sort({date: -1}).toArray();
	if (!data){
		data = {};
	}
	res.send(data);
});


/* end point for fetching all verified newbie accounts */
app.get('/verifiedNewbies/', async function (req, res) {
	let data = await db.collection('verified_newbie').find().sort({date: -1}).toArray();
	if (!data){
		data = {};
	}
	res.send(data);
});

app.get('/activeRefReward/:referred', async function (req, res) {
	//referral rewards are active for up to 30 days
	let maxSignupDate = moment(moment().utc().subtract(config.ref_rew_act_days, 'days').toDate()).toDate();
	console.log(maxSignupDate);
	let query = {account_name: req.params.referred, account_created: true, date: {$gte: maxSignupDate}};
	let refReward = await db.collection('signup_transactions').findOne(query, {projection : Object.assign({ referrer_cur_rank: 1, referrer_cur_afit: 1, referrer_cur_afitx: 1 }, SIGNUP_PUBLIC_PROJECTION)});
	console.log(refReward);
	if (refReward){
		refReward.ref_rew_act_days = config.ref_rew_act_days;
		//calculate user reward percentage
		refReward.ref_rew_pct = config.ref_rew_def_pct + (parseFloat(refReward.referrer_cur_rank)>=config.userRankMin?5:0) + (parseFloat(refReward.referrer_cur_afit)>=config.userTokensMin?5:0) + (parseFloat(refReward.referrer_cur_afitx)>=config.afitxMin?5:0);
	}else{
		refReward = {};
	}
    res.send(refReward);
});

/* end point for returning number of awarded users and tokens distributed */
app.get('/accountsTotalAFIT', async function(req, res) {

	try {
		let results = await db.collection('user_tokens').aggregate([
			{ $match: { tokens: { $gte: 0.000001 } } },
			{
				$group: {
					_id: null,
					tokens_distributed: { $sum: "$tokens" },
					user_count: { $sum: 1 }
				}
			}
		]).toArray();
		if (results.length > 0) {
			res.send({'accounts': results[0].user_count, 'total': results[0].tokens_distributed});
			console.log(results);
		} else {
			res.send('');
		}
	} catch (err) {
		console.log("Error:", err);
		res.send('');
	}

});

app.get('/tokensBurnt', async function (req, res) {
	try {
		let results = await db.collection('token_transactions').aggregate([
			{
				$match: {
					reward_activity: 'Buy Product',
					seller: 'actifit'
				}
			},
			{
			   $group:
				{
					_id: null,
				   	tokens_burnt: { $sum: "$token_count" },
					burn_trx_count: { $sum: 1 }

				}
			}
		]).toArray();
		if (results.length>0){
			results[0].tokens_burnt = Math.abs(results[0].tokens_burnt);
		}
		res.send(results);   // always respond (empty [] instead of hanging)
	} catch (err) {
		console.log('tokensBurnt error:', err.message);
		res.send([]);
	}
});


/************************************************/
/********** free signup accounts section ********/
// session-only: a claim date is the user's own business (no site or app reads it today)
app.get('/lastSignupClaimed/:user', checkHdrs, keyRotationGate, sameUserParam, async function (req, res){
	let entryFound = await db.collection('last_signups_claimed').findOne({user:req.user._id}, { projection: { _id: 0, user: 1, claimDate: 1 } });
	if (entryFound != null){
		res.send(entryFound);
	}else{
		res.send({err:'not found'})
	}
});

/* Earned free-signup links (earned_signups.js): OFF unless config.earned_signups_enabled.
   The session must be the account in the URL; eligibility, cooldown and the atomic claim
   are all decided server-side. */
const accountLookups = newAccountDelay.chainLookups((method, params) => utils.hiveDatabaseCall(method, params));
const earnedSignupHandlers = earnedSignups.createHandlers({
	getDb: () => db,
	getConfig: () => config,
	isBlocked: (u) => phishingAccounts.isPhishingAccount(u),
	getAccountCreated: accountLookups.getAccountCreated,
	log: (m) => console.log(m),
});
// New-account delay (new_account_delay.js): no web rewards and no AFIT move to Hive-Engine
// for an account younger than new_account_delay_days (7)
const newAccountCheck = newAccountDelay.createChecker({
	getDb: () => db,
	getConfig: () => config,
	...accountLookups,
	// the cached ban list (security holds included); unreadable throws, so the account is looked at again
	isBanned: async (user) => {
		const ban = await banCheck.status(user);
		if (!ban) throw new Error('ban list unavailable');
		return ban.banned;
	},
	log: (m) => console.log(m),
}).check;
// the session user's own redeemable earned links (checkHdrs ties ?user= to the session)
app.get('/myFreeSignupLinks/', checkHdrs, keyRotationGate, earnedSignupHandlers.myLinks);
app.post('/claimFreeSignupAccounts/:user', checkHdrs, keyRotationGate, sameUserParam, earnedSignupHandlers.claimCodes);
app.get('/claimableFreeAccounts/:user', checkHdrs, keyRotationGate, sameUserParam, earnedSignupHandlers.claimable);
/************************************************/


/* Moderator actions (see mod_actions.js): each one is approved with a Keychain signature
   over a server-issued message that spells out the action, then performed once. */
const modHandlers = modActions.createHandlers({
	getDb: () => db,
	getAccount: async (username) => { let data = await utils.getAccountData(username, 'HIVE'); return data && data.HIVE; },
	isModerator: (u) => isModerator(u),
	// keys in this server's config (it signs as @actifit and other service accounts) never approve
	isServerKey: modActions.serverKeyChecker(() => config),
	// @actifit, @actifit.* and every account this config acts as: their keys live on servers
	isServiceAccount: modActions.serviceAccountChecker(() => config),
});
app.post('/modActionChallenge', modSignedRateLimit, checkHdrs, keyRotationGate, modHandlers.challenge);
app.post('/modAction', modSignedRateLimit, checkHdrs, keyRotationGate, modHandlers.execute);
app.get('/modFreeSignups', modSignedRateLimit, checkHdrs, keyRotationGate, modHandlers.freeSignups);

async function isUserBridgeEligible (user, customDate){
	let query = {user: user}
	let targetDate = moment(moment().utc().startOf('date').toDate()).format('YYYY-MM-DD');
	console.log(targetDate);
	if (customDate){
		targetDate = customDate;
	}
	query.date = {
				"$gte": new Date(targetDate)
	}
	console.log(query);
	let entries = await db.collection('bsc_bridge_queue').find(query).toArray();
	console.log(entries);
	if (entries.length > 0){
		return false;
	}
	return true;
}

//confirms whether user can still use bridge today or certain date (if he already scheduled a transaction or one is complete)
app.get('/userBridgeEligible', async function (req, res) {
	if (!req.query || !req.query.user){
		res.send({});
		return;
	}
	let targetDate;
	if (req.query.date){
		targetDate = moment(moment(req.query.date).utc().startOf('date').toDate()).format('YYYY-MM-DD');;
	}
	let userStatus = await isUserBridgeEligible(req.query.user, targetDate);
	
	res.send ({'eligible': userStatus});
	
})

// A bridge row as the public routes show it: the wallet only when it is an address, the transactions
// only when they are transaction ids.
function publicBridgeRow(row) {
	const trx = (v) => (typeof v === 'string' && /^[0-9a-f]{40}$/i.test(v) ? v : '');
	return { ...row, wallet: bscAddress(row.wallet) || '', afitTrx: trx(row.afitTrx), hbdTrx: trx(row.hbdTrx) };
}

//query user bridge transactions by req.query.user and optional status and starting date
app.get('/userBridgeTransactions', async function (req, res) {
	//fetch queue by oldest
	if (!req.query || !req.query.user){
		res.send({});
		return;
	}
	let query = {user: req.query.user}
	if (req.query.status){
		query.status = req.query.status;
	}
	if (req.query.date){
		let targetDate = moment(moment(req.query.date).utc().startOf('date').toDate()).format('YYYY-MM-DD');;
		query.date = {
					"$gt": new Date(targetDate)
		}
	}
	let entries = await db.collection('bsc_bridge_queue').find(query).sort({date: 1}).toArray();
	res.send(entries.map(publicBridgeRow));
});


app.get('/completedBridgeTransactions', async function (req, res) {
	//fetch queue by oldest
	let entries = await db.collection('bsc_bridge_queue').find({status: 'complete'}).sort({date: 1}).toArray();
	res.send(entries.map(publicBridgeRow));
});

app.get('/pendingBridgeTransactions', async function (req, res) {
	//fetch queue by oldest
	let entries = await db.collection('bsc_bridge_queue').find({status: 'pending'}).sort({date: 1}).toArray();
	res.send(entries.map(publicBridgeRow));
});

app.get('/appendBridgeTransaction', checkHdrs, keyRotationGate, async function (req, res) {
	return securityDisabled(res, '/appendBridgeTransaction');
	//validate proper data used
	if (!req.query || !req.query.user || !req.query.afitTrx || !req.query.hbdTrx){
		res.send({error:'missing data'});
		return;
	}
	//check eligibility for another transaction
	let isUserEligible = isUserBridgeEligible(req.query.user);
	if (!isUserEligible){
		res.send({error:'You have already sent out a transaction today. You can only transact once per day.'});
		return;
	}
	let username = req.query.user;
	let wallet = req.query.wallet;
	let afitTrx = req.query.afitTrx;
	let hbdTrx = req.query.hbdTrx;
	//let	walletChain = req.query.chain?req.query.chain:"BSC";
	//store user/token combination
	let bridgeEntry = {
		user: username,
		wallet: wallet,
		afitTrx: afitTrx,
		hbdTrx: hbdTrx,
		status: 'pending',
		date: new Date()
	};
	try{
		let transaction = await db.collection('bsc_bridge_queue').insertOne(bridgeEntry);
		res.send({status: 'success'});
	}catch(err){
		res.send({error: 'error'});
		console.log(err);
	}
	
});


app.get('/verifySignBSCAddKeychain/:trxID', holdGateByQuery, keyRotationGateByQuery, async function (req, res) {
	// these accept a Hive transaction only
	if (req.query && req.query.bchain !== undefined && req.query.bchain !== 'HIVE') return res.send({status: 'error'});
	if (!req.query || !req.query.operation || !req.query.user || typeof req.query.wallet !== 'string'
		|| typeof req.query.nonce !== 'string' || typeof req.query.sign !== 'string'){
		res.send({status:'error'})
	}else{
		let nonce = "\x19Ethereum Signed Message:\n" + req.query.nonce.length + req.query.nonce;//"\x19Ethereum Signed Message:\n" + nonce.length + nonce
		let addr;
		try {
			nonce = ethutil.keccak(Buffer.from(nonce, "utf-8"))
			const { v, r, s } = ethutil.fromRpcSig(req.query.sign)
			const pubKey = ethutil.ecrecover(ethutil.toBuffer(nonce), v, r, s)
			const addrBuf = ethutil.pubToAddress(pubKey)
			addr = ethutil.bufferToHex(addrBuf)
		} catch (err) {
			// a malformed signature must not throw out of this async handler
			return res.send({status: 'error'});
		}
		
		if (addr.toLowerCase() == req.query.wallet.toLowerCase() && walletToStore(req.query.wallet, req.query.chain)){
			//res.send({success: true});
			//proceed to check trx on hive
			try{
				//third param to find verify is to avoid storing transaction as its not needed
				let conf_trx = await utils.findVerifyTrx(req, db, true);
				console.log(conf_trx);
				/*console.log('settings trx found:')
				console.log(conf_trx.operations[0][1].required_posting_auths[0]);
				console.log(req.query.user);*/
				if (!conf_trx || conf_trx.error){
					res.send({status: 'error'});
					return;
				} 
			const ops = conf_trx.operations[0][1];
			// only the user's own wallet-binding operation counts
			if (conf_trx.operations[0][0] !== 'custom_json' || ops.id !== 'actifit-bsc-wallet'){
				res.send({status: 'error'});
				return;
			}
			let json;
			try {
				json = JSON.parse(ops.json);
			} catch (e) {
				res.send({status: 'error'});
				return;
			}
			console.log(ops);
			if (req.query.user != ops.required_posting_auths[0] || req.query.wallet != json.wallet){
					res.send({status: 'error'});
					return;
				}
				//store wallet
				let username = req.query.user;
				let success = await storeWalletAdd(username, walletToStore(req.query.wallet, req.query.chain));
				if (success){
					res.send({status: 'success'});
				}else{
					res.send({error: 'error'});
				}
			}catch(err){
				res.send({error: 'error'});
				console.log(err);
			}
		}else{
			console.log('incorrect address');
			res.send({error: 'incorrect address'});
		}
	}
})

app.get('/verifySignBSCAdd', checkHdrs, async function (req, res) {
	let nonce = "\x19Ethereum Signed Message:\n" + req.query.nonce.length + req.query.nonce;//"\x19Ethereum Signed Message:\n" + nonce.length + nonce
	nonce = ethutil.keccak(Buffer.from(nonce, "utf-8"))
	const { v, r, s } = ethutil.fromRpcSig(req.query.sign)
	const pubKey = ethutil.ecrecover(ethutil.toBuffer(nonce), v, r, s)
	const addrBuf = ethutil.pubToAddress(pubKey)
	const addr = ethutil.bufferToHex(addrBuf)
	
	if (addr.toLowerCase() == req.query.wallet.toLowerCase()){
		console.log('correct address');
		res.send({success: true});
	}else{
		console.log('incorrect address');
		res.send({error: 'incorrect address'});
	}
})

app.get('/storeUserWalletAddress', checkHdrs, keyRotationGate, async function (req, res) {
	//validate proper data used
	if (!req.query || !req.query.user || !req.query.wallet){
		res.send({error:'error'});
		return;
	}
	let username = req.query.user;
	const wallet = walletToStore(req.query.wallet, req.query.chain);
	if (!wallet) {
		res.send({error: 'incorrect address'});
		return;
	}
	let success = await storeWalletAdd(username, wallet);
	if (success){
		res.send({status: 'success'});
	}else{
		res.send({error: 'error'});
	}
});

// Only BSC addresses are kept: the address to store, or null.
function walletToStore(wallet, chain) {
	return isBscChain(chain || null) ? bscAddress(wallet) : null;
}

async function storeWalletAdd(username, wallet){
	const walletChain = 'BSC';
	//store user/token combination
	let userWalletEntry = {
		user: username,
		wallet: wallet,
		chain: walletChain,
		date: new Date()
	};
	try{
		let transaction = await db.collection('user_wallet_address').replaceOne({user: username, chain: walletChain}, userWalletEntry, { upsert: true });
		return transaction.acknowledged;
	}catch(err){
		console.log(err);
		return false;
	}
}


app.get('/deleteUserWalletAddress', checkHdrs, keyRotationGate, async function (req, res) {
	//validate proper data used
	if (!req.query || !req.query.user){
		res.send({error:'error'});
		return;
	}
	let username = req.query.user;
	//let wallet = req.query.wallet;
	let	walletChain = req.query.chain?req.query.chain:"BSC";
	//delete user/wallet combination
	
	try{
		let transaction = await db.collection('user_wallet_address').deleteMany({user: username, chain: walletChain});
		res.send({status: 'success'});
	}catch(err){
		res.send({error: 'error'});
		console.log(err);
	}
});

app.get('/getUserWalletAddress', async function (req, res){
	if (!req.query.user || typeof req.query.user !== 'string'){
		res.send({error:'error'});
		return;
	}
	let user = req.query.user;
	let	walletChain = req.query.chain?req.query.chain:"BSC";
	let matchAddress = await db.collection('user_wallet_address').find({user: user, chain: walletChain}).sort({tokens: -1}).toArray();
	res.send(matchAddress.filter((row) => bscAddress(row.wallet)));
});



/* end point for user total token count display */
app.get('/topAFITHolders', async function (req, res) {
	const tokenHolders = await db.collection('user_tokens').find().sort({tokens: -1}).limit(listLimit(req.query.count, 1000)).toArray();
    res.send(tokenHolders);
});

/* end point for user total token count display */
app.get('/topAFITHEHolders', async function (req, res) {
	let afitSorted = utils.sortArrLodash(usersAFITBal);
	fullSortedAFITList = afitSorted;
	
	let output = afitSorted;
	
    res.send(output);
});



/* end point for user total token count display */
app.get('/topAFITXHolders', async function (req, res) {
	let afitxSorted = utils.sortArrLodash(usersAFITXBal);
	fullSortedAFITXList = afitxSorted;
	let maxAmount = parseInt(req.query.count);
	if (isNaN(maxAmount)){
		//set max as 100
		maxAmount = 100;
	}
	
	//fetch banned accounts
	let banned_users = await db.collection('banned_accounts').find({ban_status:"active"}, {projection : { user: 1, _id: 0 } }).toArray();
	//console.log(banned_users);
	let banned_arr = banned_users.map(entr => entr.user);
	banned_arr.push('afitx.s-e');
	banned_arr.push('afitx.h-e');
	banned_arr.push('');
	
	afitxSorted = utils.removeArrMatchLodash(afitxSorted, banned_arr, 'account');
	
	//always skip top holder as that would be actifit
	afitxSorted = afitxSorted.slice(1, maxAmount + 1);
	
	let output = afitxSorted;
	
	if (req.query.pretty){
		output = '#|Token Holder | AFITX Tokens Held |<br/>';
		output += '|---|---|---|<br/>';
		for(var i = 0; i < afitxSorted.length; i++) {
			let tokenHolder = afitxSorted[i];
			output += (i+1) + '|';
			output += '@'+tokenHolder.account + '|';
			output += gk_add_commas(parseFloat(tokenHolder.balance).toFixed(3)) + '|';
			output += '<br/>';
		}
	}
	
    res.send(output);
});

/* end point for fetching user AFITX data */
app.get('/afitxData/:user', async function (req, res) {
    let val = await getAFITXUserData(req.params.user);
	res.send(val);
});



/* end point for returning total delegation payments (number of delegators and amount paid) on a specific date */
app.get('/delegationPayments', async function(req, res) {
	var todayDate = moment(moment().utc().startOf('date').toDate()).format('YYYY-MM-DD');
	var dateRegex = todayDate; // /^2018-08-05/
	if (req.query.targetDate){
		dateRegex = req.query.targetDate;
	}
	
	try {
		let results = await db.collection('token_transactions').aggregate([
			{
				$match:
				{
					"reward_activity": "Delegation",
					"date": {
						'$eq' : new Date(dateRegex)
						}
				}
			},
			{
			   $group:
				{
				   _id: null,
				   tokens_distributed: { $sum: "$token_count" },
				   user_count: { $sum: 1 }
				}
			}
		   ]).toArray();
		res.send(results);
		console.log(results);
	} catch (err) {
		console.log('delegationPayments error:', err.message);
		res.send([]);
	}

});


/* end point for returning total payments (categorized by reward type as well as a full total) on a specific date */
app.get('/totalTokensDistributed', async function(req, res) {
	
	var startDate = moment(moment().utc().startOf('date').toDate()).format('YYYY-MM-DD');
	if (req.query.targetDate){
		startDate = moment(moment(req.query.targetDate).utc().startOf('date').toDate()).format('YYYY-MM-DD');
	}
	var endDate = moment(moment(startDate).utc().add(1, 'days').toDate()).format('YYYY-MM-DD');
	console.log("startDate:"+startDate+" endDate:"+endDate);
	
	try {
		let results = await db.collection('token_transactions').aggregate([
			{
				$match:
				{
					"date": {
						"$lte": new Date(endDate),
						"$gt": new Date(startDate)
					}
				}
			},
			{
			   $group:
				{
				   _id: {reward_activity:"$reward_activity"},
				   tokens_distributed: { $sum: "$token_count" },
				}
			}
		   ]).toArray();
		//also append total token count to the grouped display
		let tot_tokens = 0;
		for (let entry of results) {
			tot_tokens += entry.tokens_distributed;
		}
		console.log(tot_tokens);
		results.push([{"_id":null,"tokens_distributed":tot_tokens}]);

		res.send(results);
		console.log(results);
	} catch (err) {
		console.log('totalTokensDistributed error:', err.message);
		res.send([]);
	}

});

/* end point for returning count of posts/activities rewarded */
app.get('/rewarded-activity-count', async function(req, res) {

	try {
		let results = await db.collection("posts").aggregate( [
			{ $count: "reward_count" }
		]).toArray();
		console.log(results);
		utils.log(results, 'rewarded-activity-count');
		res.send(results);
	} catch (err) {
		console.log('rewarded-activity-count error:', err.message);
		res.send([]);
	}
});

/* end point for returning charity data supported by actifit */
app.get('/charities', async function (req, res) {
	var charities = await db.collection('available_charities').find({status:"enabled"}, {charity_name: 1}).sort({charity_name: 1}).toArray();
    res.send(charities);
});

/* end point for fetching user's current badges */
app.get('/userBadges/:user', async function (req, res) {
	let user = await db.collection('user_badges').find({user: req.params.user}).toArray();
	res.send(user);
});

async function getUserFriends(user){
	let friendsA = await db.collection('friends').find({userA: user}, {projection : {userB:1, _id:0}}).toArray();
	let friendsB = await db.collection('friends').find({userB: user}, {projection : {userA:1, _id:0}}).toArray();
	friendsA = JSON.parse(JSON.stringify(friendsA).replace(/userB/g,'friend'));
	friendsB = JSON.parse(JSON.stringify(friendsB).replace(/userA/g,'friend'));
	return friendsA.concat(friendsB);
}

/* end point for fetching user's friends */
app.get('/userFriends/:user', async function (req, res) {
	let friendList = await getUserFriends(req.params.user);
	res.send(friendList);
});

/* end point for marking a notification as read */
app.get('/markRead/:notif_id', checkHdrs, async function (req, res) {
	let notif_to_update;
	try {
		notif_to_update = {
			_id: new ObjectId(req.params.notif_id),
			user: req.user._id,
		};
	} catch (e) {
		res.send({status: 'error'});
		return;
	}
	try{
		let transaction = await db.collection('notifications').updateOne(notif_to_update, { $set: {status: 'read'} } );
		if (transaction.matchedCount === 0) return res.send({status: 'error'});
		console.log('success updating notification status');
		res.send({status: 'success'});
	}catch(err){
		console.log('error');
		res.send({status: 'error'});
	}
});

/* end point for marking a notification as Unread */
app.get('/markUnread/:notif_id', checkHdrs, async function (req, res) {
	let notif_to_update;
	try {
		notif_to_update = {
			_id: new ObjectId(req.params.notif_id),
			user: req.user._id,
		};
	} catch (e) {
		res.send({status: 'error'});
		return;
	}
	try{
		let transaction = await db.collection('notifications').updateOne(notif_to_update, { $set: {status: 'unread'} } );
		if (transaction.matchedCount === 0) return res.send({status: 'error'});
		console.log('success updating notification status');
		res.send({status: 'success'});
	}catch(err){
		console.log('error');
		res.send({status: 'error'});
	}
});

/* end point for marking all user's notifications as read */
app.get('/markAllRead/', checkHdrs, async function (req, res) {
	let notif_to_update = {
		user: req.query.user,
	};
	console.log('markAllRead');
	console.log(notif_to_update);
	try{
		let transaction = await db.collection('notifications').updateMany(notif_to_update, { $set: {status: 'read'} } );
		console.log('success updating notification status');
		console.log(transaction);
		res.send({status: 'success'});
	}catch(err){
		console.log('error');
		res.send({status: 'error'});
	}
});


const ADMIN_REF = /^[\w.:-]{1,64}$/;
// The specPass of an admin route, from the `x-spec-pass` header (an address ends up in logs)
// or, for the existing callers, the query parameter.
const specPassProvided = (req) => req.headers['x-spec-pass'] || req.query.specPass;

// What a product refund is for, so that a repeat is never paid: the order (`trx_id`, or the only
// order of that product), or else the product itself. Any earlier refund of the product stops a
// further one, whatever it was for, unless `trx_id` names another order or the operator gives a
// `ref` not used before. All refunds of one order together are at most what it paid (an order
// without a usable afit_paid has no such limit; refunds not tied to the order, such as those
// from before refund_key, are not counted). Call it under the user's AFIT lock.
// Answers {key} or {error}.
async function productRefundKey(user, product, amount, query) {
	const ref = query.ref;
	if (ref !== undefined && !(typeof ref === 'string' && ADMIN_REF.test(ref))) return { error: 'Invalid ref' };
	const filter = { user: user, gadget: product._id };
	if (query.trx_id !== undefined) {
		if (!ObjectId.isValid(query.trx_id)) return { error: 'Invalid transaction ID format' };
		filter._id = new ObjectId(query.trx_id);
	}
	const orders = await db.collection('products_bought').find(filter).limit(2).toArray();
	if (query.trx_id !== undefined && !orders.length) return { error: 'Transaction not found' };
	if (orders.length > 1) return { error: 'More than one order of this product: add trx_id' };
	const base = orders.length ? 'order:' + orders[0]._id : 'product:' + product._id;
	const ofOrder = (row) => String(row.refund_key).split(':').slice(0, 2).join(':') === base;
	// refunds made before refund_key existed have none; the product id may be in any letter case
	const earlier = (await db.collection('token_transactions').find({ user: user, reward_activity: 'Refund Product' }).toArray())
		.filter((row) => String(row.product_id).toLowerCase() === String(product._id));
	if (ref !== undefined) {
		if (earlier.some((row) => row.ref === ref)) return { error: 'This ref was already used for this product. Use a new ref' };
	} else if (orders.length && earlier.some(ofOrder)) {
		return { error: 'Already refunded. For a further refund that is really meant, add a new ref' };
	} else if (earlier.some((row) => query.trx_id === undefined || !String(row.refund_key).startsWith('order:'))) {
		return { error: 'An earlier refund of this product is on record. Check it first; to refund anyway, add a new ref' };
	}
	const paid = orders.length ? afitBalance.positiveAmount(orders[0].afit_paid) : null;
	const refunded = earlier.filter(ofOrder).reduce((sum, row) => sum + (afitBalance.finiteAmount(row.token_count) || 0), 0);
	if (paid !== null && refunded + amount > paid + 1e-6) return { error: 'More than the order paid: ' + paid + ' AFIT, refunded so far ' + refunded };
	return { key: base + (ref === undefined ? '' : ':' + ref) };
}

app.get('/cancelAFITBuy', adminPassRateLimit, async function(req, res){
	if (!adminSecretOk(specPassProvided(req), config.specPass)){
		res.send({error:'error'});
		return;
	}
	let user = req.query.user;
	let afit_amnt_refund = afitBalance.positiveAmount(req.query.afit);
	if (typeof user !== 'string' || !user || afit_amnt_refund === null){
		res.send({'error': 'invalid user or AFIT amount'});
		return;
	}

	// the same amount is taken back from an account once; `ref` is the operator's own reference
	// for a further one that really is meant
	const ref = req.query.ref;
	if (ref !== undefined && !(typeof ref === 'string' && ADMIN_REF.test(ref))){
		res.send({'error': 'Invalid ref'});
		return;
	}
	const earlier = { user: user, reward_activity: 'AFIT Buy Cancellation', ...(ref !== undefined ? { ref: ref } : { token_count: -afit_amnt_refund }) };

	//perform transaction
	let recordTrans = {
		reward_activity: 'AFIT Buy Cancellation',
		buyer: user,
		seller: 'actifit',
		note: 'Cancellation of AFIT purchase with HIVE refund ',
		date: new Date(),
	}
	// Take the AFIT back atomically, only while the balance still covers it (it used to go
	// negative), then write the ledger row (afit_balance.debitAfit). force=1 is the explicit
	// ops claw-back: it takes the amount even if the balance goes negative.
	const force = req.query.force === '1';
	if (force) recordTrans.forced = true;
	if (ref !== undefined) recordTrans.ref = ref;
	let debit;
	try {
		debit = await withAfitLock(user, async () => {
			if (await db.collection('token_transactions').findOne(earlier)) return { ok: false, reason: 'already_done' };
			return afitBalance.debitAfit(db, user, afit_amnt_refund, { ledgerRow: recordTrans, allowNegative: force, context: 'cancel-afit-buy' });
		});
	} catch (err) {
		console.log('cancelAFITBuy failed for ' + user + ' - ' + (err && err.message));
		res.send({'error': 'Error performing buy action. DB storing issue'});
		return;
	}
	if (debit.busy || !debit.value.ok){
		const reason = debit.busy ? 'busy' : debit.value.reason;
		console.log('cancelAFITBuy: not applied for ' + user + ' - ' + reason);
		if (reason === 'already_done'){
			res.send({'error': ref !== undefined ? 'This ref was already used for this account' : 'This amount was already taken back from this account. To take it again, add a new ref'});
			return;
		}
		res.send({'error': reason === 'insufficient_funds' ? 'Account does not have enough AFIT funds' : 'Error performing buy action. DB storing issue'});
		return;
	}
	console.log('new_token_count (after refund): ' + debit.value.balance);

	res.send({ status: 'success' });
	
	//send notification to user
	//utils.sendNotification(db, user, 'actifit', 'buy_afit', 'market', 'You have been refunded amount "' + afit_amnt_refund + ' for cancelled product purchase '+product.name, 'https://actifit.io/'+user+'/wallet');
	
});

app.get('/refundPurchase', adminPassRateLimit, async function(req, res){
	if (!adminSecretOk(specPassProvided(req), config.specPass)){
		res.send({error:'error'});
		return;
	}
	let user = req.query.user;
	let product_id = req.query.product_id;
	let afit_amnt_refund = afitBalance.positiveAmount(req.query.afit_paid);
	if (typeof user !== 'string' || !user || afit_amnt_refund === null){
		res.send({'error': 'invalid user or AFIT amount'});
		return;
	}
	let product = await grabProductInfo (product_id);
	if (!product){
		res.send({'error': 'Product not found'});
		return;
	}
	
	//perform transaction
	let recordTrans = {
		reward_activity: 'Refund Product',
		product_id: String(product._id), // productRefundKey looks earlier refunds up by it
		product_name: product.name,
		buyer: user,
		seller: 'actifit',
		note: 'Refunding product '+product.name,
		date: new Date(),
	}
	// ledger row first, then an atomic $inc of the cached balance (afit_balance.creditAfit)
	let credit;
	try {
		credit = await withAfitLock(user, async () => {
			const refund = await productRefundKey(user, product, afit_amnt_refund, req.query);
			if (refund.error) return { ok: false, reason: 'refused', message: refund.error };
			recordTrans.refund_key = refund.key;
			if (req.query.ref !== undefined) recordTrans.ref = req.query.ref;
			return afitBalance.creditAfit(db, user, afit_amnt_refund, recordTrans, { dedupe: { user: user, refund_key: refund.key }, context: 'refund-purchase' });
		});
	} catch (err) {
		credit = { value: { ok: false, reason: err && err.message } };
	}
	if (credit.busy || !credit.value.ok){
		console.log('refundPurchase: not applied for ' + user + ' - ' + (credit.busy ? 'busy' : credit.value.reason));
		const value = credit.value || {};
		res.send({'error': value.duplicate ? 'Already refunded' : value.message || 'Error performing buy action. DB storing issue'});
		return;
	}
	console.log('new_token_count:' + credit.value.balance);

	res.send({ status: 'success' });
	
	//send notification to user
	utils.sendNotification(db, user, 'actifit', 'buy_afit', 'market', 'You have been refunded amount "' + afit_amnt_refund + ' for cancelled product purchase '+product.name, 'https://actifit.io/'+user+'/wallet');
	
});


app.get('/updateProdStatus', adminPassRateLimit, async function(req, res){
	if (!adminSecretOk(specPassProvided(req), config.specPass) || !req.query.user || !req.query.status || !req.query.trx_id){
		res.send({error:'error'});
		return;
	}
	let user = req.query.user;
	let trx_id;
	try {
		trx_id = new ObjectId(req.query.trx_id);
	} catch (e) {
		res.send({'error': 'Invalid transaction ID format'});
		return;
	}
	let note = req.query.note;

	let query = { user: req.query.user, _id: trx_id };
	let prodTrans = await db.collection('products_bought').findOne(query);

	if (!prodTrans) {
		res.send({ 'error': 'Transaction not found' });
		return;
	}

	let old_status = prodTrans.status;
	let prod_name = prodTrans.gadget_name;
	prodTrans.last_updated = new Date();
	prodTrans.status = req.query.status;
	prodTrans.note = note;

	// 1. Swap .save() for .replaceOne()
	try {
		// Since prodTrans was fetched from the DB, it definitely has an _id
		let trans = await db.collection('products_bought').replaceOne(
			{ _id: prodTrans._id }, 
			prodTrans
		);
		console.log('success updating product status');
	} catch (err) {
		console.log(err);
	}

	// 2. Insert record (Fixed the "insertOneOne" typo)
	let recordTrans = {
		user: req.query.user,
		reward_activity: 'Product Purchase Update',
		product_id: prodTrans.gadget,
		transaction_id: req.query.trx_id,
		product_name: prod_name,
		old_status: old_status,
		new_status: req.query.status,
		note: 'Changing product "' + prod_name + '" status from "' + old_status + '" to "' + req.query.status + '" with note "' + note + '"',
		date: new Date(),
	};

	try {
		console.log(recordTrans);
		// FIX: Method name is insertOne (only one "One")
		let transaction = await db.collection('order_progress').insertOne(recordTrans);
		console.log('success inserting progress record');
	} catch (err) {
		console.log(err);
		res.send({ 'error': 'Error performing buy action. DB storing issue' });
		return;
	}
	
	//send notification to user
	utils.sendNotification(db, user, 'actifit', 'real_product_update', 'market', 'Your order for product "' + prod_name + '" has been moved to status "'+req.query.status+'" with note "'+note+'"', 'https://actifit.io/market');
	
	res.send({status: 'success'});
			
	//also notify actifit management
	for (let iter=0;iter<config.management.length;iter++){
		utils.sendNotification(db, config.management[iter], 'actifit', 'real_product_update', 'management', 'User '+user+' order for product "' + prod_name +'" changed to status "'+req.query.status+'"', 'https://actifit.io/mods-access/');
		
	}
	
	
});

/* end point to confirm product receipt, can only be validated by the user himself */

app.get('/confirmProdReceipt', checkHdrs, async function(req, res){
	if (!req.query.user || !req.query.trx_id){
		res.send({error:'error'});
		return;
	}
	let user = req.query.user;
	let trx_id;
	try {
		trx_id = new ObjectId(req.query.trx_id);
	} catch (e) {
		res.send({'error': 'Invalid transaction ID format'});
		return;
	}
	let newStatus = 'delivered';
	
	let note = req.query.note;
	
	let query = {user: req.query.user, _id: trx_id}
	let prodTrans = await db.collection('products_bought').findOne(query);
	
	if (!prodTrans){
		res.send({'error': 'Transaction not found'});
		return;
	}
	
	let old_status = prodTrans.status;
	let prod_name = prodTrans.gadget_name;
	prodTrans.last_updated = new Date();
	prodTrans.status = newStatus;
	prodTrans.note = note;

	// 1. Perform transaction (Status Update)
	try {
		// Replace .save() with .replaceOne()
		// We use { _id: prodTrans._id } because this document was definitely 
		// fetched from the DB and has a unique ID.
		let trans = await db.collection('products_bought').replaceOne(
			{ _id: prodTrans._id }, 
			prodTrans,
			{ upsert: true } // Standard practice to keep 'save' behavior
		);
		console.log('success updating product status');
	} catch (err) {
		console.error('Error updating products_bought:', err);
	}

	// 2. Insert log record
	let recordTrans = {
		user: req.query.user,
		reward_activity: 'Product Purchase Update',
		product_id: prodTrans.gadget,
		transaction_id: req.query.trx_id,
		product_name: prod_name,
		old_status: old_status,
		new_status: newStatus,
		note: 'Changing product "' + prod_name + '" status from "' + old_status + '" to "' + newStatus + '" with note "' + note + '"',
		date: new Date(),
	};

	try {
		console.log(recordTrans);
		// Method name fixed to insertOne
		let transaction = await db.collection('order_progress').insertOne(recordTrans);
		console.log('success inserting progress log');
	} catch (err) {
		console.error('Error inserting progress log:', err);
		res.send({ 'error': 'Error confirming product receipt. DB storing issue' });
		return;
	}
	//send notification to user
	utils.sendNotification(db, user, 'actifit', 'real_product_update', 'market', 'Your order for product "' + prod_name + '" has been moved to status "'+newStatus+'" with note "'+note+'"', 'https://actifit.io/market');
	
	res.send({status: 'success'});
			
	//also notify actifit management
	for (let iter=0;iter<config.management.length;iter++){
		utils.sendNotification(db, config.management[iter], 'actifit', 'real_product_update', 'management', 'User '+user+' order for product "' + prod_name +'" changed to status "'+newStatus+'"', 'https://actifit.io/mods-access/');
		
	}
	
	
});

// Age assurance (18+) on the public gadget and friend routes. The refusal is answered only
// once the signed transaction (or payment) is verified, with an answer the route already gives,
// so before that proof every account gets the same answer. HIVE buys look the flag up before
// the payment is verified, so a failed lookup is retryable there. true / false, or null when
// the lookup failed (callers refuse). Read from the DB, not the cache.
async function ageFlaggedSafe(user) {
	try {
		return !!(await ageGate.isFlagged(user, { fresh: true }));
	} catch (err) {
		console.log('age gate: lookup failed - ' + (err && err.message ? err.message : err));
		return null;
	}
}

// HIVE buys look the flag up before the payment is verified, so a failed lookup takes the
// retryable path (the trx stays unused); a flagged buyer is refused after the payment is
// verified and recorded for a refund.
const AGE_LOOKUP_FAILED = {'error': gadgetRules.ERRORS.requirements_unavailable, 'reason': 'requirements_unavailable'};
// the ban list could not be read: the same retryable answer, before any payment is used
const BAN_LOOKUP_FAILED = AGE_LOOKUP_FAILED;
const HIVE_AGE_REFUSAL = {'error': gadgetRules.ERRORS.inactive, 'reason': 'inactive'};

// The purchase rules for a HIVE-paid order, the same as an AFIT buy (copies of one product
// counted together). An error answer, or null when the order may be delivered.
async function hiveOrderRefusal(user, products) {
	// a banned account buys nothing: refused like any rule, so a verified payment is recorded for a refund
	const ban = await banCheck.status(user);
	if (ban === null) return BAN_LOOKUP_FAILED;
	if (ban.banned) return GADGET_BAN_REFUSAL;
	const groups = new Map();
	for (const p of products) {
		const g = groups.get(String(p._id)) || { product: p, qty: 0 };
		g.qty++;
		groups.set(String(p._id), g);
	}
	const deps = orderRuleDeps();
	for (const g of groups.values()) {
		const v = await gadgetRules.purchaseCheck(db, String(user), g.product, g.qty, deps, Date.now());
		if (!v.ok) return ({'error': v.error, 'reason': v.reason, 'product_id': String(g.product._id)});
	}
	return null;
}

// A temporary lookup failure (requirements_unavailable): answered before the payment is
// verified, so the trx stays unused and a retry can still deliver. The HIVE may already be
// sent, so it is logged with the trx for support and the answer says what to do if it persists.
function retryableHiveRefusal(req, refusal) {
	console.log('!!! gadget HIVE buy: requirements could not be checked for ' + req.params.user + ', trx ' + req.params.trxID + ' ' + req.params.bchain + ' (not used: retry, or refund if it persists)');
	return ({ ...refusal, 'error': refusal.error + '. Please try again shortly: if it keeps failing, contact support about your HIVE payment.' });
}

// A refused order whose payment could not be verified: unpaid, or already used by an earlier
// refused attempt (whose record may have failed to save), so the refund hint stays.
function unverifiedRefusal(refusal) {
	return ({ ...refusal, 'error': refusal.error + '. If you already sent HIVE for this order, contact support for a refund.' });
}

// A HIVE order the rules refuse but whose payment did arrive (the transfer is made before this
// route is called): recorded once under its trx, so it cannot be replayed and support can find
// it, with the HIVE to be refunded by hand.
// `internal`, when given, is the real reason kept on the row and in the log for support (the
// answer keeps the public refusal).
async function refuseHiveOrder(req, refusal, ver_trx, productIds, internal) {
	const why = internal || refusal.reason;
	const refundAnswer = ({ 'error': refusal.error + '. Your HIVE payment will be refunded: contact support if it has not arrived.', 'reason': refusal.reason, 'refund_pending': true });
	const orderKey = hiveOrderDelivery.orderId(req.params.trxID);
	try {
		await db.collection('gadget_transactions_hive').insertOne(Object.assign({
			_id: orderKey,
			user: req.params.user, buyer: req.params.user, product_ids: productIds, trxID: req.params.trxID, bchain: req.params.bchain,
			hive_paid: ver_trx.amount_hive, status: 'refused', reason: refusal.reason, refund_pending: true, date: new Date(),
			note: 'Refused after payment (' + why + '): refund the HIVE',
		}, internal ? { refuse_reason_internal: internal } : {}));
	} catch (err) {
		if (err && err.code === 11000) {
			// a parallel request recorded this trx first (its order may be why this one is refused,
			// e.g. max_per_user): answer from that order, nothing to refund here
			let existing;
			try { existing = await db.collection('gadget_transactions_hive').findOne({ _id: orderKey }); } catch (_) { return hiveOrderDelivery.DELIVERY_FAILED; }
			if (existing && existing.status === 'pending') return await resumeHiveOrder(req, existing);
			if (existing && existing.status === 'refused') return refundAnswer;
			return hiveOrderDelivery.ALREADY_VERIFIED;
		}
		console.log('!!! gadget HIVE buy REFUSED AFTER PAYMENT (refund needed), order NOT recorded, for ' + req.params.user + ': ' + why + ', trx ' + req.params.trxID + ', ' + ver_trx.amount_hive + ' ' + req.params.bchain + ' - ' + (err && err.message));
		return refundAnswer;
	}
	console.log('!!! gadget HIVE buy REFUSED AFTER PAYMENT (refund needed) for ' + req.params.user + ': ' + why + ', trx ' + req.params.trxID + ', ' + ver_trx.amount_hive + ' ' + req.params.bchain);
	return refundAnswer;
}

// Take one copy from stock atomically after a HIVE-paid delivery (a product with no count is not
// limited). The HIVE is paid and the gadget delivered, so a buy that raced past the last one is
// logged for a manual check rather than undone.
async function takeHiveStock(product, req) {
	try {
		const reserved = await gadgetRules.reserveStock(db, product, 1);
		if (!reserved.ok) console.log('!!! gadget HIVE buy OVERSOLD ' + product.name + ' for ' + req.params.user + ' trx ' + req.params.trxID + ' (check stock by hand)');
	} catch (err) {
		console.log('!!! gadget HIVE buy: stock not updated for ' + product.name + ' (' + req.params.user + ') - ' + (err && err.message));
	}
}

// Delivery of a paid HIVE order, resumable after a failure part-way (hive_order_delivery.js).
const hiveDelivery = hiveOrderDelivery.createHiveOrderDelivery({
	getDb: () => db,
	ObjectId,
	grabProductInfo,
	grabUserTokens: grabUserTokensFunc,
	minTicketTokens: () => config.minUserTokensGadgetTicket,
	afitHivePrice: () => exchangeAfitPrice.afitHiveLastPrice,
	grantBadge: (user, product) => gadgetExtras.grantPurchaseBadge(db, user, product, badges),
	takeStock: (product, order) => takeHiveStock(product, { params: { user: order.user, trxID: order.trxID } }),
	notifyTicket: (user, product) => utils.sendNotification(db, user, 'actifit', 'ticket_collected', 'ticket', 'You collected a ticket for purchasing gadget "' + product.name + ' - L'+ product.level + '" to enter Actifit Gadget Prize Draw!', 'https://actifit.io/'+user),
	isAgeFlagged: (user) => ageFlaggedSafe(user),
	isBanned: async (user) => { const ban = await banCheck.status(user); return ban === null ? null : ban.banned; },
	claimRecoveryOn: () => hiveOrderDelivery.claimRecoveryEnabled(config),
});

// A retry of a trx whose order was recorded but not fully delivered: deliver the rest.
async function resumeHiveOrder(req, order) {
	const out = await hiveDelivery.resume(order);
	if (out && out.refusal === 'age_lookup_failed') return retryableHiveRefusal(req, AGE_LOOKUP_FAILED);
	if (out && out.refusal === 'ban_lookup_failed') return retryableHiveRefusal(req, BAN_LOOKUP_FAILED);
	if (out && out.refusal === 'banned') return ({ ...GADGET_BAN_REFUSAL, 'error': GADGET_BAN_REFUSAL.error + '. Your HIVE payment will be refunded: contact support if it has not arrived.', 'refund_pending': true });
	if (out && out.refusal === 'age_flagged') return ({ ...HIVE_AGE_REFUSAL, 'error': HIVE_AGE_REFUSAL.error + '. Your HIVE payment will be refunded: contact support if it has not arrived.', 'refund_pending': true });
	return out;
}

// The Keychain routes' check of the trx on chain. A trx that is already stored ("trx already
// exists") goes on to the buy too: that is a retry of an order whose delivery stopped, or a call
// someone else made first with this trx. The buy itself checks payer, memo and amount, and claims
// the trx once.
function hiveTrxReady(conf_trx) {
	return !!conf_trx && (!conf_trx.error || conf_trx.error === 'trx already exists');
}

// Completes paid HIVE orders left pending that no client retried. One server; a lease keeps it
// apart from a retry. Set hive_order_sweep_enabled: false to stop it.
if (process.env.BOT_THREAD == 'SECOND_API' && !(config.hive_order_sweep_enabled === false || config.hive_order_sweep_enabled === 'false')){
	setInterval(() => {
		if (!dbConnection.isReady()) return;
		hiveDelivery.sweep().catch((e) => console.log('gadget HIVE buy sweep failed: ' + (e && e.message)));
	}, 5 * 60 * 1000);
}

// One gadget purchase at a time per buyer, AFIT or HIVE: the per-user limits (max_per_user,
// requirements) are checked and the order delivered under this lock, so two orders sent together
// cannot both pass the check. The AFIT path takes it inside the AFIT lock; the HIVE path takes no
// AFIT lock, so the two can never wait on each other. A request that cannot get it in time (or
// finds too many others already waiting) answers before its payment is used, so it can be retried.
// Returns {busy: true} or {value: <what fn returned>}.
const GADGET_BUY_LOCK = 'gadget-buy';
const MAX_GADGET_BUY_WAITERS = 3;
// a purchase that runs long renews its lock, so it is never taken over as stale mid-delivery;
// renewal stops after GADGET_BUY_LOCK_MAX_RENEW_MS, so a purchase that hangs cannot keep the
// buyer locked out (the lock then goes stale LOCK_STALE_MS later, as without renewal)
const GADGET_BUY_LOCK_RENEW_MS = 30 * 1000;
const GADGET_BUY_LOCK_MAX_RENEW_MS = 5 * 60 * 1000;
const gadgetBuyWaiters = new Map();
const HIVE_BUY_BUSY = { 'error': 'Another purchase of yours is still being processed. Please try again in a moment.', 'reason': 'busy', 'retryable': true };
async function withGadgetBuyLock(user, fn) {
	const key = String(user).toLowerCase();
	const waiting = gadgetBuyWaiters.get(key) || 0;
	if (waiting >= MAX_GADGET_BUY_WAITERS) return { busy: true };
	gadgetBuyWaiters.set(key, waiting + 1);
	let lock = null;
	try {
		lock = await acquireUserLock(GADGET_BUY_LOCK, key, Number(config.hive_buy_lock_wait_ms) || 15000);
	} catch (err) {
		console.log('gadget buy lock: could not be taken for ' + key + ' - ' + (err && err.message ? err.message : err));
	} finally {
		const left = (gadgetBuyWaiters.get(key) || 1) - 1;
		if (left > 0) gadgetBuyWaiters.set(key, left);
		else gadgetBuyWaiters.delete(key);
	}
	if (!lock) return { busy: true };
	const takenAt = Date.now();
	const renewing = setInterval(() => {
		if (Date.now() - takenAt >= GADGET_BUY_LOCK_MAX_RENEW_MS) return clearInterval(renewing);
		lock.renew();
	}, GADGET_BUY_LOCK_RENEW_MS);
	if (renewing && renewing.unref) renewing.unref();
	try {
		return { value: await fn() };
	} finally {
		clearInterval(renewing);
		await lock.release();
	}
}

// Before a HIVE order takes the buyer's lock: its trx must be a stored transfer from this buyer
// to the gadget account for these gadgets, not already used by a finished order, so calls naming
// someone else's account (or replaying one of their public trx ids) cannot hold up that account's
// orders. A pending order still goes on, so a retry resumes it. Read only: the buy itself checks
// the amount and claims the trx. Answers true, false, or 'used'.
async function hivePaymentFromBuyer(req) {
	const row = await db.collection('verified_tx').findOne({ tx_id: req.params.trxID, chain: 'HIVE' });
	const op = row && row.tx && Array.isArray(row.tx.operations) ? row.tx.operations[0] : null;
	if (!(Array.isArray(op) && op[0] === 'transfer' && !!op[1]
		&& op[1].from === req.params.user && op[1].to === config.gadget_buy_account
		&& op[1].memo === 'buy-gadget:' + (req.params.gadget || req.params.gadgets))) return false;
	const orders = await db.collection('gadget_transactions_hive').find({ trxID: req.params.trxID }).toArray();
	return orders.length === 0 || hiveOrderDelivery.pendingOrder(orders) ? true : 'used';
}

// HIVE trx ids being handled in this process: a trx holds at most one place (waiting or running),
// so replaying one stored payment cannot fill the buyer's waiter slots.
const hiveTrxInFlight = new Set();

// More items than any real cart (the largest seen: 49), so a call cannot make one order cost
// hundreds of product lookups while it holds the buyer's locks. A HIVE order is already paid:
// its cap is above what a transfer memo can name (about 81 ids), so no paid order is refused.
const MAX_AFIT_GADGETS_PER_ORDER = 60;
const MAX_HIVE_GADGETS_PER_ORDER = 100;
const tooManyGadgets = (list, max) => String(list).split('-').length > max;
const tooManyGadgetsError = (max) => ({ 'error': 'Too many items in one order (at most ' + max + ')', 'reason': 'too_many_items' });

async function withHiveBuyLock(req, fn) {
	if (tooManyGadgets(req.params.gadget || req.params.gadgets, MAX_HIVE_GADGETS_PER_ORDER)) return tooManyGadgetsError(MAX_HIVE_GADGETS_PER_ORDER);
	let fromBuyer;
	try {
		fromBuyer = await hivePaymentFromBuyer(req);
	} catch (err) {
		console.log('gadget HIVE buy: payment lookup failed for trx ' + req.params.trxID + ' - ' + (err && err.message ? err.message : err));
		return HIVE_BUY_BUSY;
	}
	if (!fromBuyer) return ({status: 'error'});
	if (fromBuyer === 'used') return hiveOrderDelivery.ALREADY_VERIFIED;
	const trx = String(req.params.trxID);
	if (hiveTrxInFlight.has(trx)) return HIVE_BUY_BUSY;
	hiveTrxInFlight.add(trx);
	try {
		const locked = await withGadgetBuyLock(req.params.user, fn);
		if (locked.busy) {
			console.log('gadget HIVE buy busy for ' + req.params.user + ', trx ' + trx + ' (not used: retry)');
			return HIVE_BUY_BUSY;
		}
		return locked.value;
	} finally {
		hiveTrxInFlight.delete(trx);
	}
}

function performBuyHiveTrx(req){
	return withHiveBuyLock(req, () => performBuyHiveTrxLocked(req));
}

async function performBuyHiveTrxLocked(req){
	
	let user = req.params.user;
	let product_id = req.params.gadget;
	
	//fetch product info
	let product = await grabProductInfo (product_id);
	if (!product){
		return ({'error': 'Product not found'});
		
	}
	//check if query has already been verified
	let matchingEntries = await db.collection('gadget_transactions_hive').find(
		{
			trxID: req.params.trxID
		}).toArray();
	
	const pendingEntry = hiveOrderDelivery.pendingOrder(matchingEntries);
	if (pendingEntry) return await resumeHiveOrder(req, pendingEntry);
	if (Array.isArray(matchingEntries) && matchingEntries.length > 0){
		return ({'error': 'Transaction already verified'});
		
	}
	// the same purchase rules as an AFIT buy (sale window, stock, max_per_user, requirements)
	const refusal = await hiveOrderRefusal(user, [product]);
	if (refusal && refusal.reason === 'requirements_unavailable') return retryableHiveRefusal(req, refusal);
	const ageFlag = await ageFlaggedSafe(user);
	if (ageFlag === null) return retryableHiveRefusal(req, AGE_LOOKUP_FAILED);
	
	let price_options = product.price;
	let price_options_count = price_options.length;
	let item_price = 0;
	let item_price_afit = 0;
	let item_currency = req.params.bchain;
	let actifit_percent_cut = 10;
	let item_price_alt = 0;
	for (let i=0; i < price_options_count; i++){
		let entry = price_options[i];
		//calculate HIVE price
		item_price_afit = entry.price;
		item_price = entry.price * exchangeAfitPrice.afitHiveLastPrice;
		//alternate price to match if at a time where AFIT price changes
		item_price_alt = entry.price * priorExchangeAfitHivePrice;
		item_currency = entry.currency;
		actifit_percent_cut = entry.actifit_percent_cut;
	}
	
	//round down number
	console.log('Before rounding');
	console.log(item_price);
	item_price = (Math.floor(item_price * 1000) - 1) / 1000;
	console.log('After rounding');
	console.log(item_price);
	
	//ensure proper transaction
	let ver_trx = await utils.verifyGadgetPayTransaction(req.params.user, req.params.gadget, item_price, item_price_alt, 'buy-gadget', req.params.trxID, req.params.bchain, db);
	if (!ver_trx || !ver_trx.success){
		return refusal ? unverifiedRefusal(refusal) : ({status: 'error'});
		
	}
	if (refusal) return await refuseHiveOrder(req, refusal, ver_trx, [String(product._id)]);
	if (ageFlag) return await refuseHiveOrder(req, HIVE_AGE_REFUSAL, ver_trx, [String(product._id)], 'ineligible');
	
	
	product.provider = 'actifit';
	
	//perform transaction
	let productBuyTrans = {
		user: user,
		reward_activity: 'Buy Product',
		buyer: user,
		seller: product.provider,
		product_id: product_id,
		product_type: product.type,
		product_name: product.name,
		product_level: product.level,
		product_price_afit: item_price_afit,
		product_price_hive: item_price,
		hive_paid: ver_trx.amount_hive,
		currency: req.params.bchain,
		//blockNo: req.params.blockNo,
		trxID: req.params.trxID,
		bchain: req.params.bchain,
		note: 'Bought Product '+product.name+ ' Level '+product.level,
		date: new Date(),
		...hiveDelivery.newOrderFields(req.params.trxID, [product_id], [{ afit: item_price_afit, hive: item_price }]),
	}
	console.log(productBuyTrans);
	// recorded once per trx, then tickets, the gadget, its badge and stock; a retry of this trx
	// resumes a delivery that stopped
	return await hiveDelivery.recordAndDeliver(productBuyTrans);
}

/* end point for tracking gadget buy orders with HIVE via keychain*/

app.get('/buyGadgetHiveKeychain/:user/:gadget/:trxID/:bchain', async function (req, res) {
	
	let conf_trx = await utils.findVerifyTrx(req, db);
	if (!hiveTrxReady(conf_trx)){
		res.send({status: 'error'});
		return;
	}
	
	let outc = await performBuyHiveTrx(req);
	res.send(outc)
});


/* end point for tracking gadget buy orders with HIVE*/
app.get('/buyGadgetHive/:user/:gadget/:blockNo/:trxID/:bchain', async function (req, res) {
	
	let outc = await performBuyHiveTrx(req);
	res.send(outc)
});

// The apps released so far send no session here, so one is optional: see notif_tokens.js. An expired or
// replaced session counts as none (req.user stays unset). A valid one must be of the same account.
const notifTokenRateLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false, keyGenerator: clientIpKey });
const sessionIfSent = (req, res, next) => {
	if (!req.headers['x-acti-token'] && !req.headers['authorization']) return next();
	req.sessionOptional = true;
	checkHdrs(req, res, next);
};
app.post('/registerUserNotification', notifTokenRateLimit, sessionIfSent, async function(req,res){
	const entry = notifTokens.cleanRegistration(req.body, utils.isValidHiveAccountName);
	if (!entry || (req.user && req.user._id !== entry.user)) return res.send({error: 'error'});
	try {
		await notifTokens.register(db, entry, { proven: !!req.user });
		res.send({ status: 'success' });
	} catch (err) {
		console.error("Notification Token Error:", err && err.message);
		res.status(500).send({ error: 'error' });
	}
});


app.get('/mintProducts', wrongSecretLimit((req) => req.query.secret, () => config.prodMintSecret), async function(req,res){
	// constant-time, fail-closed (see adminSecretOk)
	if (!adminSecretOk(req.query.secret, config.prodMintSecret)){
		res.send({error: 'error'});
	}else{
		let minAmount = 0;
		let mintedAmount = 50;
		if (req.query.minAmount){
			minAmount = parseInt(req.query.minAmount);
		}
		console.log('minAmount:'+minAmount);
		if (req.query.mintedAmount){
			mintedAmount = parseInt(req.query.mintedAmount);
		}
		console.log('mintedAmount:'+mintedAmount);
		//find products with min amount
		let trans = await db.collection('products').updateMany(
			{
				type: 'ingame',
				count: {
					$lte: minAmount
				}
			},
			{
				$inc: { count: mintedAmount }
			}
		);
		console.log(trans);
		res.send({status: trans});
	}
});

/* end point for checking all products bought */
/* end point for user transactions display (per user or general actifit token transactions, limited by 1000) */
app.get('/realProductsBought/', checkHdrs, keyRotationGate, async function (req, res) {
	//if this is user querying different user, bail out
	if (req.query && req.query.user && req.query.buyer){
		if (req.query.user != req.query.buyer){
			res.send({'error': 'Account does not have proper privileges'});
			return;
		}
	}
	
	let hasAccess = await isModerator(req.query.user);
	if (!hasAccess){
		res.send({'error': 'Account does not have proper privileges'});
		return;
	}
	let query = {};
	var transactions;
	if(req.query.buyer){
		query = {user: req.query.buyer}
		transactions = await db.collection('products_bought').find(query).sort({date: -1}).limit(1000).toArray();
	}else{
		//only limit returned transactions in case this is a general query
		transactions = await db.collection('products_bought').find(query).sort({date: -1}).limit(1000).toArray();
	}
	let output = '';
	if (req.query.pretty){
		output = '#|User | Gadget| Gadget Name| quantity| color | Status | afit_paid | hive_paid | buyer_name | buyer_phone | buyer_address | buyer_address2 | buyer_country | buyer_state | buyer_city | buyer_zip | date_bought | last_updated | note|<br/>';
		output += '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|<br/>';
		for(var i = 0; i < transactions.length; i++) {
			let trx = transactions[i];
			output += (i+1) + '|';
			output += '@'+trx.user + '|';
			output += trx.gadget + '|';
			output += trx.gadget_name + '|';
			output += trx.quantity + '|';
			output += trx.color + '|';
			output += trx.status + '|';
			output += trx.afit_paid + ' AFIT|';
			output += trx.hive_paid + ' HIVE|';
			output += trx.buyer_name + '|';
			output += trx.buyer_phone + '|';
			output += trx.buyer_address + '|';
			output += trx.buyer_address2 + '|';
			output += trx.buyer_country + '|';
			output += trx.buyer_state + '|';
			output += trx.buyer_city + '|';
			output += trx.buyer_zip + '|';
			output += trx.date_bought + '|';
			output += trx.last_updated + '|';
			output += trx.note + '|';
			output += '<br/>';
		}
	}else{
		output = transactions;
	}
    res.send(output);
});

/* end point for purchasing real products */
app.post('/purchaseRealProduct/', checkHdrs, keyRotationGate, async function (req, res) {
	return securityDisabled(res, '/purchaseRealProduct');
	// one AFIT operation per user at a time (see withAfitLock); an exception answers
	// {error} instead of escaping the async handler
	try {
		const locked = await withAfitLock(req.user._id, () => purchaseRealProduct(req, res));
		if (locked.busy) res.send({'error': AFIT_BUSY_ERROR});
	} catch (err) {
		console.log('purchaseRealProduct failed - ' + (err && err.message ? err.message : err));
		if (!res.headersSent) res.send({'error': 'Error performing buy action'});
	}
});

async function purchaseRealProduct(req, res){
	if (!req.query.user){
		res.send({'error': 'User not found'});
		return;
	}
	let user = req.query.user;
	let product_id = req.body.product_id;
	let product = await grabProductInfo (product_id);
	if (!product){
		res.send({'error': 'Product not found'});
		return;
	}
	
	let user_info = await grabUserTokensFunc (user);
	let cur_user_token_count = parseFloat(user_info.tokens);
	
	//posting
	const receivedPlaintext = decrypt(req.ppkey);
	
	//set HIVE as default
	let bchain = 'HIVE';
	
	req.query.userKey = receivedPlaintext;
	
	console.log(product);
	
	//make sure proper data sent
	if (!req.body.buyer_name || !req.body.buyer_phone || !req.body.buyer_address ||
		!req.body.buyer_country || !req.body.buyer_state || !req.body.buyer_city || !req.body.buyer_zip){
			res.send({'error': 'Missing data'});
			return;
		}
	let sent_afit_cost = req.body.afit_amount;
	let sent_hive_cost = req.body.hive_amount;
	let order_quantity = req.body.order_quantity;
	let item_color = req.body.color_choice;
	
	let price_options = product.price;
	let price_options_count = price_options.length;
	for (let i=0; i < price_options_count; i++){
		let entry = price_options[i];
		console.log(entry);
		if (entry.currency == 'USD'){
			//USD price
			let item_usd_price = entry.price * order_quantity;
			console.log('item price'+item_usd_price);
			//give 1% flexibility on price change
			item_usd_price = item_usd_price * 0.99;
			console.log('flexible item price'+item_usd_price);
			console.log('exchangeAfitPrice');
			console.log(exchangeAfitPrice);
			//verify proper amount to be paid
			let afit_cost = item_usd_price * entry.percent_afit / 100 / exchangeAfitPrice.afitHiveLastUsdPrice ;
			afit_cost = Number(afit_cost.toFixed(2));
			
			
	
			if (cur_user_token_count < afit_cost){
				res.send({'error': 'Not enough balance'});
				return;
			}
			
			//HIVE price per USD
			let calcHiveUsdPrice = exchangeAfitPrice.afitHiveLastUsdPrice / exchangeAfitPrice.afitHiveLastPrice;
			console.log('HIVE price:'+calcHiveUsdPrice);
			
			let hive_cost = item_usd_price * entry.percent_hive / 100 / calcHiveUsdPrice ;
			hive_cost = Number(hive_cost.toFixed(2));
			console.log('HIVE extra cost:'+hive_cost);
			
			console.log('AFIT cost found:'+afit_cost+' v/s sent:'+sent_afit_cost + ' AFIT');
			console.log('HIVE cost found:'+hive_cost+' v/s sent:'+sent_hive_cost + ' HIVE');
			
			if (sent_afit_cost < afit_cost || sent_hive_cost < hive_cost){
				res.send({error: 'pricing may have changed, please refresh page and try again'});
				return;
			}
			
			product.provider = 'actifit';

			//perform transaction
			let productBuyTrans = {
				reward_activity: 'Buy Real Product',
				buyer: user,
				seller: product.provider,
				product_id: product_id,
				product_name: product.name,
				product_price: sent_afit_cost,
				order_quantity: order_quantity,
				item_color: item_color,
				note: 'Bought Real Product '+product.name,
				date: new Date(),
			}
			// Take the AFIT BEFORE the HIVE payment is broadcast, atomically (only while the
			// balance still covers it), and give it back if the payment fails. It used to be
			// deducted afterwards with a read-check-replaceOne, so concurrent buys could both
			// pass the check and the balance could go negative.
			const debit = await afitBalance.debitAfit(db, user, sent_afit_cost, { ledgerRow: productBuyTrans, context: 'purchase-real-product' });
			if (!debit.ok){
				res.send({'error': debit.reason === 'ledger_failed' ? 'Error performing buy action. DB storing issue' : 'Not enough balance'});
				return;
			}

			let outcome;
			try{
				outcome = await utils.purchaseRealProd(req);
			}catch(err){
				outcome = {error: 'transaction error'};
			}
			if (outcome.error){
				await afitBalance.undoDebit(db, user, debit, 'purchase-real-product');
				res.send({error: outcome.error});
				return;
			}else if(!outcome.tx || !outcome.tx.ref_block_num || !outcome.tx.id || !outcome.tx.trx_num){
				await afitBalance.undoDebit(db, user, debit, 'purchase-real-product');
				res.send({error: (outcome.tx?outcome.tx.error:'transaction error')});
				return;
			}
			
			//store into user_gadgets table as well
			let userGadgetTrans = {
				user: user,
				gadget: new ObjectId(product_id),
				gadget_name: product.name,
				quantity: order_quantity,
				color: item_color,
				status: "placed",
				afit_paid: sent_afit_cost,
				hive_paid: sent_hive_cost,
				buyer_name: req.body.buyer_name,
				buyer_phone: req.body.buyer_phone,
				buyer_address: req.body.buyer_address,
				buyer_address2: req.body.buyer_address2,
				buyer_country: req.body.buyer_country,
				buyer_state: req.body.buyer_state, 
				buyer_city: req.body.buyer_city,
				buyer_zip: req.body.buyer_zip,
				date_bought: new Date(),
				last_updated: new Date(),
				note: 'Bought Product '+product.name+ ' x '+order_quantity,
			}
			try{
				console.log(userGadgetTrans);
				let transaction = await db.collection('products_bought').insertOne(userGadgetTrans);
				console.log('success inserting post data');
			}catch(err){
				// the HIVE payment is on chain and the AFIT is (correctly) charged: only the order
				// record is missing, which needs a manual fix rather than a refund
				console.log('purchaseRealProduct: ORDER NOT RECORDED (manual fix needed) for ' + user + ' tx ' + (outcome.tx && outcome.tx.id) + ' - ' + (err && err.message));
				res.send({'error': 'Error performing buy action. DB storing issue'});
				return;
			}
			// 1. Decrease product available count (atomically; never below 0)
			await decrementProductCount(product._id, parseInt(order_quantity));

			let new_token_count = debit.balance;
			console.log('new_token_count:' + new_token_count);
			
			//send notification to user
			utils.sendNotification(db, user, 'actifit', 'real_product_buy', 'market', 'You successfully bought product "' + product.name + '"', 'https://actifit.io/market');
			
		
			
			res.send({status: 'success', trx: outcome.tx, tokens: new_token_count});
			
			//also notify actifit management
			for (let iter=0;iter<config.management.length;iter++){
				utils.sendNotification(db, config.management[iter], 'actifit', 'real_product_buy', 'management', 'User '+user+' successfully bought product "' + product.name+'"', 'https://actifit.io/mods-access/');
			}
		}else{
			res.send({error: 'not supported'});
			return;
		}
	}
}


function performMultiBuyHiveTrx(req){
	return withHiveBuyLock(req, () => performMultiBuyHiveTrxLocked(req));
}

async function performMultiBuyHiveTrxLocked(req){
	let user = req.params.user;
	let product_ids = req.params.gadgets.split('-');
	
	let products_tot_price_afit = 0;
	let products_tot_hive_price = 0;
	let products_tot_hive_price_alt = 0;
	const orderProducts = [];
	const ticketPrices = [];
	for (let i=0;i<product_ids.length;i++){
		//fetch product info
		let product = await grabProductInfo (product_ids[i]);
		if (!product){
			return ({'error': 'Product not found'});
		}
		orderProducts.push(product);
		let price_options = product.price;
		let price_options_count = price_options.length;
		let item_price = 0;
		let item_price_afit = 0;
		let item_currency = req.params.bchain;
		let item_price_alt = 0;
		for (let i=0; i < price_options_count; i++){
			let entry = price_options[i];
			//calculate HIVE price
			item_price_afit = entry.price;
			item_price = entry.price * exchangeAfitPrice.afitHiveLastPrice;
			//alternate price to match if at a time where AFIT price changes
			item_price_alt = entry.price * priorExchangeAfitHivePrice;
			item_currency = entry.currency;
			//total price
			products_tot_price_afit += product.price;
			products_tot_hive_price += item_price;
			products_tot_hive_price_alt += item_price_alt;
			
		}
		ticketPrices.push({ afit: item_price_afit, hive: item_price });
		
	}
	
	//check if query has already been verified
	let matchingEntries = await db.collection('gadget_transactions_hive').find(
		{
			trxID: req.params.trxID
		}).toArray();
	
	const pendingEntry = hiveOrderDelivery.pendingOrder(matchingEntries);
	if (pendingEntry) return await resumeHiveOrder(req, pendingEntry);
	if (Array.isArray(matchingEntries) && matchingEntries.length > 0){
		return ({'error': 'Transaction already verified'});
		;
	}
	// the same purchase rules as an AFIT buy, for the whole order
	const refusal = await hiveOrderRefusal(user, orderProducts);
	if (refusal && refusal.reason === 'requirements_unavailable') return retryableHiveRefusal(req, refusal);
	const ageFlag = await ageFlaggedSafe(user);
	if (ageFlag === null) return retryableHiveRefusal(req, AGE_LOOKUP_FAILED);
	
	
	//round down number
	console.log('Before rounding');
	console.log(products_tot_hive_price);
	products_tot_hive_price = (Math.floor(products_tot_hive_price * 1000) - 1) / 1000;
	console.log('After rounding');
	console.log(products_tot_hive_price);
	
	//ensure proper transaction
	let ver_trx = await utils.verifyGadgetPayTransaction(req.params.user, req.params.gadgets, products_tot_hive_price, products_tot_hive_price_alt, 'buy-gadget', req.params.trxID, req.params.bchain, db);
	if (!ver_trx || !ver_trx.success){
		console.log(ver_trx);
		return refusal ? unverifiedRefusal(refusal) : ({status: 'error'});
		;
	}
	
	
	if (refusal) return await refuseHiveOrder(req, refusal, ver_trx, product_ids);
	if (ageFlag) return await refuseHiveOrder(req, HIVE_AGE_REFUSAL, ver_trx, product_ids, 'ineligible');

	let provider = 'actifit';
	
	//perform transaction
	let productBuyTrans = {
		user: user,
		reward_activity: 'Buy Product',
		buyer: user,
		seller: provider,
		product_ids: product_ids,
		product_price_afit: products_tot_price_afit,
		product_price_hive_tot: products_tot_hive_price,
		hive_paid: ver_trx.amount_hive,
		currency: req.params.bchain,
		blockNo: req.params.blockNo,
		trxID: req.params.trxID,
		bchain: req.params.bchain,
		note: 'Bought Products '+req.params.gadgets,
		date: new Date(),
		...hiveDelivery.newOrderFields(req.params.trxID, product_ids, ticketPrices),
	}
	console.log(productBuyTrans);
	// recorded once per trx, then tickets, gadgets, badges and stock; a retry of this trx resumes
	// a delivery that stopped
	return await hiveDelivery.recordAndDeliver(productBuyTrans);
}

/* end point for tracking multi-gadget buy orders via keychain*/
app.get('/buyMultiGadgetHiveKeychain/:user/:gadgets/:trxID/:bchain', async function (req, res) {
	let conf_trx = await utils.findVerifyTrx(req, db);
	if (!hiveTrxReady(conf_trx)){
		res.send({status: 'error'});
		return;
	}	
	let outc = await performMultiBuyHiveTrx(req);
	res.send(outc);	
});
/* end point for tracking multi-gadget buy orders */
app.get('/buyMultiGadgetHive/:user/:gadgets/:blockNo/:trxID/:bchain', async function (req, res) {
	let outc = await performMultiBuyHiveTrx(req);
	res.send(outc);
	
});

//end point for returning latest cycle
app.get("/recentGadgetBuyPrizeCycle", async function(req, res){
	let drawData = await utils.grabLastDrawData(db);
	res.send(drawData);
});

//end point for fetching all current active entry tickets
app.get('/activeGadgetBuyTickets/', async function (req, res) {
	let entries = await utils.getGadgetBuyTickets(db);
	res.send(entries);
	
});


//end point for fetching a user's active buy gadget tickets during draw period
app.get('/userActiveGadgetBuyTicketsByUser/', async function (req, res) {
	//fetch last draw date, and start counting tickets since
	let drawData = await utils.grabLastDrawData(db);
	
	let startDate = moment(drawData.drawDate).format('YYYY-MM-DD');
	
	
	console.log("startDate:"+startDate);//+" endDate:"+endDate);
	
	let result = await db.collection('gadget_buy_tickets').aggregate([
		{$match: 
			{
				date: {
					$gte: new Date(startDate),
					//$lte: new Date(startDate)
				},
			},
		},
		{$group:
			{
			   _id: '$user',
			   tickets_collected: { $sum: "$count" },
			   /*entries: { $sum: 1 }*/
			}
		}
	   ]).toArray();
	let ticketCount = 0;
	for (let i=0;i<result.length;i++){
		ticketCount += result[i].tickets_collected;
	}
	res.send({"userCount": result.length, "ticketCount": ticketCount, "result": result});
	
});

//end point for fetching a user's active buy gadget tickets during draw period
app.get('/userActiveGadgetBuyTickets/:user', async function (req, res) {
	//fetch last draw date, and start counting tickets since
	let drawData = await utils.grabLastDrawData(db);
	
	let startDate = moment(drawData.drawDate).format('YYYY-MM-DD');
	
	//let endDate = moment(moment(startDate).utc().subtract(config.contestBuyLen, 'days').toDate()).format('YYYY-MM-DD');
	
	console.log("startDate:"+startDate);//+" endDate:"+endDate);
	
	let result = await db.collection('gadget_buy_tickets').aggregate([
		{$match: 
			{
				user: req.params.user,
				date: {
					$gte: new Date(startDate),
					//$lte: new Date(startDate)
				},
			},
		},
		{$group:
			{
			   _id: null,
			   tickets_collected: { $sum: "$count" },
			   entries: { $sum: 1 }
			}
		}
	   ]).toArray();

	res.send(result);
	
});

/* ---- In-game gadget and workout purchases (paid in off-chain AFIT) ----
 * Order of work, per purchase:
 *   1. take the shared per-user AFIT lock (withAfitLock), so two purchases by one user
 *      and the balance rebuild never interleave;
 *   2. verify (and claim) the user's on-chain buy transaction;
 *   3. look up and validate EVERY product and price the whole order;
 *   4. take the total AFIT in ONE conditional update (afitBalance.debitAfit), which only
 *      succeeds while the stored balance still covers it;
 *   5. deliver each item (ledger row + user_gadgets row); anything not delivered is given
 *      back, so a user is never charged for a gadget they did not get.
 * The old code checked the balance, wrote the ledger row and user_gadgets row, and only
 * then wrote the balance back with a read-check-replaceOne: concurrent buys could all pass
 * the check against the same balance, and a product without `benefits` threw after the
 * user had been charged - inside an async handler with no catch, which ended the process.
 */

// The AFIT price of an in-game gadget: the loop keeps the price of the LAST price option.
// TODO(product): the last option is charged as AFIT whatever its `currency` says. Pricing
// is a product decision, so that behaviour is deliberately left unchanged here.
function gadgetAfitPrice(product) {
	let item_price = null;
	const price_options = Array.isArray(product.price) ? product.price : [];
	for (let i = 0; i < price_options.length; i++) {
		const entry = price_options[i];
		item_price = entry ? entry.price : null;
	}
	// a missing, zero, negative or non-numeric price is refused: a negative price used to
	// be recorded as token_count: -(-x), i.e. it credited the buyer
	return afitBalance.positiveAmount(item_price);
}

// Why this product cannot be delivered as an in-game gadget, or null when it can. Checked
// BEFORE any AFIT is taken.
// Product types in use (swagger Product.type enum, market/restock code): 'ingame' (gadgets),
// 'ebook' and 'real'. Only the two known non-gadget types are refused; any other unexpected
// type is logged but allowed, so a live gadget with an unusual type never becomes unbuyable.
const NON_GADGET_PRODUCT_TYPES = ['ebook', 'real'];
function gadgetDeliveryError(product) {
	if (!product) return 'Product not found';
	if (NON_GADGET_PRODUCT_TYPES.includes(product.type)) return 'Product is not an in-game gadget';
	if (product.type !== 'ingame') console.log('gadget buy: product ' + product._id + ' has unexpected type ' + JSON.stringify(product.type) + ' (allowed)');
	if (!product.benefits || typeof product.benefits !== 'object' || !Number.isFinite(parseInt(product.benefits.time_span))) {
		return 'Product cannot be bought: it has no valid benefits';
	}
	return null;
}

// Lower a product's stock atomically and never below 0. The old read-modify-replaceOne of
// the whole product document lost concurrent updates. Never throws.
async function decrementProductCount(productId, qty) {
	const n = Number.isInteger(qty) && qty > 0 ? qty : 1;
	try {
		const r = await db.collection('products').updateOne({ _id: productId, count: { $gte: n } }, { $inc: { count: -n } });
		if (!r || r.matchedCount !== 1) {
			// fewer than n left: same floor at 0 as before
			await db.collection('products').updateOne({ _id: productId, count: { $lt: n } }, { $set: { count: 0 } });
		}
	} catch (err) {
		console.error('Inventory Update Error:', err);
	}
}

// Lock + exception guard shared by the gadget and workout purchase entry points: an
// exception answers {error} instead of escaping into the async route handler.
async function runAfitPurchase(user, label, fn) {
	if (typeof user !== 'string' || !user) return ({'error': 'User not found'});
	try {
		const locked = await withAfitLock(user, fn);
		if (locked.busy) return ({'error': AFIT_BUSY_ERROR});
		return locked.value;
	} catch (err) {
		console.log(label + ' failed for ' + user + ' - ' + (err && err.message ? err.message : err));
		return ({'error': 'Error performing buy action'});
	}
}

// Write one gadget's ledger row and user_gadgets row (its AFIT is already taken). Returns
// true when delivered; on failure nothing of it is left behind and the caller refunds it
// (and gives its reserved stock back). Never throws. The user_gadgets row is the commit
// point: once it is written the gadget is delivered.
async function deliverGadget(user, item) {
	let ledgerRow, userGadgetTrans;
	try {
		({ ledgerRow, userGadgetTrans } = gadgetDeliveryDocs(user, item));
	} catch (err) {
		console.log('gadget buy: could not prepare delivery for ' + user + ' - ' + (err && err.message));
		return false;
	}
	let ledgerId;
	try {
		ledgerId = (await db.collection('token_transactions').insertOne(ledgerRow)).insertedId;
	} catch (err) {
		console.log('gadget buy: ledger write failed for ' + user + ' - ' + (err && err.message));
		return false;
	}
	try {
		await db.collection('user_gadgets').insertOne(userGadgetTrans);
	} catch (err) {
		console.log('gadget buy: user_gadgets write failed for ' + user + ' - ' + (err && err.message));
		try {
			await db.collection('token_transactions').deleteOne({ _id: ledgerId });
		} catch (e) {
			// this orphan row would charge the user at the next daily rebuild
			console.log('gadget buy: LEDGER ROW NOT REMOVED (manual fix needed) for ' + user + ' token_transactions _id ' + ledgerId + ' - ' + (e && e.message));
		}
		return false;
	}
	// delivered (its stock was reserved before the AFIT was taken)
	return true;
}

// The ledger row and user_gadgets row for one gadget. Built before anything is written, so a
// bad field cannot throw between the two writes. Throws on a product it cannot describe.
function gadgetDeliveryDocs(user, item) {
	const product = item.product;
	const ledgerRow = {
		user: user,
		reward_activity: 'Buy Product',
		buyer: user,
		seller: 'actifit',
		product_id: item.product_id,
		product_type: product.type,
		product_name: product.name,
		product_level: product.level,
		product_price: item.item_price,
		token_count: -item.item_price,
		note: 'Bought Product '+product.name+ ' Level '+product.level,
		date: new Date(),
	};
	const userGadgetTrans = {
		user: user,
		gadget: new ObjectId(item.product_id),
		product_type: product.type,
		gadget_name: product.name,
		gadget_level: product.level,
		status: "bought",
		span: parseInt(product.benefits.time_span),
		span_unit: product.benefits.time_unit,
		consumed: 0,
		posts_consumed: [],
		date_bought: new Date(),
		last_updated: new Date(),
		note: 'Bought Product '+product.name+ ' Level '+product.level,
	};
	return { ledgerRow, userGadgetTrans };
}

// Validate and price every product and check the balance (non-binding) BEFORE the user's
// signed transaction is verified - verifying claims it, so a refused buy must not burn it -
// then verify, take the total once, deliver each item, and give back whatever was not
// delivered. verifyTx() resolves truthy when the transaction is valid; verifyFailed is the
// response when it is not. Returns the route's response object.
// AFIT gadget buys run under the AFIT lock (runAfitPurchase) and, inside it, the gadget buy lock
// shared with HIVE orders, so an AFIT and a HIVE order sent together cannot both pass max_per_user.
async function buyGadgets(user, product_id_list, verifyTx, verifyFailed) {
	const locked = await withGadgetBuyLock(user, () => buyGadgetsLocked(user, product_id_list, verifyTx, verifyFailed));
	return locked.busy ? ({'error': HIVE_BUY_BUSY.error}) : locked.value;
}

async function buyGadgetsLocked(user, product_id_list, verifyTx, verifyFailed) {
	const items = [];
	const products = new Map(); // one lookup per distinct product, however often (or in whatever case) it is listed
	for (const product_id of product_id_list) {
		const key = String(product_id).toLowerCase();
		if (!products.has(key)) products.set(key, await grabProductInfo(product_id));
		const product = products.get(key);
		const invalid = gadgetDeliveryError(product);
		if (invalid) return ({'error': invalid});
		const item_price = gadgetAfitPrice(product);
		if (item_price === null) return ({'error': 'Product price is not valid'});
		items.push({ product_id: product_id, product: product, item_price: item_price });
	}
	if (items.length < 1) return ({'error': 'Product not found'});
	const total = items.reduce((sum, it) => sum + it.item_price, 0);

	// on sale, in stock, under the per-user limit and requirements met - checked here, not
	// only in the website/apps. One check per product, for the quantity in this order.
	const groups = gadgetOrderGroups(items);
	const deps = orderRuleDeps();
	for (const g of groups) {
		const verdict = await gadgetRules.purchaseCheck(db, user, g.product, g.qty, deps, Date.now());
		if (!verdict.ok) return ({'error': verdict.error, 'reason': verdict.reason, 'product_id': g.product_id});
	}
	const ban = await banCheck.status(user);
	if (ban === null) return BAN_LOOKUP_FAILED;
	if (ban.banned) return GADGET_BAN_REFUSAL;

	// non-binding: the debit below is the real check
	if ((await afitBalance.readBalance(db, user)) < total) return ({'error': 'Account does not have enough AFIT funds'});

	if (!(await verifyTx())) return verifyFailed;
	// age assurance (18+), after the transaction is verified, before any stock or AFIT is taken
	const ageFlag = await ageFlaggedSafe(user);
	if (ageFlag === null) return ({'error': 'Error performing buy action'});
	if (ageFlag) return ({'error': gadgetRules.ERRORS.inactive, 'reason': 'inactive'});

	// take the stock first (atomically, only while enough is left), then the AFIT. Taken
	// after the transaction is verified: if another buyer takes the last unit in between,
	// this one is told sold_out (rare: the stock was checked just before)
	const reserved = [];
	const releaseReserved = async (qtyOf) => {
		for (const r of reserved) await gadgetRules.releaseStock(db, r.product._id, qtyOf(r));
	};
	for (const g of groups) {
		let r;
		try {
			r = await gadgetRules.reserveStock(db, g.product, g.qty);
		} catch (err) {
			console.log('gadget buy: stock reservation failed for ' + user + ' - ' + (err && err.message ? err.message : err));
			await releaseReserved(x => x.reserved);
			return ({'error': 'Error performing buy action'});
		}
		if (!r.ok) {
			await releaseReserved(x => x.reserved);
			return ({'error': gadgetRules.ERRORS.sold_out, 'reason': 'sold_out', 'product_id': g.product_id});
		}
		reserved.push({ product: g.product, product_id: g.product_id, reserved: r.reserved });
	}

	let debit;
	try {
		debit = await afitBalance.debitAfit(db, user, total, { context: 'gadget-buy' });
	} catch (err) {
		console.log('gadget buy: AFIT debit failed for ' + user + ' - ' + (err && err.message ? err.message : err));
		await releaseReserved(x => x.reserved);
		return ({'error': 'Error performing buy action'});
	}
	if (!debit.ok) {
		await releaseReserved(x => x.reserved);
		return ({'error': 'Account does not have enough AFIT funds'});
	}

	// From here on, every error answer carries `delivered` (the ids already delivered, possibly
	// empty): the client drops those from its cart, so a retry does not buy them again.
	const delivered = [];
	// Give back the AFIT of every item not delivered - at most once, whichever path gets
	// here. Returns whether the refund went through.
	let refund = null;
	const refundUndelivered = async () => {
		if (refund) return refund.ok;
		const amount = items.slice(delivered.length).reduce((sum, it) => sum + it.item_price, 0);
		let ok = amount <= 0;
		if (!ok) {
			try { ok = (await afitBalance.restoreAfit(db, user, amount, 'gadget-buy')) === true; } catch (e) {
				console.log('gadget buy: refund threw for ' + user + ' - ' + (e && e.message));
			}
		}
		refund = { amount, ok };
		// the stock of every undelivered item goes back too
		const undelivered = items.slice(delivered.length);
		await releaseReserved(r => Math.min(r.reserved, undelivered.filter(it => String(it.product_id) === r.product_id).length));
		if (!ok) console.log('!!! gadget buy REFUND FAILED (manual fix needed) for ' + user + ': ' + amount + ' AFIT for ' + (items.length - delivered.length) + ' undelivered item(s); delivered [' + delivered.join(', ') + ']');
		return ok;
	};
	// the refund failed: do not tell the user it was given back
	const REFUND_PENDING = ' The AFIT for the items not delivered could not be returned yet; please contact support.';
	try {
		for (let i = 0; i < items.length; i++) {
			if (!(await deliverGadget(user, items[i]))) {
				// item i failed and nothing of it was left behind: refund it and everything after it
				const refunded = await refundUndelivered();
				console.log('!!! gadget buy PARTIALLY DELIVERED for ' + user + ': delivered [' + delivered.join(', ') + '], ' + (refunded ? 'refunded ' : 'NOT refunded ') + refund.amount + ' AFIT for ' + (items.length - i) + ' undelivered item(s)');
				const error = 'Error performing buy action. DB storing issue';
				return refunded ? ({'error': error, 'delivered': delivered}) : ({'error': error + '.' + REFUND_PENDING, 'delivered': delivered, 'refund_pending': true});
			}
			delivered.push(String(items[i].product_id));
			// a limited badge that comes with the gadget (never throws; a failure is logged)
			await gadgetExtras.grantPurchaseBadge(db, user, items[i].product, badges);
		}
	} catch (err) {
		// not expected (deliverGadget does not throw), but if anything does, the answer still
		// says what was delivered, and what was not is given back (once)
		console.log('!!! gadget buy FAILED after delivering [' + delivered.join(', ') + '] for ' + user + ' - ' + (err && err.message ? err.message : err));
		const refunded = await refundUndelivered();
		return refunded ? ({'error': 'Error performing buy action', 'delivered': delivered}) : ({'error': 'Error performing buy action.' + REFUND_PENDING, 'delivered': delivered, 'refund_pending': true});
	}
	// the post-debit balance, as a number (what the client shows)
	return ({'status': 'Success', 'user_tokens': debit.balance});
}

// One entry per distinct product in an order, with how many of it were asked for.
function gadgetOrderGroups(items) {
	const groups = new Map();
	for (const it of items) {
		// by the product's own id, so one product listed in different letter cases is one group
		const key = String(it.product && it.product._id !== undefined ? it.product._id : it.product_id);
		if (!groups.has(key)) groups.set(key, { product_id: key, product: it.product, qty: 0 });
		groups.get(key).qty += 1;
	}
	return [...groups.values()];
}

// The purchase rules' lookups for one order: rank and balance read once, however many items need them.
function orderRuleDeps() {
	const memo = new Map();
	const once = (kind, read) => (user) => {
		const key = kind + ':' + user;
		if (!memo.has(key)) memo.set(key, read(user));
		return memo.get(key);
	};
	return { ...gadgetRuleDeps, getRank: once('rank', gadgetRuleDeps.getRank), getBalance: once('balance', gadgetRuleDeps.getBalance) };
}

// How the purchase rules read a user's rank and AFIT balance (for product requirements)
const gadgetRuleDeps = {
	// strictBsc: when the BSC node fails (or times out) the rank is computed without BSC and
	// marked partial, so a requirement it does not meet is retryable rather than refused
	getRank: async (user) => {
		const q = { params: { user: user }, query: {}, strictBsc: true };
		const rank = gadgetRules.rankFrom(await calcRank(q, ''));
		return q.bscFailed ? { rank, partial: true } : rank;
	},
	getBalance: async (user) => parseFloat(await afitBalance.readBalance(db, user)),
	// finished that Arena round, by the finisher-badge rule; false until it is resolved
	arenaFinished: async (user, id) => {
		const ch = await db.collection('challenges').findOne({ id });
		const resolution = ch && await db.collection('challenge_resolutions').findOne({ challenge_id: id });
		if (!resolution) return false;
		return arenaSpotlight.finishersOf(ch, resolution).includes(String(user).replace(/^@/, '').toLowerCase());
	},
};

/* Whether a user may buy one of a product right now, and if not why (the same rules as the
   buy itself), so the website and apps can show it before the user signs anything. */
const productBuyCheckRateLimit = rateLimit({ windowMs: 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false, keyGenerator: clientIpKey });
app.get('/productBuyCheck/:user/:product_id', productBuyCheckRateLimit, async function (req, res) {
	try {
		const product = await grabProductInfo(req.params.product_id);
		if (!product) return res.send({ ok: false, reason: 'not_found', error: 'Product not found' });
		const invalid = gadgetDeliveryError(product) || (gadgetAfitPrice(product) === null ? 'Product price is not valid' : null);
		if (invalid) return res.send({ ok: false, reason: 'invalid', error: invalid });
		const ban = await banCheck.status(String(req.params.user));
		if (ban === null) return res.send({ ok: false, reason: 'requirements_unavailable', error: gadgetRules.ERRORS.requirements_unavailable });
		if (ban.banned) return res.send({ ok: false, reason: GADGET_BAN_REFUSAL.reason, error: GADGET_BAN_REFUSAL.error });
		const verdict = await gadgetRules.purchaseCheck(db, String(req.params.user), product, 1, gadgetRuleDeps, Date.now());
		res.send(verdict.ok ? { ok: true } : { ok: false, reason: verdict.reason, error: verdict.error });
	} catch (err) {
		console.log('productBuyCheck failed - ' + (err && err.message ? err.message : err));
		res.send({ ok: false, reason: 'requirements_unavailable', error: gadgetRules.ERRORS.requirements_unavailable });
	}
});

// Before an AFIT gadget order takes the buyer's locks: its trx must be a stored buy-gadget
// transaction signed by this buyer for exactly these gadgets, not yet used, so calls naming
// someone else's account with a made-up or used trx cannot hold up that account's purchases. Read
// only: the buy verifies and claims the trx itself. A trx holds at most one place at a time.
const afitGadgetTrxInFlight = new Set();
async function withAfitGadgetPrecheck(user, gadgets, trxID, verifyFailed, fn) {
	if (tooManyGadgets(gadgets, MAX_AFIT_GADGETS_PER_ORDER)) return tooManyGadgetsError(MAX_AFIT_GADGETS_PER_ORDER);
	const trx = String(trxID);
	let fromBuyer;
	try {
		// the same rows the claim accepts (Hive, recent): any other trx would never be used
		const row = await db.collection('verified_tx').findOne(signedTx.claimableTxFilter(trx));
		const op = row && row.tx && Array.isArray(row.tx.operations) ? row.tx.operations[0] : null;
		let json = null;
		try { json = op && op[1] && JSON.parse(op[1].json); } catch (_) { json = null; }
		fromBuyer = !!(json && Array.isArray(op[1].required_posting_auths) && op[1].required_posting_auths[0] === user
			&& json.transaction === 'buy-gadget' && json.gadget === gadgets)
			&& !(await db.collection('consumed_tx').findOne({ _id: trx }));
	} catch (err) {
		console.log('gadget AFIT buy: trx lookup failed for ' + trx + ' - ' + (err && err.message ? err.message : err));
		return ({'error': HIVE_BUY_BUSY.error});
	}
	if (!fromBuyer) return verifyFailed;
	if (afitGadgetTrxInFlight.has(trx)) return ({'error': HIVE_BUY_BUSY.error});
	afitGadgetTrxInFlight.add(trx);
	try {
		return await fn();
	} finally {
		afitGadgetTrxInFlight.delete(trx);
	}
}

async function performMultiBuyTrx(req){
	return withAfitGadgetPrecheck(req.params.user, String(req.params.gadgets), req.params.trxID, {status: 'error'}, () => runAfitPurchase(req.params.user, 'performMultiBuyTrx', async () => {
		//ensure proper transaction (after the products and balance are checked), then deduct
		//AFIT tokens and deliver the gadgets
		return buyGadgets(req.params.user, String(req.params.gadgets).split('-'),
			() => utils.verifyGadgetTransaction(req.params.user, req.params.gadgets, 'buy-gadget', req.params.trxID, req.params.bchain, db),
			{status: 'error'});
	}));
}

/* end point for tracking multi gadget buy orders */
app.get('/buyMultiGadgetKeychain/:user/:gadgets/:trxID/:bchain', async function (req, res) {
	try {
		let conf_trx = await utils.findVerifyTrx(req, db);
		if (!conf_trx || conf_trx.error){
			res.send({status: 'error'});
			return;
		}
		//now that we have confirmed the transaction, let us go through the standard cycle
		let outc = await performMultiBuyTrx(req);
		res.send(outc)
	} catch (err) {
		console.log('buyMultiGadgetKeychain failed - ' + (err && err.message ? err.message : err));
		if (!res.headersSent) res.send({'error': 'Error performing buy action'});
	}
});

/* end point for tracking multi gadget buy orders */
app.get('/buyMultiGadget/:user/:gadgets/:blockNo/:trxID/:bchain', async function (req, res) {
	let outc = await performMultiBuyTrx(req);
	res.send(outc)
});

async function performBuyWorkout(infoParam){
	let user = infoParam.user;
	return runAfitPurchase(user, 'performBuyWorkout', async () => {
		//ensure proper transaction
		let ver_trx = await utils.verifyWorkoutTransaction(user, 'generate-workout-wizard', infoParam.trxID, infoParam.bchain, db);
		if (!ver_trx){
			return ({'error': 'error verifying trx'});
		}
		const item_price = afitBalance.positiveAmount(config.workoutGenerationFeesAFIT);
		if (item_price === null){
			console.log('performBuyWorkout: workoutGenerationFeesAFIT is not configured');
			return ({'error': 'Workout generation is temporarily unavailable'});
		}
		// take the fee atomically (only while the balance covers it), then the ledger row
		const debit = await afitBalance.debitAfit(db, user, item_price, {
			ledgerRow: {
				reward_activity: 'Buy Workout',
				product_type: 'workout',
				note: 'Bought Workout Generation',
				date: new Date(),
			},
			context: 'buy-workout',
		});
		if (!debit.ok){
			return (debit.reason === 'ledger_failed'
				? {'error': 'Error performing buy action. DB storing issue'}
				: {'error': 'Account does not have enough AFIT funds'});
		}
		return ({'status': 'Success', 'user_tokens': debit.balance});
	});
}


async function performBuyTrx(infoParam){
	return withAfitGadgetPrecheck(infoParam.user, String(infoParam.gadget), infoParam.trxID, {'error': 'error verifying trx'}, () => runAfitPurchase(infoParam.user, 'performBuyTrx', async () => {
		//ensure proper transaction (after the product and balance are checked), then deduct
		//AFIT tokens and deliver the gadget
		return buyGadgets(infoParam.user, [infoParam.gadget],
			() => utils.verifyGadgetTransaction(infoParam.user, infoParam.gadget, 'buy-gadget', infoParam.trxID, infoParam.bchain, db),
			{'error': 'error verifying trx'});
	}));
}

/* end point for buying gadgets via keychain */
app.get('/buyGadgetKeychain/:user/:gadget/:trxID/:bchain', async function (req, res){
	try {
		let conf_trx = await utils.findVerifyTrx(req, db);
		if (!conf_trx || conf_trx.error){
			res.send({status: 'error'});
			return;
		}
		//now that we have confirmed the transaction, let us go through the standard cycle
		let outc = await performBuyTrx(req.params);
		res.send(outc)
	} catch (err) {
		console.log('buyGadgetKeychain failed - ' + (err && err.message ? err.message : err));
		if (!res.headersSent) res.send({'error': 'Error performing buy action'});
	}
})

/* end point for tracking gadget buy orders */
app.get('/buyGadget/:user/:gadget/:blockNo/:trxID/:bchain', async function (req, res) {
	let outc = await performBuyTrx(req.params);
	res.send(outc)
});

/* end point for tracking buy workout generation action */
app.get('/generateWorkout/:user/:blockNo/:trxID/:bchain', checkHdrs, sameUserParam, keyRotationGateByParam, async function (req, res) {
	let outc = await performBuyWorkout(req.params);
	res.send(outc)
});

/* end point for buy workout generation via keychain / on-device signing: the transaction
   is first confirmed on chain (findVerifyTrx with ?operation=), then the fee is charged */
app.get('/generateWorkoutKeychain/:user/:trxID/:bchain', checkHdrs, sameUserParam, keyRotationGateByParam, async function (req, res) {
	try {
		let conf_trx = await utils.findVerifyTrx(req, db);
		if (!conf_trx || conf_trx.error){
			res.send({status: 'error'});
			return;
		}
		let outc = await performBuyWorkout(req.params);
		res.send(outc);
	} catch (err) {
		console.log('generateWorkoutKeychain failed - ' + (err && err.message ? err.message : err));
		if (!res.headersSent) res.send({'error': 'Error performing buy action'});
	}
});

/* end point for fetching pending user's friend requests */
app.get('/userFriendRequests/:user', async function (req, res) {
	let user_requests = await db.collection('user_requests').find({initiator: req.params.user, status:'pending'}).toArray();
	let user_targets = await db.collection('user_requests').find({target: req.params.user, status:'pending'}).toArray();
	res.send({sent_pending: user_requests, received_pending: user_targets});
});

// a friendship is stored as one `friends` row {userA, userB}, in either order
function friendshipFilter(user1, user2){
	return { $or: [ { userA: user1, userB: user2 }, { userA: user2, userB: user1 } ] };
}

// Age assurance (18+) for a friend request or acceptance, after the signed transaction is
// verified: a flagged signer (userA) is refused with the route's own failure answer for a
// transaction that does not verify (`failure`, 200), as is a failed lookup. userB goes through
// the usual path (a flagged account has no session). Cancel and drop stay allowed. An answer
// to send, or null.
async function friendAgeRefusal(userA, failure) {
	return (await ageFlaggedSafe(userA)) === false ? null : failure;
}

async function performAddFriendTrx(req){
	//ensure proper transaction
	let ver_trx = await utils.verifyFriendTransaction(req.params.userA, req.params.userB, 'add-friend-request', req.params.blockNo, req.params.trxID, req.params.bchain, db);
	const verifyFailed = {status: 'error'};
	if (!ver_trx){
		return verifyFailed;
	}
	const userA = req.params.userA, userB = req.params.userB;
	if (userA === userB){
		return ({status: 'error', message: 'You cannot send a friend request to yourself'});
	}
	const ageRefusal = await friendAgeRefusal(userA, verifyFailed);
	if (ageRefusal) return ageRefusal;
	try{
		if (await db.collection('friends').findOne(friendshipFilter(userA, userB))){
			return ({status: 'error', message: 'You are already friends'});
		}
		if (await db.collection('user_requests').findOne({initiator: userA, target: userB, request: 'friendship', status: 'pending'})){
			return ({status: 'error', message: 'Friend request already sent'});
		}
		if (await db.collection('user_requests').findOne({initiator: userB, target: userA, request: 'friendship', status: 'pending'})){
			return ({status: 'error', message: 'This user already sent you a friend request, accept it instead'});
		}
	}catch(err){
		console.log('error');
		return ({status: 'error'});
	}

	let user_friendship = {
		initiator: req.params.userA,
		request: 'friendship',
		target: req.params.userB,
		date: new Date(),
		status: 'pending',
	};
	try{
		let transaction = await db.collection('user_requests').insertOne(user_friendship);
		console.log('success inserting post data');
		
		//notify recipient
		utils.sendNotification(db, req.params.userB, req.params.userA, 'friendship_request', 'friendship', 'User ' + req.params.userA + ' has sent you a friendship request', 'https://actifit.io/'+req.params.userA);
	
		return ({status: 'success'});
	}catch(err){
		console.log('error');
		return ({status: 'error'});
	}
}

/* 3Speak uploads (embed service): a short-lived upload token for the logged-in user. The
 * 3Speak API key stays here; the app uploads the file straight to 3Speak with the token. */
app.post('/video/uploadToken', checkHdrs, keyRotationGate, async function (req, res) {
	try {
		const out = await threespeakUpload.issueUploadToken(db, req.user._id, {
			apiKey: config.threespeak_embed_api_key,
			short: req.body && (req.body.short === true || req.body.short === 'true'),
		});
		res.status(out.status).send(out.body);
	} catch (err) {
		console.log('video/uploadToken: ' + (err && err.message));
		res.status(500).send({ error: 'Could not start the upload, please try again' });
	}
});

/* the logged-in user's recent 3Speak uploads, newest first */
app.get('/video/myUploads', checkHdrs, async function (req, res) {
	try {
		res.send({ uploads: await threespeakUpload.listUploads(db, req.user._id) });
	} catch (err) {
		console.log('video/myUploads: ' + (err && err.message));
		res.status(500).send({ error: 'Could not load your videos' });
	}
});

/* Gemini for the apps (ai_proxy.js): the key stays here, never in an app build. Each route
 * builds its own prompt; the account's session and daily quota gate every call. */
const aiRateLimit = rateLimit({ windowMs: 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false, keyGenerator: clientIpKey });
let aiService = null;
function ai() {
	if (!aiService) {
		aiService = aiProxy.createAi({
			db,
			apiKey: config.gemini_api_key,
			model: config.gemini_model || undefined,
			enabled: config.ai_enabled,
			limits: config.ai_limits || {},
			getContent: (author, permlink) => utils.hive.api.getContentAsync(author, permlink),
		});
	}
	return aiService;
}
function aiRoute(name, handler) {
	return async function (req, res) {
		try {
			const out = await handler(req);
			res.status(out.status).send(out.body);
		} catch (err) {
			console.log('ai/' + name + ': ' + (err && err.message));
			res.status(500).send({ error: 'failed', message: 'The AI assistant could not answer, please try again' });
		}
	};
}
app.post('/ai/chat', aiRateLimit, checkHdrs, aiRoute('chat', (req) => ai().chat(req.user._id, req.body && req.body.history)));
app.post('/ai/workoutPlan', aiRateLimit, checkHdrs, aiRoute('workoutPlan', (req) => ai().workout(req.user._id, req.body && req.body.request)));
app.post('/ai/translate', aiRateLimit, checkHdrs, aiRoute('translate', (req) => ai().translate(req.user._id, req.body && req.body.author, req.body && req.body.permlink)));

/* Retired: these tracked uploads on 3Speak's old studio service, which no longer answers.
 * Uploads now go through the embed service (/video/uploadToken), and the site no longer
 * registers videos here. 410 tells any leftover caller (an old app, a cron job) to stop. */
const videoTrackingRetired = (req, res) => res.status(410).send({ error: 'This endpoint has been retired' });
app.get('/userAddedVid/:user/:vid/:status?', videoTrackingRetired);
app.get('/userVidNotifier', videoTrackingRetired);

/* end point for adding user's friend */
app.get('/addFriendHiveKeychain/:userA/:userB/:blockNo/:trxID/:bchain', holdGateByUserA, keyRotationGateByUserA, async function (req, res) {
	let conf_trx = await utils.findVerifyTrx(req, db);
	if (!conf_trx || conf_trx.error){
		res.send({status: 'error'});
		return;
	}
	
	let outc = await performAddFriendTrx(req);
	res.send(outc);

});


/* end point for adding user's friend */
app.get('/addFriend/:userA/:userB/:blockNo/:trxID/:bchain', holdGateByUserA, keyRotationGateByUserA, async function (req, res) {
	let outc = await performAddFriendTrx(req);
	res.send(outc);
});

async function performCancelFriendRequestTrx(req){
	//ensure proper transaction
	let ver_trx = await utils.verifyFriendTransaction(req.params.userA, req.params.userB, 'cancel-friend-request', req.params.blockNo, req.params.trxID, req.params.bchain, db);
	if (!ver_trx){
		return ({status: 'error'});
	}
	let friendshipQuery = {
		initiator: req.params.userA,
		target: req.params.userB,
		request: 'friendship',
		status: 'pending',
	}
	try{
		// only an existing pending request is cancelled; nothing is created
		let result = await db.collection('user_requests').updateOne(friendshipQuery, { $set: { status: 'cancelled', date: new Date() } });
		if (result.matchedCount === 0) return ({status: 'error'});
		return ({status: 'success'});
	}catch(err){
		console.log('error');
		return ({status: 'error'});
	}
}

/* end point for cancelling friend request */
app.get('/cancelFriendRequestHiveKeychain/:userA/:userB/:blockNo/:trxID/:bchain', holdGateByUserA, keyRotationGateByUserA, async function (req, res) {
	let conf_trx = await utils.findVerifyTrx(req, db);
	if (!conf_trx || conf_trx.error){
		res.send({status: 'error'});
		return;
	}
	
	let outc = await performCancelFriendRequestTrx(req);
	res.send(outc)

});

app.get('/cancelFriendRequest/:userA/:userB/:blockNo/:trxID/:bchain', holdGateByUserA, keyRotationGateByUserA, async function (req, res) {
	let outc = await performCancelFriendRequestTrx(req);
	res.send(outc)

});

async function performAcceptFriendTrx(req) {
    try {
        // 1. Verify the transaction
        let ver_trx = await utils.verifyFriendTransaction(
            req.params.userA, 
            req.params.userB, 
            'accept-friendship', 
            req.params.blockNo, 
            req.params.trxID, 
            req.params.bchain, 
            db
        );

        const verifyFailed = { status: 'error', message: 'Transaction verification failed' };
        if (!ver_trx) {
            return verifyFailed;
        }
        const ageRefusal = await friendAgeRefusal(req.params.userA, verifyFailed);
        if (ageRefusal) return ageRefusal;

        // 2. Only a pending request that userB sent to userA (the signer) can be
        // accepted: a sender must not be able to approve their own request.
        let friendshipQuery = {
            request: 'friendship',
            initiator: req.params.userB,
            target: req.params.userA,
            status: 'pending'
        };

        // 3. Update the existing request status to 'approved'
        // Using updateOne + $set preserves the original 'initiator' value
        let updateResult = await db.collection('user_requests').updateOne(
            friendshipQuery,
            { 
                $set: { 
                    status: 'approved',
                    date: new Date() 
                } 
            }
        );

        // If no request was found, we shouldn't proceed with friend insertion
        if (updateResult.matchedCount === 0) {
            console.log('No pending friendship request found.');
            return { status: 'error', message: 'No matching request found' };
        }

        console.log('Friendship request updated to approved');

        // 4. Notify the person who initiated the request
        // We determine the recipient by checking who the "target" wasn't.
        await utils.sendNotification(
            db, 
            req.params.userB, 
            req.params.userA, 
            'friendship_acceptance', 
            'friendship', 
            `User ${req.params.userA} has accepted your friendship request`, 
            `https://actifit.io/${req.params.userA}`
        );

        // 5. If both users had sent each other a request, the reverse one (from userA
        // to userB) is settled by this acceptance too, so it cannot be accepted again
        await db.collection('user_requests').updateMany(
            { request: 'friendship', initiator: req.params.userA, target: req.params.userB, status: 'pending' },
            { $set: { status: 'approved', date: new Date() } }
        );

        // 6. Insert the friendship record, unless the pair is already friends (in either order)
        await db.collection('friends').updateOne(
            friendshipFilter(req.params.userA, req.params.userB),
            { $setOnInsert: { userA: req.params.userA, userB: req.params.userB, date: new Date() } },
            { upsert: true }
        );
        
        return { status: 'success' };

    } catch (err) {
        console.error('Error in performAcceptFriendTrx:', err);
        return { status: 'error', details: 'Internal server error' };
    }
}
/* end point for cancelling friend request */
app.get('/acceptFriendHiveKeychain/:userA/:userB/:blockNo/:trxID/:bchain', holdGateByUserA, keyRotationGateByUserA, async function (req, res) {
	
	let conf_trx = await utils.findVerifyTrx(req, db);
	if (!conf_trx || conf_trx.error){
		res.send({status: 'error'});
		return;
	}
	
	let outc = await performAcceptFriendTrx(req);
	res.send(outc);
	
});

/* end point for cancelling friend request */
app.get('/acceptFriend/:userA/:userB/:blockNo/:trxID/:bchain', holdGateByUserA, keyRotationGateByUserA, async function (req, res) {
	let outc = await performAcceptFriendTrx(req);
	res.send(outc);
});


async function performDropFriendTrx(req){
	//ensure proper transaction
	let ver_trx = await utils.verifyFriendTransaction(req.params.userA, req.params.userB, 'cancel-friendship', req.params.blockNo, req.params.trxID, req.params.bchain, db);
	if (!ver_trx){
		return ({status: 'error'});
	}
	try{
		//remove friendship entry both ways
		let result = await db.collection('friends').deleteMany({userA: req.params.userA, userB: req.params.userB});
		console.log(result);
		result = await db.collection('friends').deleteMany({userA: req.params.userB, userB: req.params.userA});
		console.log(result);
		
		//also remove requests to prevent confusion
		result = await db.collection('user_requests').deleteMany({initiator: req.params.userA, request: 'friendship', target: req.params.userB});
		result = await db.collection('user_requests').deleteMany({initiator: req.params.userB, request: 'friendship', target: req.params.userA});
		
		return ({'status': 'success'});
	}catch(err){
		console.log(err);
		return ({status: 'error'});
	}
}

/* end point for dropping friendship */
app.get('/dropFriendshipHiveKeychain/:userA/:userB/:blockNo/:trxID/:bchain', holdGateByUserA, keyRotationGateByUserA, async function (req, res) {
	let conf_trx = await utils.findVerifyTrx(req, db);
	if (!conf_trx || conf_trx.error){
		res.send({status: 'error'});
		return;
	}
	
	let outc = await performDropFriendTrx(req);
	res.send(outc)
});

/* end point for dropping friendship */
app.get('/dropFriendship/:userA/:userB/:blockNo/:trxID/:bchain', holdGateByUserA, keyRotationGateByUserA, async function (req, res) {
	let outc = await performDropFriendTrx(req);
	res.send(outc)
});

/* end point for fetching all users unread notifications */
app.get('/activeNotifications/:user', async function (req, res) {
	let activeNotifications = await db.collection('notifications').find({user: req.params.user, status: 'unread'}).sort({date:-1}).limit(2000).toArray();
	res.send(activeNotifications.reverse());
});

/* end point for fetching all users read notifications */
app.get('/readNotifications/:user', async function (req, res) {
	let activeNotifications = await db.collection('notifications').find({user: req.params.user, status: 'read'}).sort({date:-1}).limit(2000).toArray();
	res.send(activeNotifications.reverse());
});

/* end point for fetching all users notifications */
app.get('/allNotifications/:user', async function (req, res) {
	let activeNotifications = await db.collection('notifications').find({user: req.params.user}).sort({date:-1}).limit(2000).toArray();
	res.send(activeNotifications.reverse());
});

/* end point for fetching all users badges */
app.get('/allUserBadges/', async function (req, res) {
	let badges = await db.collection('user_badges').find().toArray();
	let distinctUsers = [...new Set(badges.map(x => x.user))];
	res.send({badges: badges, userCount: distinctUsers.length});
});

/* end point for fetching if the user had a random doubled up win before */
app.get('/luckyWinner/:user', async function (req, res) {
	let user = await db.collection('token_transactions').find({user: req.params.user, reward_activity : "Post", lucky_winner: 1}).toArray();
	res.send(user);
});

/* end point for fetching if the user had contributed to charity before */
app.get('/charityDonor/:user', async function (req, res) {
	let user = await db.collection('token_transactions').find({reward_activity : "Charity Post", giver: req.params.user}).toArray();
	res.send(user);
});

/* end point for fetching all random doubled up winners */
app.get('/luckyWinnerList/', async function (req, res) {
	let user = await db.collection('token_transactions').find({reward_activity : "Post", lucky_winner: 1}).toArray();
	res.send(user);
});

/* claim this badge and store it for this user */
/* first-wave badge catalog (names, tiers, art) and a user's progress; see badges.js */
app.get('/badgeCatalog', function (req, res) {
	res.send(badges.catalog());
});

app.get('/badgeProgress/:user', arenaReadRateLimit, async function (req, res) {
	const user = String(req.params.user || '');
	// a Hive account name: anything else would only churn the stats cache
	if (!/^[a-z][a-z0-9.-]{2,15}$/.test(user)) return res.send({status: 'error'});
	try{
		const [stats, claimed] = await Promise.all([badges.userStats(db, user), badges.claimedSet(db, user)]);
		res.send(Object.assign({ status: 'success', user }, badges.progress(stats, claimed)));
	}catch(err){
		console.log('badgeProgress', err && err.message ? err.message : err);
		res.send({status: 'error'});
	}
});

/* everything a user can claim now, first wave and older badges: the website's nudge and the
   apps' dashboard card (see badge_claims.js) */
app.get('/badgeClaimable/:user', arenaReadRateLimit, async function (req, res) {
	const user = String(req.params.user || '');
	if (!badgeClaims.USER_RE.test(user)) return res.send({status: 'error'});
	try{
		const list = await badgeClaims.claimableFor(db, user);
		res.send({ status: 'success', user, count: list.length, badges: list });
	}catch(err){
		console.log('badgeClaimable', err && err.message ? err.message : err);
		res.send({status: 'error'});
	}
});

app.get('/claimBadge/', checkHdrs, async function (req, res) {
	if (!req.query.user || req.query.user !== req.user._id) {
		return res.send({status: 'error'});
	}
	if (req.query.user && typeof req.query.badge === 'string'){
		badges.ensureIndexes(db);
		// a badge is held once: a repeat claim (double tap, retry) is answered as done
		const held = await db.collection('user_badges').findOne({user: req.query.user, badge: req.query.badge});
		if (held) {
			return res.send({status: 'success', user: req.query.user, badge: req.query.badge, already: true});
		}
		// first-wave badges: rules in badges.js, checked on the server
		if (badges.parseBadge(req.query.badge)) {
			try{
				const [stats, claimed] = await Promise.all([
					badges.userStats(db, req.query.user, Date.now(), { fresh: true }), badges.claimedSet(db, req.query.user)]);
				let verdict = badges.canClaim(req.query.badge, stats, claimed);
				// a purchase badge is given with its gadget; one that was missed can be claimed by
				// a buyer of that gadget, inside the badge's claim window
				if (verdict.reason === 'not_claimable') {
					const lim = badges.parseBadge(req.query.badge).limited;
					const inWindow = Date.now() >= Date.parse(lim.from) && Date.now() <= Date.parse(lim.until) + badges.CLAIM_GRACE_MS;
					verdict = inWindow && await gadgetExtras.ownsBadgeProduct(db, req.query.user, req.query.badge)
						? { ok: true, purchase: true } : { ok: false, reason: inWindow ? 'requirements' : 'closed' };
				}
				if (!verdict.ok) return res.send({status: 'error', reason: verdict.reason});
				await db.collection('user_badges').insertOne({
					user: req.query.user, badge: req.query.badge, date_claimed: new Date(),
					...(verdict.purchase ? { source: 'purchase_claim' } : {}),
				});
				return res.send({status: 'success', user: req.query.user, badge: req.query.badge});
			}catch(err){
				// a duplicate key here means a parallel claim won: same outcome
				if (err && err.code === 11000) {
					return res.send({status: 'success', user: req.query.user, badge: req.query.badge, already: true});
				}
				console.log('claimBadge', err && err.message ? err.message : err);
				return res.send({status: 'error'});
			}
		}
		const iso_badge = 'iso';
		const rew_activity_badge = 'rewarded_activity_lev_';
		const doubledup_badge = 'doubledup_badge';
		const charity_badge = 'charity_badge';
		let proceed = false;
		//double check user eligibility in case of ISO
		if (req.query.badge === iso_badge){
			let isoParticipant = await db.collection('iso_participants').find({user: req.query.user}).toArray();
			if (isoParticipant.length > 0){
				proceed = true;
			}
		}else if (req.query.badge.startsWith(rew_activity_badge)){
		//double check user eligibility in case of Rewarded Activity: earned, exact name, and in level order
			req.params.user = req.query.user;
			delete req.query.period;	// always the lifetime count
			const [activityCount, claimed] = await Promise.all([
				userRewardedPostCountFunc(req, res), badges.claimedSet(db, req.query.user)]);
			const verdict = badgeClaims.rewardedVerdict(req.query.badge, activityCount, claimed);
			if (!verdict.ok) return res.send({status: 'error', reason: verdict.reason});
			proceed = true;
		}else if (req.query.badge === doubledup_badge){
			let doubledupWinner = await db.collection('token_transactions').find({user: req.query.user, reward_activity : "Post", lucky_winner: 1}).toArray();
			if (doubledupWinner.length > 0){
				proceed = true;
			}
		}else if (req.query.badge === charity_badge){
			let charityDonor = await db.collection('token_transactions').find({reward_activity : "Charity Post", giver: req.query.user}).toArray();
			if (charityDonor.length > 0){
				proceed = true;
			}
		}
		if (proceed){
			let user_badge = {
				user: req.query.user,
				badge: req.query.badge,
				date_claimed: new Date(),
			};
			try{
				let transaction = await db.collection('user_badges').insertOne(user_badge);
				console.log('success inserting post data');
				res.send({status: 'success', user: req.query.user, badge: req.query.badge});
			}catch(err){
				// a duplicate key here means a parallel claim won: same outcome
				if (err && err.code === 11000) {
					return res.send({status: 'success', user: req.query.user, badge: req.query.badge, already: true});
				}
				console.log('error');
				res.send({status: 'error'});
			}	
		}else{
			res.send({status: 'error'});
		}
	}else{
		res.send({status: 'error'});
	}
});

/* end point for checking if user took part of ISO event */
app.get('/isoParticipant/:user', async function (req, res) {
	let user = await db.collection('iso_participants').find({user: req.params.user}).toArray();
	res.send(user);
});

/* end point for checking if user took part of ISO event */
app.get('/isoParticipantList/', async function (req, res) {
	let userList = await db.collection('iso_participants').find().toArray();
	res.send(userList);
});

/* end point for returning current active delegator data by actifit */
app.get('/topDelegators', async function (req, res) {
	let delegatorList; 
	let hiveDelegatorList; 
	if (isNaN(req.query.count)){
		delegatorList = await db.collection('active_delegations').find().sort({steem_power: -1}).toArray();
		hiveDelegatorList = await db.collection('hive_active_delegations').find().sort({steem_power: -1}).toArray();
	}else{
		delegatorList = await db.collection('active_delegations').find().sort({steem_power: -1}).limit(parseInt(req.query.count)).toArray();
		hiveDelegatorList = await db.collection('hive_active_delegations').find().sort({steem_power: -1}).limit(parseInt(req.query.count)).toArray();
	}
    res.send({steem: delegatorList, hive: hiveDelegatorList});
});

const activeDelegationFunc = async function (userName){
	let user = await db.collection('hive_active_delegations').findOne({_id: userName}, {projection : { _id:0} });
	console.log(user);
	return user;
}

/* end point for returning a single user last recorded active delegation amount */
app.get('/delegation/:user', async function (req, res) {
	var user = await activeDelegationFunc(req.params.user);
    res.send(user);
});


const isModerator = async function(userName){
	let entryFound = false
	let moderatorList = await db.collection('team').find({name: userName, title:'moderator', status:'active'}).toArray();
	if (Array.isArray(moderatorList) && moderatorList.length>0){
		entryFound = true;
	}
	return entryFound;
}
const moderatorsListFunc = async function () {
	let moderatorList = await db.collection('team').find({title:'moderator', status:'active'}).sort({name: 1}).toArray();
	return moderatorList;
}

/* end point for returning current active moderators data by actifit */
app.get('/moderators', async function (req, res) {
	var moderatorList; 
	moderatorList = await moderatorsListFunc();
    res.send(moderatorList);
});

/* end point for returning current active ambassadors data by actifit */
app.get('/ambassadors', async function (req, res) {
	var ambassadorList; 
	ambassadorList = await db.collection('team').find({title:'ambassador', status:'active'}).sort({name: 1}).toArray();
    res.send(ambassadorList);
});

/* end point for returning current active professionals list */
app.get('/professionals', async function (req, res) {
	var professionalsList; 
	professionalsList = await db.collection('professionals').find({active:true}).sort({name: 1}).toArray();
    res.send(professionalsList);
});

/* end point for returning current active product list */
app.get('/products', async function (req, res) {
	var productsList; 
	productsList = await db.collection('products').find({active:true}).sort({name: -1}).toArray();
	// a product whose sale has not started is not listed yet (gadget_extras.js)
    res.send(gadgetExtras.listedProducts(productsList));
});

/* end point for returning current top AFIT token holders: ?count= of them, at most (and by default) 1000 */
app.get('/topTokenHolders', async function (req, res) {
	var tokenHolders; 
	
	//fetch banned accounts
	let banned_users = await db.collection('banned_accounts').find({ban_status:"active"}, {projection : { user: 1, _id: 0 } }).toArray();
	//console.log(banned_users);
	let banned_arr = banned_users.map(entr => entr.user);
	banned_arr.push('');
	
	tokenHolders = await db.collection('user_tokens').find({_id:{$nin: banned_arr}}).sort({tokens: -1}).limit(listLimit(req.query.count, 1000)).toArray();
	let output = tokenHolders;
	if (req.query.pretty){
		output = '#|Token Holder | AFIT Tokens Held |<br/>';
		output += '|---|---|---|<br/>';
		for(var i = 0; i < tokenHolders.length; i++) {
			let tokenHolder = tokenHolders[i];
			output += (i+1) + '|';
			output += '@'+tokenHolder.user + '|';
			output += gk_add_commas(tokenHolder.tokens.toFixed(3)) + '|';
			output += '<br/>';
		}
	}
    res.send(output);
});


/* end point for returning accounts banned by actifit*/
app.get('/banned_users', async function (req, res) {
	var banned_users = await db.collection('banned_accounts').find({ban_status:"active"}).toArray();
    res.send(banned_users);
});

/* end point for returning if a user is banned by actifit*/
app.get('/is_banned/:user', async function (req, res) {
	let is_banned = await db.collection('banned_accounts').findOne({user: req.params.user, ban_status:"active"});
    console.log (is_banned!=null)
	res.send(is_banned!=null);
});

/* end point for returning if a user is powering down AFIT*/
app.get('/isPoweringDown/:user', async function (req, res) {
	let poweringDown = await db.collection('powering_down_he').findOne({user: req.params.user});
    console.log (poweringDown)
	if (!poweringDown){
		res.send({});
	}else{
		res.send(poweringDown);
	}
});

/* end point for returning the list of users powering down AFIT*/
app.get('/poweringDownList/', async function (req, res) {
	let poweringDown = await db.collection('powering_down_he').find().toArray();
    console.log (poweringDown)
	res.send(poweringDown);
});

/* cancels the logged-in user's pending AFIT move to S-E. The account comes from the
 * login session only. */
app.post('/cancelAFITMoveSE', modActionRateLimit, checkHdrs, keyRotationGate, async function(req, res){
	const user = req.user._id;
	if (req.body && req.body.user && req.body.user !== user) {
		res.send({'error': 'User mismatch'});
		return;
	}
	try{
		await db.collection('powering_down_he').deleteMany({user: user});
		res.send({'status': 'Success'});
	}catch(err){
		console.log(err);
		res.send({'error': 'generic error'});
	}
});

/* records the logged-in user's standing daily order to move AFIT to Hive-Engine
 * (afit_transfers.initiateAfitMove; the daily delegations job does the moving) */
app.post('/initiateAFITMoveSE', checkHdrs, modActionRateLimit, keyRotationGate, async function(req, res){
	try{
		const out = await afitTransfers.initiateAfitMove({
			db, config, hsc, ssc,
			grabUserTokens: (user) => grabUserTokensFunc(user),
			newAccountCheck,
		}, req.user._id, req.body);
		res.send(out);
	}catch(err){
		console.log(err);
		res.send({'error': 'generic error'});
	}
})

/* sends AFIT from the logged-in user to another user (afit_transfers.tipAccount) */
app.post('/tipAccount', checkHdrs, modActionRateLimit, keyRotationGate, async function(req, res){
	try{
		const out = await afitTransfers.tipAccount({
			db, config, withAfitLock,
			busyError: AFIT_BUSY_ERROR,
			tippedToday: (user) => tippedToday({ query: { user }, params: {} }, res),
			accountExists: async (name) => {
				const acct = await utils.getAccountData(name, 'HIVE');
				if (!acct || !acct.HIVE) return null;
				return acct.HIVE.name === name;
			},
			isValidName: utils.isValidHiveAccountName,
			notify: utils.sendNotification,
		}, req.user._id, req.body);
		res.send(out);
	}catch(err){
		console.log(err);
		res.send({'error': 'generic error'});
	}
})


const tippedToday = async function (req, res){
	let startDate = moment(moment().utc().startOf('date').toDate()).format('YYYY-MM-DD');
	//console.log("startDate:"+startDate+" endDate:"+endDate);
	
	if (req.query.targetDate){
		startDate = moment(moment(req.query.targetDate).utc().startOf('date').toDate()).format('YYYY-MM-DD');
	}
	
	let endDate = moment(moment(startDate).utc().add(1, 'days').toDate()).format('YYYY-MM-DD');
	
	const query_json = {
			"reward_activity": "Send Tip",
			"date": {
					"$lte": new Date(endDate),
					"$gt": new Date(startDate)
				}
	};
	//adjust query to include user
	//console.log(req.params.user)
	if (req.params.user){
		query_json.user = req.params.user;
	}else if (req.query.user){
		query_json.user = req.query.user;
	}
	
	let result = await db.collection('token_transactions').find(query_json).toArray();
	let totalTipAmount = 0;
	try{
		for (let i = 0; i< result.length; i++){
			//console.log(result[i]);
			totalTipAmount += parseFloat(result[i].tip_amount);
		}
		console.log('totalTipAmount:'+totalTipAmount);
	}catch(err){
		console.log(err.message);
	}
	return totalTipAmount;
}

/* end point for counting amount of tips on a single day */
app.get('/totalTipped', async function (req, res) {
	let totalTipAmount = await tippedToday(req, res);
	res.send(JSON.stringify({total_tip:totalTipAmount}));
	
});

/* end point for counting amount of tips by user on a single day */
app.get('/tippedToday/:user', async function (req, res) {
	let totalTipAmount = await tippedToday(req, res);
	res.send(JSON.stringify({total_tip:totalTipAmount}));
	
});



/* end point for counting number of reblogs on a certain date param (default current date) */
app.get('/reblogCount', async function (req, res) {
		var todayDate = moment(moment().utc().startOf('date').toDate()).format('YYYY-MM-DD');
		//fileName = "steemrewards"+fileName+".json";
		var dateRegex = new RegExp ('^'+todayDate); // /^2018-08-05/
		if (req.query.targetDate){
			dateRegex = new RegExp ('^'+req.query.targetDate);
		}
		// Define your filter first for cleanliness
		const filter = {
			"reward_activity": "Post Reblog",
			"date": dateRegex
		};

		try {
			console.log('counting');
			
			// Call countDocuments directly on the collection using the filter
			let reblog_count = await db.collection('token_transactions').countDocuments(filter);
			
			console.log(reblog_count);
			res.send(JSON.stringify({ reblog_count: reblog_count }));
		} catch (err) {
			console.log(err.message);
			res.status(500).send({ error: "Failed to count documents" });
		}
});

/* end point for counting number of upvotes on a certain date param (default current date) */
app.get('/upvoteCount', async function (req, res) {

		var startDate = moment(moment().utc().startOf('date').toDate()).format('YYYY-MM-DD');
		if (req.query.targetDate){
			startDate = moment(moment(req.query.targetDate).utc().startOf('date').toDate()).format('YYYY-MM-DD');
		}
		var endDate = moment(moment(startDate).utc().add(1, 'days').toDate()).format('YYYY-MM-DD');
		console.log("startDate:"+startDate+" endDate:"+endDate);
		//adjust query to include dates
		const query_json = {
				"reward_activity": "Post Vote",
				"date": {
						"$lte": new Date(endDate),
						"$gt": new Date(startDate)
					}
		};
		
		try {
			console.log('counting...');
			// IMPORTANT: Call countDocuments directly on the collection
			let upvote_count = await db.collection('token_transactions').countDocuments(query_json);
			
			console.log("Count result:", upvote_count);
			res.send(JSON.stringify({ upvote_count: upvote_count }));
		} catch (err) {
			console.error("Error during count:", err.message);
			res.status(500).send({ error: "Internal server error" });
		}
});


/* end point for counting number of rewarded posts on a certain date param (default current date) */
app.get('/rewardedPostCount', async function (req, res) {
		
		var startDate = moment(moment().utc().startOf('date').toDate()).format('YYYY-MM-DD');
		if (req.query.targetDate){
			startDate = moment(moment(req.query.targetDate).utc().startOf('date').toDate()).format('YYYY-MM-DD');
		}
		var endDate = moment(moment(startDate).utc().add(1, 'days').toDate()).format('YYYY-MM-DD');
		console.log("startDate:"+startDate+" endDate:"+endDate);
		//adjust query to include dates
		const query_json = {
				"reward_activity": "Post",
				"date": {
						"$lte": new Date(endDate),
						"$gt": new Date(startDate)
					}
		};
		
		try {
			console.log('counting');
			
			// Call countDocuments directly on the collection using the filter
			let rewarded_post_count = await db.collection('token_transactions').countDocuments(query_json);
			
			console.log(rewarded_post_count);
			res.send(JSON.stringify({ rewarded_post_count: rewarded_post_count }));
		} catch (err) {
			console.log(err.message);
			res.status(500).send("Error counting documents");
		}
});

/* refactored function to grab rewarded post count per user for use across get calls */
const userRewardedPostCountFunc = async function(req, res){
	var user = req.params.user;
	//default query
	var query_json = {
			"reward_activity": "Post",
			"user": user
	};
	//if this is a sum for specific period v/s a total sum
	if (typeof req.query.period != "undefined" && !isNaN(req.query.period)){
		let days = req.query.period;
		//console.log("days:"+days);
		let startDate = moment(moment().utc().startOf('date').toDate()).format('YYYY-MM-DD');
		if (!isNaN(req.query.delay)){
			startDate = moment(moment().utc().startOf('date').subtract(req.query.delay, 'days').toDate()).format('YYYY-MM-DD');
		}
		let endDate = moment(moment(startDate).utc().startOf('date').subtract(days, 'days').toDate()).format('YYYY-MM-DD');
		//console.log("startDate:"+startDate+" endDate:"+endDate);
		//adjust query to include dates
		query_json = {
				"reward_activity": "Post",
				"user": user,
				"date": {
						"$gte": new Date(endDate),
						"$lt": new Date(startDate)
					}
		};
	}else if (typeof req.query.startDate != "undefined"){
		let startDate = moment(moment(req.query.startDate).utc().startOf('date').toDate()).format('YYYY-MM-DD');
		console.log(startDate);
		//adjust query to include dates
		query_json = {
				"reward_activity": "Post",
				"user": user,
				"date": {
						"$gte": new Date(startDate)
					}
		};
	}

	//build up query accordingly
	try {
		// Call countDocuments directly on the collection
		let rewarded_post_count = await db.collection('token_transactions').countDocuments(query_json);
		
		return rewarded_post_count;
	} catch(err) {
		console.log(err.message);
		return 0; // Returning 0 or null is usually safer than an empty string for counts
	}
}

/* end point for counting number of rewarded posts on a certain date param (default current date) */
app.get('/userRewardedPostCount/:user', async function (req, res) {

	//grab user account
	if (typeof req.params.user!= "undefined" && req.params.user!=null){
		
		var rewarded_post_count = await userRewardedPostCountFunc(req, res);
		res.send(JSON.stringify({rewarded_post_count:rewarded_post_count}));
	}else{
		res.send("");
	}
});

const calcRank = async function (req, res){
	//delegation calculation matrix
	var delegation_rules = [
		[9,0],
		[499,0.05],
		[999,0.10],
		[4999,0.20],
		[9999,0.30],
		[19999,0.40],
		[49999,0.55],
		[99999,0.65],
		[499999,0.75],
		[999999,0.90],
		[1000000,1]
	]
	
	//AFIT token calculation matrix
	//[max_afit,factor, base_afit_rank,min_afit,multiplier]
	var afit_token_rules = [
		[9,0,0,0,0],
		[999,10,0,10,0.01],
		[4999,20,10,1000,0.00375],
		[9999,30,25,5000,0.004],
		[19999,40,45,10000,0.0035],
		[49999,50,70,20000,0.001],
		[99999,60,100,50000,0.0007],
		[499999,70,135,100000,0.0001],
		[999999,80,175,500000,0.00005],
		[4999999,90,200,1000000,0.00000625],
		[5000000,100,250,5000000,0]
	]
	
	//Rewarded Posts calculation matrix
	var rewarded_posts_rules = [
		[9,0],
		[29,0.10],
		[59,0.20],
		[89,0.30],
		[119,0.40],
		[179,0.50],
		[359,0.60],
		[539,0.70],
		[719,0.80],
		[1079,0.90],
		[1080,1]
	]
	
	//Rewarded Posts calculation matrix
	var recent_reward_posts_rules = [
		[0,0],
		[2,0.20],
		[4,0.40],
		[6,0.60],
		[8,0.80],
		[9,1]
	]
	
	var user_rank = 0;
	
	//grab delegation amount
	var userDelegations = await activeDelegationFunc(req.params.user);
	
	let delegSP = 0;
	//get current delegated SP if any
	if (userDelegations != null){
		console.log('already delegated');
		delegSP = userDelegations.steem_power;
	}
	//console.log(userDelegations.steem_power);
	
	var delegation_score = 0;
	
	let afitBSC = 0;
	let afitxBSC = 0;
	let afitBNBLPBSC = 0;
	let afitxBNBLPBSC = 0;
	
	//check if user has a BSC wallet: only a BSC row (older rows have no chain, or null, or 'bsc'); an
	//address web3 would not accept, or a token whose address is not configured, counts 0 (these never clear)
	const bscWallet = await bscWalletOf(req.params.user);
	try{
	if (bscWallet) await afitTransfers.withTimeout((async () => {
		const reads = [
			[afitContract, config.afitTokenBSC, (v) => { afitBSC = v; }],
			[afitxContract, config.afitxTokenBSC, (v) => { afitxBSC = v; }],
			[afitBNBLPContract, config.afitBNBLPTokenBSC, (v) => { afitBNBLPBSC = v; }],
			[afitxBNBLPContract, config.afitxBNBLPTokenBSC, (v) => { afitxBNBLPBSC = v; }],
		];
		for (const [contract, tokenAddress, set] of reads) {
			if (!bscAddress(tokenAddress)) continue;
			const result = await contract.methods.balanceOf(bscWallet).call();
			if (result != null) set(parseFloat(web3.utils.fromWei(result.toString(), 'ether')));
		}
	})(), BSC_READ_TIMEOUT_MS, 'BSC balance read');
	}catch(err){
		console.log(err);
		// a node failure: the rank goes on without BSC, marked for the purchase rules (getRank)
		if (req.strictBsc) req.bscFailed = true;
	}
	
	//check if the user has an alt account as beneficiary
	let delegator_info = await getAltAccountStatusFunc(req.params.user);
	//check if returned object is not empty
	if (Object.keys(delegator_info).length > 0){
		if (parseInt(delegator_info.user_rank_benefit) == 1){
			//consider as no delegations
			delegSP = 0;
		}
	}else{
		//also check the other case where the account is an alt-account
		delegator_info = await getAltAccountByNameFunc(req.params.user);
		//check if returned object is not empty
		if (delegator_info.length > 0){
			for (let x=0, max_limit=delegator_info.length;x<max_limit;x++){
				if (parseInt(delegator_info[x].user_rank_benefit) == 1){
					//get original user delegation amount
					userDelegations = await activeDelegationFunc(delegator_info[x].delegator);		
					if (userDelegations != null){
						delegSP += userDelegations.steem_power;
					}
				}
			}
		}
	}
	
	
	if (parseFloat(delegSP) > 0){
		delegation_score = utils.calcScore(delegation_rules, config.delegation_factor, parseFloat(delegSP));
	}
	
	user_rank += delegation_score;
	
	//grab user token count
	var userTokens = await grabUserTokensFunc(req.params.user);
	//console.log(userTokens.tokens);
	
	var afit_tokens_score = 0;
	//initialize as the BSC amount value, multiplied by multiplier
	let full_afit_bal = config.afitBSCMultiplier * afitBSC;
	
	//append AFIT LP token balance * multipler
	full_afit_bal += config.afitLPBSCMultiplier * afitBNBLPBSC;
	
	if (userTokens != null){
		full_afit_bal += parseFloat(userTokens.tokens);
		
	}
	if (full_afit_bal > 0){
		afit_tokens_score = utils.calcScoreExtended(afit_token_rules, config.afit_token_factor, parseFloat(full_afit_bal), parseFloat(config.max_afit_rank_val));	
	}
	
	
	user_rank += afit_tokens_score;
	
	//grab total rewarded posts count
	var tot_rewarded_post_count = await userRewardedPostCountFunc(req, res);
	//console.log(tot_rewarded_post_count);
	
	var tot_posts_score = utils.calcScore(rewarded_posts_rules, config.rewarded_posts_factor, parseInt(tot_rewarded_post_count));
	
	user_rank += tot_posts_score;
	
	//set the check period for config value of days days, and rerun the call to get last rewarded posting activity during this period
	req.query.period = config.recent_posts_period;
	
	//add a 2 day delay to take into consideration late voting rounds
	req.query.delay = 2;
	
	var recent_rewarded_post_count = await userRewardedPostCountFunc(req, res);
	//console.log(recent_rewarded_post_count);
	
	var recent_posts_score = utils.calcScore(recent_reward_posts_rules, config.recent_posts_factor, parseInt(recent_rewarded_post_count));
	
	user_rank += recent_posts_score;
	
	let rank_no_afitx = user_rank;
	//also append AFITX based rank. for every 1 AFITX, increase 0.1 rank
	let userHasAFITX = usersAFITXBal.find(entry => entry.account === req.params.user);
	let user_rank_afitx = 0;
	
	//initialize as the BSC amount value, multiplied by multiplier
	let full_afitx_bal = config.afitxBSCMultiplier * afitxBSC;
	
	//append AFITX LP token balance * multipler
	full_afitx_bal += config.afitxLPBSCMultiplier * afitxBNBLPBSC;
	
	if (userHasAFITX){
		full_afitx_bal += parseFloat(userHasAFITX.balance);
	}
	
	if (full_afitx_bal > 0){
		user_rank_afitx = (parseFloat(full_afitx_bal) / 10).toFixed(2);
		//max increase by holding AFITX is 150(config.max_afitx_rank_increase)
		if (user_rank_afitx > config.max_afitx_rank_increase){
			user_rank_afitx = config.max_afitx_rank_increase;
		}
		user_rank += parseFloat(user_rank_afitx);
	}
	
	var score_components = JSON.stringify({
		user_rank: user_rank.toFixed(2),
		rank_no_afitx: rank_no_afitx,
		afitx_rank: parseFloat(user_rank_afitx),
		delegation_score: delegation_score,
		afit_tokens_score: afit_tokens_score,
		tot_posts_score: tot_posts_score,
		recent_posts_score:recent_posts_score,
		afit_BSC: afitBSC,
		afitx_BSC: afitxBSC,
		afit_BNB_LP_BSC: afitBNBLPBSC,
		afitx_BNB_LP_BSC: afitxBNBLPBSC,
		full_afit_bal: full_afit_bal,
		full_afitx_bal: full_afitx_bal
	});
	console.log(score_components)
	return score_components;
}

/* end point for getting current user's Actifit rank */
app.get('/getRank/:user', async function (req, res) {
	if (typeof req.params.user!= "undefined" && req.params.user!=null){
		let score_components = await calcRank(req, res);
		res.send(score_components);
	}else{
		res.send("");
	}
});

/* function handles the backbone for grabbing Alt Account Status */
const getAltAccountStatusFunc = async function (user){
	let delegator_info = null;
	if (typeof user!= "undefined" && user!=null){
		//in this case, we check the status of a single user
		var query_json = {
			"delegator": user
		};
		
		delegator_info = await db.collection('delegation_alt_beneficiaries').findOne(query_json, {projection : { _id:0} });
		if (delegator_info==null){
			delegator_info = {};
		}
		console.log(delegator_info);
	}else{
		//alternatively grab all alt-account reward delegations
		delegator_info = await db.collection('delegation_alt_beneficiaries').find().toArray();
		console.log(delegator_info);
	}
	return delegator_info;
}

/* function handles checking if alt-account is linked to a delegator */
const getAltAccountByNameFunc = async function (targetUser){
	let delegator_info = null;
	if (typeof targetUser!= "undefined" && targetUser!=null){
		//in this case, we check the status of a single user
		var query_json = {
			"alt_account": targetUser
		};
		
		delegator_info = await db.collection('delegation_alt_beneficiaries').find(query_json, {projection : { _id:0} }).toArray();
		console.log(delegator_info);
	}
	return delegator_info;
}

/* end point for getting list of SP delegator accounts who wish to move their user rank and/or rewards to their alt-accounts*/
app.get('/getAltAccountStatus/:user?', async function (req, res) {
	let delegator_info = await getAltAccountStatusFunc(req.params.user);
	res.send(delegator_info);
});

/* function handles processing requests for getting AFIT token pay depending on reward activity type */
const getPostRewardFunc = async function(user, url, reward_activity){
	var query_json = {
			"reward_activity": reward_activity,
			"user": user,
			"url":url
	};
	
	let post_details = await db.collection('token_transactions').findOne(query_json, {projection : { _id:0} });
	console.log(post_details);
	//fixing token amount display for 3 digits
	if (typeof post_details!= "undefined" && post_details!=null){
		if (typeof post_details.token_count!= "undefined"){
			return parseFloat(post_details.token_count.toFixed(4));
		}
	}
	//otherwise return no tokens
	return 0;
}

/* end point for getting a post's reward */
/* Search engines render the site's post pages and fire their background lookups at this
 * API: in one week Applebot and Googlebot made about 530k such calls, which index nothing.
 * robots.txt keeps them off these lookups (renderers don't fetch disallowed resources);
 * Cloudflare prepends its AI-crawler rules to it. Post rewards change rarely, so they may
 * also be cached for a few minutes. */
const CRAWLER_DISALLOWED = ['/getPostReward', '/getPostFullAFITPayReward', '/pendingRewards', '/getUserWalletAddress', '/availableTipBalance', '/user/', '/getRank/'];
// Named groups as well as *: Cloudflare puts its own "User-agent: * / Allow: /" group first,
// and a crawler that reads only the first * group would miss ours; a named group always wins.
const CRAWLER_GROUPS = ['Googlebot', 'Applebot', 'bingbot', '*'];
const ROBOTS_TXT = CRAWLER_GROUPS
	.map((agent) => 'User-agent: ' + agent + '\n' + CRAWLER_DISALLOWED.map((p) => 'Disallow: ' + p).join('\n') + '\n')
	.join('\n');
app.get('/robots.txt', (req, res) => {
	res.type('text/plain').send(ROBOTS_TXT);
});
const cacheFiveMinutes = (req, res, next) => { res.set('Cache-Control', 'public, max-age=300'); next(); };

app.get('/getPostReward', cacheFiveMinutes, async function (req, res) {
	
	if (typeof req.query.user!= "undefined" && req.query.user!=null
		&& typeof req.query.url!= "undefined" && req.query.url!=null){
		var user = req.query.user;
		var url = req.query.url;
		console.log('url:'+url);
		//grab specific reward type for user and post
		var token_count = await getPostRewardFunc(user, url, "Post");
		res.send({token_count: token_count});
	}else{
		res.send({token_count: 0});
	}
});

/* end point for retrieving a post's full AFIT Pay reward */
app.get('/getPostFullAFITPayReward', cacheFiveMinutes, async function (req, res) {
	
	if (isText(req.query.user) && isText(req.query.url)){
		var user = req.query.user;
		var url = req.query.url;
		
		//for the full AFIT rewards, grab only permalink portion without the community and author name
		url = url.substring(url.lastIndexOf('/')+1);
		console.log('url:'+url);
		//grab specific reward type for user and post
		var token_count = await getPostRewardFunc(user, url, "Full AFIT Payout");
		res.send({token_count: token_count});
	}else{
		res.send({token_count: 0});
	}
});


/* Scoring rules and factors — keep in sync with actifitvoter/curation-bot.js and config.json */
const REWARD_SCORING_RULES = {
	activity: [[4999,0],[5999,0.20],[6999,0.35],[7999,0.50],[8999,0.65],[9999,0.80],[10000,1.00],[149999,1.00],[150000,0]],
	content:  [[99,0],[399,0.20],[799,0.35],[1199,0.50],[1599,0.65],[1999,0.80],[2000,1.00]],
	media:    [[0,0],[1,0.2],[2,0.4],[3,0.6],[4,0.8],[5,1]],
	upvotes:  [[0,0],[10,0.2],[20,0.4],[30,0.6],[50,0.8],[100,1]],
	comments: [[0,0],[2,0.2],[4,0.4],[6,0.6],[8,0.8],[10,1]]
};
const REWARD_SCORING_FACTORS = { activity: 25, content: 10, media: 10, upvotes: 10, comments: 10, rank: 25, moderator: 10 };
const REWARD_MIN_AFIT_ELIG = 5000;

/* end point for estimating a user's AFIT reward for their latest activity post.
   Returns the actual rewarded amount if the curation bot has already processed the post,
   otherwise runs the scoring formula against live Hive post data to produce an estimate. */
app.get('/getEstimatedReward', async function(req, res) {
	if (!isText(req.query.user)) {
		return res.send({ error: 'user param required' });
	}

	const username = req.query.user.toLowerCase().replace('@', '');

	try {
		// 1. Latest verified post for this user
		const latestPost = await db.collection('verified_posts')
			.findOne({ author: username }, { sort: { date: -1 } });

		if (!latestPost) {
			return res.send({ estimated_afit: 0, status: 'no_post' });
		}

		const postUrl  = `/@${latestPost.author}/${latestPost.permlink}`;
		const postDate = latestPost.date;

		// 2. If curation bot already ran for this post, return the real number
		const existingReward = await db.collection('token_transactions')
			.findOne({ user: username, reward_activity: 'Post', url: postUrl });

		if (existingReward) {
			return res.send({
				estimated_afit: parseFloat(existingReward.token_count.toFixed(4)),
				already_rewarded: true,
				post_url: postUrl,
				post_date: postDate
			});
		}

		// 3. Check AFIT balance eligibility before doing expensive calls
		const userInfo   = await grabUserTokensFunc(username);
		const tokenCount = parseFloat(userInfo.tokens);
		if (tokenCount < REWARD_MIN_AFIT_ELIG) {
			return res.send({ estimated_afit: 0, already_rewarded: false, status: 'insufficient_afit', post_url: postUrl, post_date: postDate });
		}

		// 4. Fetch Hive post content, replies, and moderator list in parallel
		const [hivePost, hiveReplies, moderatorList] = await Promise.all([
			utils.hive.api.getContentAsync(latestPost.author, latestPost.permlink),
			utils.hive.api.getContentRepliesAsync(latestPost.author, latestPost.permlink),
			moderatorsListFunc()
		]);

		// 5. Activity score — use live step count from app if provided, else fall back to post metadata
		const stepCount    = (req.query.steps && parseInt(req.query.steps) > 0)
			? parseInt(req.query.steps)
			: (latestPost.json_metadata && latestPost.json_metadata.step_count) || 0;
		const activityScore = utils.calcScore(REWARD_SCORING_RULES.activity, REWARD_SCORING_FACTORS.activity, stepCount);

		// 6. Content score — plain-text length of post body
		// The node answering with an error object or a string is a TRANSIENT upstream
		// fault, not a scoreable post. Defaulting to {} would ship an authoritative
		// -looking score_breakdown with contentScore/upvoteScore/moderatorScore all 0 -
		// a materially understated AFIT estimate presented as fact. This handler already
		// has a clean error path (see the catch at the end), so say so instead.
		// `typeof === 'object'` is not enough: an RPC error answer ({error:{code:-32000}})
		// is also an object. A real post always carries a string body - which this
		// handler needs anyway to score content - so that is the honest test.
		if (!hivePost || typeof hivePost !== 'object' || Array.isArray(hivePost)
			|| hivePost.error || typeof hivePost.body !== 'string'){
			console.log('getEstimatedReward: node returned no usable post for ' + latestPost.author + '/' + latestPost.permlink);
			return res.send({ error: 'post data unavailable', status: 'node_unavailable' });
		}
		const post = hivePost;
		const bodyText     = (post.body || '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
		const contentScore  = utils.calcScore(REWARD_SCORING_RULES.content, REWARD_SCORING_FACTORS.content, bodyText.length);

		// 7. Media score — user images from verified post metadata (capped at 5)
		const imgList   = (latestPost.json_metadata && Array.isArray(latestPost.json_metadata.image)) ? latestPost.json_metadata.image : [];
		const imgCount  = Math.min(imgList.length, 5);
		const mediaScore = utils.calcScore(REWARD_SCORING_RULES.media, REWARD_SCORING_FACTORS.media, imgCount);

		// 8. Upvote score
		const netVotes    = post.net_votes || 0;
		const upvoteScore  = utils.calcScore(REWARD_SCORING_RULES.upvotes, REWARD_SCORING_FACTORS.upvotes, netVotes);

		// 9. Comment score — replies with meaningful content (> 50 chars)
		// Array.isArray, not `|| []`: the guard has to reject a TRUTHY non-array, which
		// is what the node returns when it errors or answers with an object. `|| []`
		// only substitutes for null/undefined, so it passed the bad value straight
		// through and .filter threw - observed live in app-error.log on 2026-10-12.
		const replies = Array.isArray(hiveReplies) ? hiveReplies : [];
		const qualifyingComments = replies
			.filter(c => c && (c.body || '').replace(/\s+/g, ' ').trim().length > 50).length;
		const commentScore = utils.calcScore(REWARD_SCORING_RULES.comments, REWARD_SCORING_FACTORS.comments, qualifyingComments);

		// 10. Moderator upvote score
		const modNames       = moderatorList.map(m => m.name);
		const activeVotes    = Array.isArray(post.active_votes) ? post.active_votes : [];
		const hadModVote     = activeVotes.some(v => v && modNames.includes(v.voter) && v.voter !== username);
		const moderatorScore = hadModVote ? REWARD_SCORING_FACTORS.moderator : 0;

		// 11. User rank score
		const rankData      = await calcRank({ params: { user: username }, query: {} }, '');
		const userRank      = parseFloat(rankData.user_rank) || 0;
		const userRankScore = userRank * REWARD_SCORING_FACTORS.rank / 100;

		// 12. Total estimated AFIT
		const estimatedAfit = activityScore + contentScore + mediaScore + upvoteScore + commentScore + moderatorScore + userRankScore;

		return res.send({
			estimated_afit: parseFloat(estimatedAfit.toFixed(4)),
			already_rewarded: false,
			post_url: postUrl,
			post_date: postDate,
			score_breakdown: {
				activity:  parseFloat(activityScore.toFixed(2)),
				content:   parseFloat(contentScore.toFixed(2)),
				media:     parseFloat(mediaScore.toFixed(2)),
				upvotes:   parseFloat(upvoteScore.toFixed(2)),
				comments:  parseFloat(commentScore.toFixed(2)),
				moderator: moderatorScore,
				user_rank: parseFloat(userRankScore.toFixed(2))
			}
		});

	} catch (err) {
		console.error('getEstimatedReward error:', err);
		return res.send({ error: 'failed to calculate estimate' });
	}
});

/* end point for returning total number of rewarded tokens to charities based upon user activity, along with unique user count who donated */
app.get('/getCharityRewards', async function(req, res) {

	try {
		let results = await db.collection('token_transactions').aggregate([
			{
				$match: {reward_activity:'Charity Post'}
			},
			{
			   $group:
				{
				   _id: null,
				   tokens_distributed: { $sum: "$token_count" },
				   user_count: { $sum: 1 }
				}
			}
		   ]).toArray();
		res.send(results);
		console.log(results);
	} catch (err) {
		console.log('getCharityRewards error:', err.message);
		res.send([]);
	}

});



/* end point for returning full payout posts data */
app.get('/getFullAFITPayPosts', async function(req, res) {

	try {
		let results = await db.collection('token_transactions').find(
			{"reward_activity": "Full AFIT Payout"}).sort({'date': -1}).limit(1000).toArray();
		res.send(results);
		console.log(results);
	} catch (err) {
		console.log('getFullAFITPayPosts error:', err.message);
		res.send([]);
	}

});

/* end point for returning total number of AFIT tokens paid in return for full AFIT pay along with matching STEEM + SBD */
app.get('/getFullAFITPayStats', async function(req, res) {

	try {
		let results = await db.collection('token_transactions').aggregate([
			{
				$match: {"reward_activity": "Full AFIT Payout"}
			},
			{
			   $group:
				{
					_id: null,
					afit_tokens: { $sum: "$token_count" },
					orig_sbd_amount: { $sum: "$orig_sbd_amount" },
					orig_steem_amount: { $sum: "$orig_steem_amount" },
					orig_sp_amount: { $sum: "$orig_sp_amount" },
					transaction_count: { $sum: 1 }
				}
			}
		   ]).toArray();
		res.send(results);
		console.log(results);
	} catch (err) {
		console.log('getFullAFITPayStats error:', err.message);
		res.send([]);
	}

});


/* end point for capturing moderator activity on a specific date and for a specific period (defaults today and a single day activity) */
app.get('/moderatorActivity', async function(req, res) {
	let moderatorsList = await moderatorsListFunc();
	
	//default today
	var startDate = moment(moment().utc().startOf('date').toDate()).format('YYYY-MM-DD');
	if (req.query.targetDate){
		startDate = moment(moment(req.query.targetDate).utc().startOf('date').toDate()).format('YYYY-MM-DD');
	}
	//default single day, at most 31
	const days = isNaN(req.query.days) ? 1 : Math.max(0, Math.min(req.query.days, 31));
	var endDate = moment(moment(startDate).utc().subtract(days, 'days').toDate()).format('YYYY-MM-DD');
	console.log("startDate:"+startDate+" endDate:"+endDate);
	
	try {
		let results = await db.collection('team').aggregate([
			{
				$match:
				{
					title:'moderator',
					status:'active'
				}
			},
			{
				$lookup:
				{
					from: "token_transactions",
					localField: "name",
					foreignField: "user",
					as: "moderatorActivity"
				}
			},
			{
				$project:
				{
					'_id':0,
					items:
					{
						$filter: {
							input: "$moderatorActivity",
							as: "singleEntry",
							cond: { $and: [
								{ "$lte": ["$$singleEntry.date", new Date(startDate)] },
								{ "$gt": ["$$singleEntry.date", new Date(endDate)] }
							] }
						}
					}
				}
			}
		   ]).toArray();
		res.send(results);
		console.log(results);
	} catch (err) {
		console.log('moderatorActivity error:', err.message);
		res.send([]);
	}

});


/* end point for capturing moderator activity stats during last week */
app.get('/moderatorWeeklyStats', async function(req, res) {
	let moderatorsList = await moderatorsListFunc();
	
	//console.log(moment().utc().startOf('date').day());
	//return;
	//default today
	var startDate = moment(moment().utc().startOf('date').toDate()).format('YYYY-MM-DD');
	
	//make sure stats cover up to 1 week
	let days = moment().utc().startOf('date').day();
	
	//need to fetch last week data if properly set
	if (req.query.priorWeek){
		startDate = moment(moment(startDate).utc().subtract(days, 'days').toDate()).format('YYYY-MM-DD');
		days = 7;
	}
	
	var endDate = moment(moment(startDate).utc().subtract(days, 'days').toDate()).format('YYYY-MM-DD');
	console.log("startDate:"+startDate+" endDate:"+endDate);
	
	try {
		let results = await db.collection('team').aggregate([
			{
				$match:
				{
					title:'moderator',
					status:'active'
				}
			},
			{
				$lookup:
				{
					from: "token_transactions",
					localField: "name",
					foreignField: "user",
					as: "moderatorActivity"
				}
			},
			{
				$project:
				{
					'_id':0,
					items:
					{
						$filter: {
							input: "$moderatorActivity",
							as: "singleEntry",
							cond: { $and: [
								{ "$lte": ["$$singleEntry.date", new Date(startDate)] },
								{ "$gt": ["$$singleEntry.date", new Date(endDate)] },
								{ "$in": ["$$singleEntry.reward_activity", ["Moderator Comment", "Post Vote"]] }
							] }
						}
					}
				}
			},
		   ]).toArray();
		res.send(results);
		console.log(results);
	} catch (err) {
		console.log('moderatorWeeklyStats error:', err.message);
		res.send([]);
	}

});


/* end point to grab current AFIT token price */
app.get('/exchangeAFITPrice', async function(req, res) {
	
	console.log('exchangeAfitPrice:'+exchangeAfitPrice);
	res.send(exchangeAfitPrice);
});

/* end point to grab current AFIT token price */
app.get('/curAFITPrice', async function(req, res) {
	//let curAFITPrice = await db.collection('afit_price').find().sort({'date': -1}).limit(1).next();
	let curAFITPrice = {
		_id: 1,
		//market price, for showing what AFIT is worth (wallet values); pricing uses the floored one
		unit_price_usd: exchangeAfitPrice.afitHiveMarketUsdPrice,
		date: exchangeAfitPrice.lastUpdated
	}
	console.log('curAfitPrice:'+curAFITPrice.unit_price_usd);
	res.send(curAFITPrice);
});

/*
 * Returns the caller's own resolved client IP, as express derives it from the
 * `trust proxy` setting. Used to confirm the per-box trust_proxy_hops is correct
 * across the mixed fleet (Cloudflare VPS = 2, Heroku = 1): the IP shown should be
 * the real visitor, not a Cloudflare edge (104.x/172.x) or a proxy (127.0.0.1).
 * Exposes only the caller's own address, no internal topology, so it is safe to
 * keep in place.
 */
app.get('/whoami', function(req, res) {
	res.send({ ip: req.ip });
});

/* handles the process of creating accounts*/
const proceedAccountCreation = async function (req){
	//let's create the account now
	let accountCreated = false;
	let transStored = false;
	accountCreated = await utils.createAccount(req.query.new_account, req.query.new_pass, req.query.cur_bchain);
	if (accountCreated){
		transStored = await storeSignupTransaction(req);
		//proceed only if a proper referrer was sent
		if (typeof req.query.referrer != 'undefined' && req.query.referrer != 'undefined' && req.query.referrer != null){
			if (!req.query.promo_proceed || (req.query.promo_proceed && req.query.referrer_reward)){
				await storeReferralReward(req);
			}
		}
	}
	console.log('account created:'+accountCreated);
	return accountCreated;
}

/* handles saving data related to signup to db */
const storeSignupTransaction = async function (req){
	console.log('reward new user');
	let result = false;
	//setup new reward transaction for user
	let new_transaction = {
		account_name: req.query.new_account,
		usd_invest: parseFloat(req.query.usd_invest),
		steem_invest: parseFloat(req.query.steem_invest),
		afit_reward: parseFloat(req.query.afit_reward),
		memo: req.query.memo,
		account_created: true,
		payment_confirmed: true,
		confirming_tx: req.query.confirming_tx,
		promo_code: req.query.promo_code,
		promo_used: req.query.promo_proceed,
		signup_reward: req.query.signup_reward,
		date: new Date(),
	}
	// who handed out the earned code, kept apart from `referrer` (no referral share)
	if (typeof req.query.earned_code_owner === 'string' && req.query.earned_code_owner) {
		new_transaction['earned_code_owner'] = req.query.earned_code_owner;
	}
	// the ad campaign of a campaign promo code, for reporting. Only the internal recordSignup
	// path sets req.promoCampaign; a client query on the legacy routes cannot.
	if (typeof req.promoCampaign === 'string' && req.promoCampaign) {
		new_transaction['promo_campaign'] = req.promoCampaign;
	}
	
	
	
	
	if (typeof req.query.referrer != 'undefined' && req.query.referrer != 'undefined' && req.query.referrer != null){
		
		new_transaction['referrer'] = req.query.referrer;
		// never NaN, even in this record (see storeReferralReward)
		new_transaction['referrer_afit_reward'] = utils.finiteAmount(req.query.afit_reward * config.referrerBonus) || 0;
		
		//calculate proper referral reward based on user data
		
		//user rank component
		if (!req.params){
			req.params = new Object();
		}
		req.params.user = req.query.referrer;	
		let ref_rank_obj = await calcRank(req, '');
		let ref_rank = JSON.parse(ref_rank_obj);
		//let ref_rank = await ref_rank_obj.json();
		if (ref_rank){
			new_transaction['referrer_cur_rank'] = ref_rank.user_rank;
		}
		
		//afit amount component
		let user_info = await grabUserTokensFunc(req.query.referrer);
		if (user_info){
			new_transaction['referrer_cur_afit'] = user_info.tokens;
		}
		
		//afitx component
		let userHasAFITX = usersAFITXBal.find(entry => entry.account === req.params.user);
			
		if (userHasAFITX){
			new_transaction['referrer_cur_afitx'] = userHasAFITX.balance;
		}
		
	}
	
	if (typeof req.query.email != 'undefined' && req.query.email != 'undefined' && req.query.email != '' && req.query.email != null){
		new_transaction['email'] = req.query.email;
	}
	
	//make sure we're not double storing referral
	let query = { 
		account_name: req.query.new_account,
		referrer: req.query.referrer,
	};
	
	try{
	  let transaction = await db.collection('signup_transactions')
			.replaceOne(query, new_transaction, { upsert: true });
	  result = true;
	}catch(e){
	  console.log(e);
	  result = false;
	}
	
	//also store this properly into user balance
	// The amount must be a real number. Before the signup routes capped afit_reward
	// (promoSignupAfitReward / capSignupAfitReward, Aug 2026), a signup without it stored
	// token_count: NaN - and every balance is a SUM of token_count, so that one row turned
	// the user's whole AFIT balance into NaN (13 signups, May-July 2026). This guard keeps
	// any future caller from doing that again. Not recorded is recoverable (logged for a
	// manual payout); a NaN row poisons the balance.
	const signupAfitReward = utils.finiteAmount(req.query.afit_reward);
	const signupRewardValid = signupAfitReward !== null && signupAfitReward >= 0;
	if (!signupRewardValid){
		console.log('signup reward NOT recorded for ' + req.query.new_account + ': afit_reward is not a valid amount (' + req.query.afit_reward + ')');
	}
	if (signupRewardValid && (!req.query.promo_proceed || (req.query.promo_proceed && req.query.signup_reward))){
	
		new_transaction = {
			user: req.query.new_account,
			reward_activity: 'Signup Reward',
			token_count: signupAfitReward,
			date: new Date(),
			steem_invest: parseFloat(req.query.steem_invest),
			usd_invest: parseFloat(req.query.usd_invest),
			note: 'Successful Signup',
		}
		
		// once per account; also raises the cached balance, so the reward shows at once
		const reward = await afitBalance.creditRewardOnce(db, req.query.new_account, signupAfitReward, new_transaction,
			{ user: req.query.new_account, reward_activity: 'Signup Reward' }, 'signup-reward');
		result = reward.recorded;
		if (reward.credited) {
			utils.sendNotification(db, req.query.new_account, 'actifit', 'receive_afit', 'payment', 'You received "' + signupAfitReward + ' AFIT" for signing up with Actifit', 'https://actifit.io/'+req.query.new_account+'/wallet');
		}
		console.log(result);
	}
	return result;
}


/* function handles saving referral info and reward if the signup came through a referral */
const storeReferralReward = async function (req){
	console.log('reward referrer');
	//setup new reward transaction for user
	let refRewarded = false;
	// a NaN token_count poisons the referrer's whole balance (see storeSignupTransaction)
	const referralAmount = utils.finiteAmount(req.query.afit_reward * config.referrerBonus);
	if (referralAmount === null || referralAmount < 0){
		console.log('referral reward NOT recorded for ' + req.query.referrer + ': amount is not valid');
		return false;
	}
	let new_transaction = {
		user: req.query.referrer,
		reward_activity: 'Signup Referral',
		token_count: referralAmount,
		date: new Date(),
		referred: req.query.new_account,
		note: 'Referral reward for signup of user '+req.query.new_account,
	}
	
	// once per referred account; also raises the referrer's cached balance at once
	const reward = await afitBalance.creditRewardOnce(db, req.query.referrer, referralAmount, new_transaction,
		{ user: req.query.referrer, reward_activity: 'Signup Referral', referred: req.query.new_account }, 'signup-referral');
	refRewarded = reward.recorded;
	if (reward.credited) {
		utils.sendNotification(db, req.query.referrer, 'actifit', 'receive_afit', 'payment', 'You received "' + referralAmount + ' AFIT" for referring '+req.query.new_account+' to Actifit', 'https://actifit.io/'+req.query.referrer+'/wallet');
	}
	
	console.log('success');
	return refRewarded;
};

// The account a deposit must be sent to, per engine (config key names only; never logged).
function afitDepositAccount(exchangeType) {
	return exchangeType === 'SE' ? config.steem_engine_actifit_se : config.hive_engine_actifit_he;
}

// Credit one Hive-Engine AFIT deposit (a transfer to the Actifit account) into the user's
// Actifit wallet, exactly ONCE per chain transaction, whichever of /confirmAFITSEBulk and
// /confirmAFITSEReceipt gets there first and however many requests race. The ledger row is
// written first, only if no row with the same {user, se_trx_ref} exists (backed by the
// unique index afit_deposit_unique); only the request that actually inserted it raises the
// balance, with an atomic $inc. Both paths used to read-check-replaceOne the balance, and the
// bulk job credited before writing its de-duplication row, so the two could both credit.
// Returns afitBalance.creditAfit's result ({ok, duplicate, reason, balance}).
// waitMs: how long to wait for the user's AFIT lock (the bulk job passes a short wait and
// skips busy users; the next run retries them).
async function creditAfitDeposit(user, trx, exchangeType, waitMs = 30000) {
	if (typeof user !== 'string' || !user || !trx) return { ok: false, reason: 'invalid_deposit' };
	// a plain AFIT tokens_transfer from this user to the Actifit receiving account, with a
	// well-formed quantity - see afit_balance.depositError
	const invalid = afitBalance.depositError(trx, { user: user, receivingAccount: afitDepositAccount(exchangeType) });
	if (invalid) return { ok: false, reason: invalid };
	const ref = trx.transactionId;
	const amount = afitBalance.depositQuantity(trx.quantity);
	let date = new Date(trx.timestamp * 1000); //timestamp linux convert to seconds first
	if (isNaN(date.getTime())) date = new Date();
	const row = {
		reward_activity: 'Move AFIT ' + exchangeType + ' to Actifit Wallet',
		se_trx_ref: ref,
		exchange: exchangeType,
		date: date,
	};
	const locked = await withAfitLock(user, () => afitBalance.creditAfit(db, user, amount, row, {
		dedupe: { user: user, se_trx_ref: ref },
		context: 'afit-deposit',
	}), waitMs);
	if (locked.busy) return { ok: false, reason: 'busy' };
	return locked.value;
}

app.get('/confirmAFITSEBulk', adminOpsLimit, async function(req,res){
	if (!adminOpsTokenOk(req)) { return res.send({}); }
	//let's call the service by S-E

	let bchain = (req.query&&req.query.bchain?req.query.bchain:'HIVE');

	let url = new URL(config.hive_engine_trans_acct_his);
	if (bchain == 'STEEM'){
		url = new URL(config.steem_engine_trans_acct_his);
	}
	let exchangeType = 'HE';
	if (bchain == 'STEEM'){
		exchangeType = 'SE';
	}
	//console.log(config.steem_engine_trans_acct_his_lrg);
	//connect with our service to confirm AFIT received to proper wallet
	try{
		//15s timeout so an unreachable/slow history node fails fast instead of hanging the request
		let se_connector = await fetch(url, { signal: AbortSignal.timeout(15000) });
		let trx_entries = await se_connector.json();
		if (!Array.isArray(trx_entries)){
			throw new Error('unexpected account history response');
		}

		// One entry at a time, awaited. This was trx_entries.forEach(async ...): nothing waited
		// for the credits (the response went out while they were still running) and any
		// rejection inside escaped as an unhandled rejection.
		let credited = 0;
		let notDeposits = 0;
		const receivingAccount = afitDepositAccount(exchangeType);
		for (const entry of trx_entries){
			let user = entry && entry.from;
			// only plain AFIT transfers into the receiving account are deposits; everything
			// else in its history (outgoing transfers, stakes, other tokens) is skipped
			if (afitBalance.depositError(entry, { receivingAccount: receivingAccount })){
				notDeposits += 1;
				continue;
			}
			if (user != config.steem_engine_actifit_se && user != config.hive_engine_actifit_he){
				try{
					// short lock wait: the caller has a 60s timeout, and a busy user is simply
					// retried by the next run (nothing was recorded)
					const result = await creditAfitDeposit(user, entry, exchangeType, 2000);
					if (result.ok){
						credited += 1;
						console.log('success adding ' + result.amount + ' AFIT deposit to ' + user + ' balance');
					}else if (!result.duplicate){
						// not recorded, so the next run retries it
						console.log('confirmAFITSEBulk: deposit ' + (entry && entry.transactionId) + ' for ' + user + ' not credited - ' + result.reason);
					}
				}catch(err){
					console.log(err);
				}
			}
		}
		console.log('confirmAFITSEBulk: ' + credited + ' new deposit(s) credited, ' + notDeposits + ' history entr(ies) that are not deposits skipped');

		res.write(JSON.stringify({'status': 'done updating AFIT SE moves'}));
		res.end();

	}catch(err){
		//respond on failure (history fetch/parse error) instead of leaving the request hanging
		console.log(err);
		if (!res.headersSent){
			res.status(500).send({'error': 'confirmAFITSEBulk failed', 'detail': String(err && err.message || err)});
		} else {
			try { res.end(); } catch(e) {}
		}
	}
})

app.get('/availableTipBalance', async function (req, res){
	if (!req.query || !req.query.user){
		res.send({})
		return;
	}
	let dt = await db.collection('tip_balance').findOne({user: req.query.user});
	res.send(dt);
})

//function handles the process of confirming AFIT S-E receipt into proper account, and increases AFIT amount held in power mode
app.get('/confirmAFITSEReceipt', checkHdrs, async function(req,res){
	if (!req.query.user){
		res.send('{}');
	}else{
		//keeping request alive to avoid timeouts
		let intID = setInterval(function(){
			res.write(' ');
		}, 6000);
		// afit_amount stays 0 in the response, as it always has been (the credited amount
		// was assigned to a shadowing inner variable); kept so the response does not change
		let afit_amount = 0;
		let found_entry = false;
		try{
			let bchain = (req.query&&req.query.bchain?req.query.bchain:'HIVE');
			//attempt to find matching transaction
			let targetUser = req.query.user;
			let exchangeType = 'HE';
			if (bchain == 'STEEM'){
				exchangeType = 'SE';
			}
			// a valid deposit by this user in the receiving account's history (see
			// utils.confirmSEAFITReceived); creditAfitDeposit checks it again
			let match_trx = await utils.confirmSEAFITReceived(targetUser, bchain);
			console.log(match_trx);
			//we found a match
			if (match_trx){
				found_entry = true;
				// exactly once per chain transaction (see creditAfitDeposit): a repeated call,
				// or one racing /confirmAFITSEBulk, finds the row and leaves the balance alone
				let result;
				try{
					result = await creditAfitDeposit(targetUser, match_trx, exchangeType);
				}catch(err){
					console.log(err);
					result = { ok: false, reason: 'error' };
				}
				if (result.ok){
					console.log('success adding AFIT tokens to user balance');
				}else if (result.duplicate){
					// Transaction already exists; do nothing to avoid double-crediting tokens
					console.log('Transaction already recorded, skipping balance update.');
				}else{
					console.log('confirmAFITSEReceipt: not credited for ' + targetUser + ' - ' + result.reason);
					res.write(JSON.stringify({'error': 'Error adding AFIT tokens to user balance'}));
					res.end();
					return;
				}
			}
		}catch(err){
			console.log(err);
		}finally{
			//we're done, let's clear our running interval (on every path: a timer left running
			//after res.end() wrote to a finished response)
			clearInterval(intID);
		}
		//send response with confirming AFIT power up
		let status = 'success';
		if (!found_entry){
			status = 'error';
			afit_amount = '';
		}
		res.write(JSON.stringify({'afit_se_power': status, 'afit_amount': afit_amount}));
		res.end();
	}
});


/* function handles the processing of a buy order */
app.get('/processBuyOrder', async function(req, res){
	return securityDisabled(res, '/processBuyOrder');
	if (typeof req.query.user !== 'string' || !req.query.user) {
		res.send({'error':'generic error'});
		return;
	}
	// one AFIT operation per user at a time (see withAfitLock); an exception answers
	// {error} instead of escaping the async handler
	try {
		const locked = await withAfitLock(req.query.user, () => processBuyOrder(req, res));
		if (locked.busy) res.send({'error': AFIT_BUSY_ERROR});
	} catch (err) {
		console.log('processBuyOrder failed - ' + (err && err.message ? err.message : err));
		if (!res.headersSent) res.send({'error': 'Error performing buy action'});
	}
});

async function processBuyOrder(req, res){
	if (!req.query.user || !req.query.product_id) {
		//make sure all params are sent
		res.send({'error':'generic error'});
	}else{
		let user = req.query.user;
		let product_id = req.query.product_id;
		let access_token;
		
		//fetch product info
		let product = await grabProductInfo (product_id);
		if (!product){
			res.send({'error': 'Product not found'});
			return;
		}
		
		//confirm proper AFIT token balance. Test against product price
		let user_info = await grabUserTokensFunc (user);
		console.log(user_info);
		let cur_user_token_count = parseFloat(user_info.tokens);
		
		let price_options = product.price;
		let price_options_count = price_options.length;
		let item_price = 0;
		let item_currency = 'AFIT';
		let actifit_percent_cut = 10;
		for (let i=0; i < price_options_count; i++){
			let entry = price_options[i];
			item_price = entry.price;
			item_currency = entry.currency;
			actifit_percent_cut = entry.actifit_percent_cut;
		}
		
		if (cur_user_token_count < item_price){
			res.send({'error': 'Account does not have enough AFIT funds'});
			return;
		}
		
		//product.provider = 'actifit.test.provider';
		
		//perform transaction
		let productBuyTrans = {
			reward_activity: 'Buy Product',
			buyer: user,
			seller: product.provider,
			product_id: product_id,
			product_type: product.type,
			product_price: item_price,
			note: 'Bought Product '+product.name+ ' by '+product.provider,
			date: new Date(),
		}
		// take the AFIT atomically (only while the balance still covers it), then the ledger
		// row; every failure below gives it back (afitBalance.debitAfit / undoDebit)
		const debit = await afitBalance.debitAfit(db, user, item_price, { ledgerRow: productBuyTrans, context: 'process-buy-order' });
		if (!debit.ok){
			res.send({'error': debit.reason === 'ledger_failed' ? 'Error performing buy action. DB storing issue' : 'Account does not have enough AFIT funds'});
			return;
		}
		// the seller/escrow/profit rows below are ledger-only (their cached balances catch up at
		// the daily rebuild); remove any written so far if a later step fails
		const sellRowIds = [];
		const undoOrder = async () => {
			for (const id of sellRowIds){
				await db.collection('token_transactions').deleteOne({ _id: id })
					.catch((e) => console.log('processBuyOrder: LEDGER ROW NOT REMOVED (manual fix needed) _id ' + id + ' - ' + e.message));
			}
			await afitBalance.undoDebit(db, user, debit, 'process-buy-order');
		};
		
		
		
		//store this in escrow
		let productSellTrans = {
			user: config.escrow_account,//targetAccount,//product.provider,//config.escrow_account,
			reward_activity: 'Sell Product',
			buyer: user,
			seller: product.provider,
			product_id: product_id,
			product_type: product.type,
			product_price: item_price,
			token_count: item_price,
			actifit_percent_cut: actifit_percent_cut,
			note: 'Sold Product '+product.name+ ' to '+user,
			date: new Date(),
		}
		
		//alternatively, send to provider directly
		if (product.type == 'ebook'){
			//close the transaction on the fly, no need to put in escrow. Rewards goes to seller
			productSellTrans.user = product.provider;
			productSellTrans.token_count = parseFloat(item_price) * (100 - parseFloat(actifit_percent_cut)) / 100;
		}
		
		try{
			console.log(productSellTrans);
			let transaction = await db.collection('token_transactions').insertOne(productSellTrans);
			sellRowIds.push(transaction.insertedId);
			console.log('success inserting post data');
		}catch(err){
			console.log(err);
			await undoOrder();
			res.send({'error': 'Error performing sell action. DB storing issue'});
			return;
		}

		if (product.type == 'ebook'){
			//also put profit to actifit.profit account
			
			productSellTrans = {
				user: config.sale_profit_account,
				reward_activity: 'Sell Product Profit',
				buyer: user,
				seller: product.provider,
				product_id: product_id,
				product_type: product.type,
				product_price: item_price,
				token_count: parseFloat(item_price) * parseFloat(actifit_percent_cut) / 100,
				actifit_percent_cut: actifit_percent_cut,
				note: 'Sale Profit Product '+product.name+ ' by ' + product.provider + ' to '+user,
				date: new Date(),
			}
			
			try{
				console.log(productSellTrans);
				let transaction = await db.collection('token_transactions').insertOne(productSellTrans);
				sellRowIds.push(transaction.insertedId);
				console.log('success inserting post data');
			}catch(err){
				console.log(err);
				await undoOrder();
				res.send({'error': 'Error performing sell action. DB storing issue'});
				return;
			}

			//we also need to store this transaction alongside an access token that enables this user only to access the download ebook
			access_token = generatePassword(2);
			
			let productTokenTrans = {
				user: user,
				product_id: product_id,
				access_token: access_token,
				enabled: true,
				date: new Date(),
			}
			
			try{
				let transaction = await db.collection('user_product_key').insertOne(productTokenTrans);
				console.log('success inserting access_token');
			}catch(err){
				console.log(err);
				await undoOrder();
				res.send({'error': 'Error performing sell action. DB storing issue'});
				return;
			}

		}

		console.log('new_token_count: ' + debit.balance);
		res.send({'status': 'Success', 'access_token': access_token});
	}
}

/* grab user token entry for user */

const matchProductTrans = async function (user, product_id){
  let token_match = await db.collection('user_product_key').findOne(
	{ user: user, product_id: product_id },
	{ projection: { user: 1, product_id: 1, _id: 0 } }
  );
  console.log(token_match);
  return token_match;
}

const matchAccessToken = async function (user, product_id, access_token){
  let token_match = await db.collection('user_product_key').findOne({user: user, product_id: product_id, access_token: access_token});
  return token_match;
}

app.get("/gadgetBoughtName", async function(req, res) {
	//console.log('gadgetBought');
	//console.log(req.query);
  //check if proper params sent
  if (!req.query.user || !req.query.gadget_name || !req.query.gadget_level) {
	//make sure all params are sent
	return res.send({'error':'generic error'});
  }
  
  let user = req.query.user;
  let gadget_name = req.query.gadget_name;
  let gadget_level = req.query.gadget_level;
  
  //check if the proper access token is valid for this user/product combination
  let gadget_match = await db.collection('user_gadgets').find(
	{ user: user, gadget_name: gadget_name, gadget_level: parseInt(gadget_level)},
	
  ).toArray();
  
  console.log(gadget_match);
  
  //let token_match = await matchProductTrans(user, gadget_id);
  
  res.send(gadget_match);
});


app.get("/gadgetsBoughtByDate", async function(req, res){
	let startDate = moment(moment().utc().startOf('date').toDate()).format('YYYY-MM-DD');
	if (req.query.targetDate){
		startDate = moment(moment(req.query.targetDate).utc().startOf('date').toDate()).format('YYYY-MM-DD');
	}
	let endDate = moment(moment(startDate).utc().subtract(1, 'days').toDate()).format('YYYY-MM-DD');
	let gadgets = await db.collection('user_gadgets').find(
		{
			date_bought:{
				$lte: new Date(startDate),
				$gt: new Date(endDate)
			}
		}).toArray();
	let usersArray = [];
	for (let i=0;i<gadgets.length;i++){
		let entry = gadgets[i];
		if (!usersArray.includes(entry.user)){
			usersArray.push(entry.user);
		}
	}
	console.log(usersArray);
	//, 'entries': gadgets
	res.send({'totalGadgets': gadgets.length, 'uniqueUsers': usersArray.length});
});

app.get("/gadgetsBoughtByDateDetails", async function(req, res){
	let startDate = moment(moment().utc().startOf('date').toDate()).format('YYYY-MM-DD');
	if (req.query.targetDate){
		startDate = moment(moment(req.query.targetDate).utc().startOf('date').toDate()).format('YYYY-MM-DD');
	}
	let endDate = moment(moment(startDate).utc().subtract(1, 'days').toDate()).format('YYYY-MM-DD');
	let gadgets = await db.collection('user_gadgets').find(
		{
			date_bought:{
				$lte: new Date(startDate),
				$gt: new Date(endDate)
			}
		}).toArray();
	let usersArray = [];
	for (let i=0;i<gadgets.length;i++){
		let entry = gadgets[i];
		if (!usersArray.includes(entry.user)){
			usersArray.push(entry.user);
		}
	}
	console.log(usersArray);
	//, 'entries': gadgets
	res.send({'totalGadgets': gadgets.length, 'uniqueUsers': usersArray.length, 'gadgets': gadgets});
});

app.get("/friendships", async function(req, res){
	let gadgets = await db.collection('friends').find().toArray();
	res.send(gadgets);
});

app.get("/pendingFriendships", async function(req, res){
	let friendRequests = await db.collection('user_requests').find({status: 'pending'}).toArray();
	res.send(friendRequests);
});

app.get("/userRequests", async function(req, res){
	let gadgets = await db.collection('user_requests').find().toArray();
	res.send(gadgets);
});


app.get("/activeGadgets", async function(req, res) {
  //let gadget_match = await db.collection('user_gadgets').find({ status: "active"}).toArray();
  let gadget_match = await db.collection('user_gadgets').aggregate([
						{ $match: { status: "active" } },
						{ $lookup:{
									from: "products",
									/*let: { "user_gadget_id": "$gadget" },
									pipeline: [
										{ $addFields: {gadgetId: { $toObjectId: "$$user_gadget_id" }}},//not supported in mongodb < 4
										{ $match: { $expr: { $eq: [ "$_id", "$user_gadget_id" ] } } }
									],*/
									localField: "gadget",
									foreignField: "_id",
									as: "productdetails"
								} 
						},
						
					]).toArray();
  console.log(gadget_match);
  res.send(gadget_match);
});

// Cosmetics a user shows now (Snow Globe frame). Public read; a bare array, [] for an unknown
// user or none, never a 404 (Android v0.18.1 reads this shape on Profile and Share).
const cosmeticsReadRateLimit = rateLimit({ windowMs: 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false, keyGenerator: clientIpKey });
app.get('/activeCosmetics/:user', cosmeticsReadRateLimit, async function(req, res) {
	try {
		res.json(await cosmetics.activeCosmetics(db, req.params.user));
	} catch (err) {
		console.error('activeCosmetics failed', err && err.message);
		res.status(500).json([]);
	}
});

// The per-report caps on stacked gadget boosts, as the voter applies them. Public read; caps {}
// when unknown.
app.get('/gadgetBoostCaps', cosmeticsReadRateLimit, async function(req, res) {
	try {
		res.json(await gadgetBoostCaps.currentCaps(db));
	} catch (err) {
		console.error('gadgetBoostCaps failed', err && err.message);
		res.status(500).json({ caps: {}, until: null });
	}
});

app.get("/nonConsumedGadgetsByUser/:user", async function(req, res) {
  //let gadget_match = await db.collection('user_gadgets').find({ status: "active"}).toArray();
	let targetUser = req.params.user.replace('@','');
	let aTargetUser = '@'+targetUser;
	let gadget_match = await db.collection('user_gadgets').find({ user: { $in: [targetUser, aTargetUser]}, status : {$ne:'consumed'} }).toArray();		
	res.send(gadget_match);
});

app.get("/consumedGadgetsByUser/:user", async function(req, res) {
  //let gadget_match = await db.collection('user_gadgets').find({ status: "active"}).toArray();
	let targetUser = req.params.user.replace('@','');
	let aTargetUser = '@'+targetUser;
	let gadget_match = await db.collection('user_gadgets').find({ user: { $in: [targetUser, aTargetUser]}, status: "consumed" }).toArray();		
	res.send(gadget_match);
});

app.get("/activeGadgetsByUserApp/:user", async function(req, res) {
  //let gadget_match = await db.collection('user_gadgets').find({ status: "active"}).toArray();
	let targetUser = req.params.user.replace('@','');
	let aTargetUser = '@'+targetUser;
	let gadget_match = await db.collection('user_gadgets').find({ user: { $in: [targetUser, aTargetUser]}, status: "active" }).toArray();			
	let gadget_match_benefic = await db.collection('user_gadgets').find({ benefic: { $in: [targetUser, aTargetUser]}, status: "active" }).toArray();					
	res.send({'own': gadget_match});
});

app.get("/activeGadgetsByUser/:user", async function(req, res) {
  //let gadget_match = await db.collection('user_gadgets').find({ status: "active"}).toArray();
	let targetUser = req.params.user.replace('@','');
	let aTargetUser = '@'+targetUser;
	let gadget_match = await db.collection('user_gadgets').find({ user: { $in: [targetUser, aTargetUser]}, status: "active" }).toArray();			
	let gadget_match_benefic = await db.collection('user_gadgets').find({ benefic: { $in: [targetUser, aTargetUser]}, status: "active" }).toArray();					
	res.send({'own': gadget_match, 'benefic': gadget_match_benefic});
});

app.get("/boughtGadgetCountByUser/:user", async function(req, res) {
  //let gadget_match = await db.collection('user_gadgets').find({ status: "active"}).toArray();
  let targetUser = req.params.user.replace('@','');
  let aTargetUser = '@'+targetUser;
  let gadget_match = await db.collection('user_gadgets').aggregate([
						{ $match: { user: { $in: [targetUser, aTargetUser]} } },
						{
						   $group:
							{
							   _id: {gadget: "$gadget", status: "$status"},
							   /*tokens_distributed: { $sum: "$tokens" },*/
							   /*active_count: { $sum: }*/
							   count: { $sum: 1 }
							}
						}
					]).toArray();
  //console.log(gadget_match);
  res.send(gadget_match);
});




app.get("/gadgetBought", async function(req, res) {
	//console.log('gadgetBought');
	//console.log(req.query);
  //check if proper params sent
  if (![req.query.user, req.query.gadget_id].every(isText)) {
	//make sure all params are sent
	return res.send({'error':'generic error'});
  }
  
  let user = req.query.user;
  let gadget_id;
  try {
	  gadget_id = new ObjectId(req.query.gadget_id);
  } catch (e) {
	  res.send({'error':'Invalid gadget ID format'});
	  return;
  }
  
  //check if the proper access token is valid for this user/product combination
  let gadget_match = await db.collection('user_gadgets').find(
	{ user: user, gadget: gadget_id },
	{ user: 1, date_bought: 1 }
  ).toArray();
  
  //console.log(gadget_match);
  
  //let token_match = await matchProductTrans(user, gadget_id);
  
  res.send(gadget_match);
});

// A gadget id as the database writes it (24 lower-case hex): the activation checks compare ids
// as strings, so a second spelling of one id must not get through.
function isGadgetId(id) {
	return typeof id === 'string' && /^[0-9a-f]{24}$/.test(id);
}

// Activation runs one at a time per user, so the active-gadget cap cannot be raced
async function withGadgetActivateLock(user, fn) {
	const lock = await acquireUserLock('gadget-activate', String(user), 5000);
	if (!lock) return ({'error': 'Another gadget action is in progress, please try again', 'reason': 'busy'});
	try {
		return await fn();
	} finally {
		await lock.release();
	}
}

// Age assurance (18+): a flagged account switches nothing on. Called after the signed
// transaction is verified. The friend is not checked: a flagged account has no session and its
// payouts are skipped. An answer to send, or null.
async function gadgetAgeRefusal(user) {
	const own = await ageFlaggedSafe(user);
	if (own === null) return ({'error': 'Error activating gadget'});
	return own ? ({'error': 'Product not found'}) : null;
}

// A banned account switches nothing on; answered before its transaction is used.
async function gadgetBanRefusal(user) {
	const ban = await banCheck.status(user);
	if (ban === null) return ({'error': 'Error activating gadget'});
	return ban.banned ? GADGET_BAN_REFUSAL : null;
}

async function performActivateMultiTrx(req){
	const refused = await gadgetBanRefusal(req.params.user);
	if (refused) return refused;
	return withGadgetActivateLock(req.params.user, () => performActivateMultiTrxLocked(req));
}

async function performActivateMultiTrxLocked(req){
	let user = req.params.user;
	let gadgets = req.params.gadgets
	
	//make sure friend and user are different
	if (req.params.benefic && gadgetExtras.isSelf(user, req.params.benefic)){
		return({'error': 'User & friend cannot be the same account'});
		
	}
	
	// every id must be a valid gadget id, checked before the signed transaction is used
	// (an invalid one used to throw midway, after some were already switched on)
	// (lower-case hex only: ObjectId.isValid also takes upper case, and the same gadget spelled
	// two ways would pass the duplicate and gift checks below)
	if (!String(gadgets).split('-').every(isGadgetId)) return ({'error': 'Product not found'});

	// at most gadget_max_active_per_user switched on at once (checked before the signed
	// transaction is used, so a refusal does not burn it)
	const cap = await gadgetRules.activeCapCheck(db, user, String(gadgets).split('-').length, parseInt(config.gadget_max_active_per_user));
	if (!cap.ok) return ({'error': cap.error, 'reason': cap.reason});
	const plan = await activationPlan(user, String(gadgets).split('-'), req.params.benefic);
	if (plan.error) return plan;

	console.log('activateGadget');
	let ver_trx = await utils.verifyGadgetTransaction(user, gadgets, 'activate-gadget', req.params.trxID, req.params.bchain, db, req.params.benefic || '');
	console.log(ver_trx);
	//ensure proper transaction
	if (!ver_trx){
		return({status: 'error'});
		//return;
	}
	const ageRefusal = await gadgetAgeRefusal(user);
	if (ageRefusal) return ageRefusal;
	
	let gadget_entries = req.params.gadgets.split('-');
	let err = '';
	for (let i = 0; i < gadget_entries.length; i++) {
		// Find item to activate and proceed activating
		let gadget = new ObjectId(gadget_entries[i]);
		const isGift = plan.giftIds.has(gadget_entries[i]);
		let gadget_match = await boughtRowFor(user, gadget, isGift, !!req.params.benefic);

		if (gadget_match) {
			gadget_match.status = "active";
			gadget_match.last_updated = new Date(); // Good practice to track activation time

			if (req.params.benefic && !isGift) {
				gadget_match.benefic = req.params.benefic;
			}

			try {
				// FIX: Replace .save() with .replaceOne() and ADD 'await'
				await db.collection('user_gadgets').replaceOne(
					{ _id: gadget_match._id }, 
					gadget_match, 
					{ upsert: true }
				);
				console.log('Successfully activated gadget: ' + gadget_entries[i]);
				if (req.params.benefic) await gadgetFriendPart(user, gadget_match, req.params.benefic);
			} catch (saveErr) {
				console.error('Error saving gadget status:', saveErr);
			}
			
		} else {
			err = 'Product not found';
			console.log('Product not found for ID: ' + gadget_entries[i]);
		}
	}
	if (err != ''){
		return ({'error': err});
	}else{
		return ({'status': 'success'});
	}
}
//end point handles activating multi bought gadgets/
app.get('/activateMultiGadgetKeychain/:user/:gadgets/:trxID/:bchain/:benefic?', async function (req, res) {
	console.log('multi gadget activate keychain')
	let conf_trx = await utils.findVerifyTrx(req, db);
	if (!conf_trx || conf_trx.error){
		res.send({status: 'error'});
		return;
	}		
	let outc = await performActivateMultiTrx(req);
	res.send(outc);
	
});

//end point handles activating multi bought gadgets/
app.get('/activateMultiGadget/:user/:gadgets/:blockNo/:trxID/:bchain/:benefic?', async function (req, res) {
		
	let outc = await performActivateMultiTrx(req);
	res.send(outc);
	
});

// The friend part of switching on a bought gadget with a friend (benefic). Any product but a
// gift_pair names the friend as beneficiary, as before. A gift_pair gives the friend their own
// copy and a gift notice instead, and the buyer's row keeps the friend as `gifted_to`; it never
// gets `benefic` (activationPlan), so no beneficiary boost on top. The copy is active only if the friend is under
// their active cap and has no active copy of that gadget (the voter consumes one row per
// gadget), else it waits as bought. A gift copy itself never gives another: no chaining.
// Called after the row is saved as active, so it never throws.
async function gadgetFriendPart(user, row, benefic) {
	try {
		const product = await db.collection('products').findOne({ _id: row.gadget });
		if (!gadgetExtras.isGiftPair(product)) {
			utils.sendNotification(db, benefic.replace('@', ''), user, 'gadget_beneficiary', 'friendship',
				'User ' + user + ' has set you as reward beneficiary for one of their gadgets!', 'https://actifit.io/' + user);
			return;
		}
		const friend = gadgetExtras.giftFriend(benefic);
		if (!friend || row.source === 'gift') return;
		// under the friend's own activation lock, so a gift and their own activation (or two
		// gifts) cannot both see "no active copy"; busy = the copy waits as bought (no waiting,
		// so two users gifting each other cannot deadlock)
		const friendLock = await acquireUserLock('gadget-activate', friend, 0);
		let given = false, active = false;
		try {
			if (friendLock) {
				const cap = await gadgetRules.activeCapCheck(db, friend, 1, parseInt(config.gadget_max_active_per_user));
				const twin = await db.collection('user_gadgets').findOne({ user: { $in: [friend, '@' + friend] }, gadget: row.gadget, status: 'active' });
				active = cap.ok && !twin;
			}
			given = await gadgetExtras.giveGiftCopy(db, user, row, friend, active ? 'active' : 'bought');
		} finally {
			if (friendLock) await friendLock.release();
		}
		if (given) {
			await db.collection('user_gadgets').updateOne({ _id: row._id }, { $set: { gifted_to: friend } });
			utils.sendNotification(db, friend, user, 'gadget_gift', 'friendship',
				gadgetExtras.giftNotice(user, product, row.span, active), 'https://actifit.io/market');
		}
	} catch (err) {
		console.log('gadget friend part: ' + user + ' -> ' + benefic + ' row ' + row._id + ' NOT done (manual fix needed) - ' + (err && err.message));
	}
}

// Checked before the signed transaction is used. Refuses: a gadget the user already has active
// (the voter consumes one active row per gadget, so a second would boost twice) or listed twice;
// for a gift_pair switched on with a friend, a friend name that cannot be a Hive account, or
// holding only gift copies (a gift is not given on); without a friend, a copy the user bought
// (friend_required: only a received gift copy switches on alone). An error answer, or { giftIds }: the ids
// that are gift_pair products, whose rows never get `benefic`.
async function activationPlan(user, gadgetIds, benefic) {
	if (new Set(gadgetIds).size !== gadgetIds.length) return { 'error': 'This gadget is already active', 'reason': 'already_active' };
	const ids = gadgetIds.map((id) => new ObjectId(id));
	const owner = { $in: [user, '@' + user] };
	if (await db.collection('user_gadgets').findOne({ user: owner, gadget: { $in: ids }, status: 'active' })) {
		return { 'error': 'This gadget is already active', 'reason': 'already_active' };
	}
	const gifts = await db.collection('products').find({ _id: { $in: ids }, gift_pair: true }, { projection: { _id: 1 } }).toArray();
	const giftIds = new Set(gifts.map((g) => String(g._id)));
	if (benefic && giftIds.size && !gadgetExtras.giftFriend(benefic)) return { 'error': 'Friend account name is not valid', 'reason': 'invalid' };
	// with a friend the user's own copy is shared; alone, only a copy they were given switches on
	// (a bought copy is always shared, a received one never given on)
	for (const g of gifts) {
		if (!(await db.collection('user_gadgets').findOne({ user, gadget: g._id, status: 'bought', source: benefic ? { $ne: 'gift' } : 'gift' }))) {
			return benefic ? { 'error': 'A gadget you were given cannot be gifted on', 'reason': 'invalid' }
				: { 'error': 'Choose a friend to share this gadget with', 'reason': 'friend_required' };
		}
	}
	return { giftIds };
}

// The bought row to switch on. A gift_pair gadget: the user's own copy with a friend, only a
// received copy alone (never a fallback to a bought one, even if activationPlan's view went stale).
// Any other gadget: a gift copy first, then any.
async function boughtRowFor(user, gadget, isGiftPair, withFriend) {
	const q = { user, gadget, status: 'bought' };
	const preferred = await db.collection('user_gadgets').findOne({ ...q, source: isGiftPair && withFriend ? { $ne: 'gift' } : 'gift' });
	return preferred || (isGiftPair ? null : await db.collection('user_gadgets').findOne(q));
}

/* activates one bought gadget, once its activate-gadget transaction is in verified_tx */
async function performActivateTrx(req){
	const refused = await gadgetBanRefusal(req.params.user);
	if (refused) return refused;
	return withGadgetActivateLock(req.params.user, () => performActivateTrxLocked(req));
}

async function performActivateTrxLocked(req){
	let user = req.params.user;
	let gadget = req.params.gadget;
	
	//make sure friend and user are different
	if (req.params.benefic && gadgetExtras.isSelf(user, req.params.benefic)){
		return ({'error': 'User & friend cannot be the same account'});
	}
	
	if (!isGadgetId(gadget)) return ({'error': 'Product not found'});
	const cap = await gadgetRules.activeCapCheck(db, user, 1, parseInt(config.gadget_max_active_per_user));
	if (!cap.ok) return ({'error': cap.error, 'reason': cap.reason});
	const plan = await activationPlan(user, [gadget], req.params.benefic);
	if (plan.error) return plan;
	const isGift = plan.giftIds.has(String(gadget));

	console.log('activateGadget');
	let ver_trx = await utils.verifyGadgetTransaction(user, gadget, 'activate-gadget', req.params.trxID, req.params.bchain, db, req.params.benefic || '');
	console.log(ver_trx);
	//ensure proper transaction
	if (!ver_trx){
		return ({status: 'error'});
	}
	const ageRefusal = await gadgetAgeRefusal(user);
	if (ageRefusal) return ageRefusal;
	
	// find item to activate and proceed activating
	gadget = new ObjectId(gadget);
	let gadget_match = await boughtRowFor(user, gadget, isGift, !!req.params.benefic);

	if (gadget_match) {
		gadget_match.status = "active";
		gadget_match.last_updated = new Date();

		if (req.params.benefic && !isGift) {
			gadget_match.benefic = req.params.benefic;
		}

		try {
			// FIX: Replace .save() with .replaceOne() and ADD 'await'
			await db.collection('user_gadgets').replaceOne(
				{ _id: gadget_match._id }, 
				gadget_match, 
				{ upsert: true }
			);
			if (req.params.benefic) await gadgetFriendPart(user, gadget_match, req.params.benefic);
			
			// Only report success after the DB write is confirmed
			return ({ 'status': 'success' });
		} catch (err) {
			console.error('Error activating gadget:', err);
			return ({ 'error': 'Database update failed' });
		}
	} else {
		return ({ 'error': 'Product not found' });
	}
}

//end point handles activating a bought gadget via keychain / on-device signing: the
//transaction is first confirmed on chain (findVerifyTrx with ?operation=)
app.get('/activateGadgetKeychain/:user/:gadget/:trxID/:bchain/:benefic?', async function (req, res) {
	try {
		let conf_trx = await utils.findVerifyTrx(req, db);
		if (!conf_trx || conf_trx.error){
			res.send({status: 'error'});
			return;
		}
		let outc = await performActivateTrx(req);
		res.send(outc);
	} catch (err) {
		console.log('activateGadgetKeychain failed - ' + (err && err.message ? err.message : err));
		if (!res.headersSent) res.send({'error': 'Error activating gadget'});
	}
});

//NOTICE: deprecated in favor of activateMultiGadget
//end point handles activating a bought gadget
app.get('/activateGadget/:user/:gadget/:blockNo/:trxID/:bchain/:benefic?', async function (req, res) {
	let outc = await performActivateTrx(req);
	res.send(outc);
});

async function performDeactivateTrx(req){
	let user = req.params.user;
	let gadget = req.params.gadget;
	
	//ensure proper transaction
	let ver_trx = await utils.verifyGadgetTransaction(user, gadget, 'deactivate-gadget', req.params.trxID, req.params.bchain, db);
	if (!ver_trx){
		return ({status: 'error'});
		
	}
	// find item to deactivate/revert and proceed
	gadget = new ObjectId(gadget);
	let gadget_match = await db.collection('user_gadgets').findOne({ 
		user: user, 
		gadget: gadget, 
		status: "active" 
	});

	if (gadget_match) {
		gadget_match.status = "bought";
		gadget_match.last_updated = new Date(); // Update timestamp

		try {
			// FIX: Replace .save() with .replaceOne() and ADD 'await'
			await db.collection('user_gadgets').replaceOne(
				{ _id: gadget_match._id }, 
				gadget_match, 
				{ upsert: true }
			);
			
			return ({ 'status': 'success' });
		} catch (dbErr) {
			console.error('Error updating gadget status:', dbErr);
			return ({ 'error': 'Database update failed' });
		}
	} else {
		return ({ 'error': 'Product not found' });
	}
	
}

//end point handles deactivating bought gadget via keychain
app.get('/deactivateGadgetKeychain/:user/:gadget/:trxID/:bchain', holdGateByParam, async function (req, res) {
	let conf_trx = await utils.findVerifyTrx(req, db);
	if (!conf_trx || conf_trx.error){
		res.send({status: 'error'});
		return;
	}

	let outc = await performDeactivateTrx(req);
	res.send(outc);	
});

//end point handles deactivating a bought gadget
app.get('/deactivateGadget/:user/:gadget/:blockNo/:trxID/:bchain', holdGateByParam, async function (req, res) {
	let outc = await performDeactivateTrx(req);
	res.send(outc);
});


app.get("/productBought", async function(req, res) {
	console.log('productBought');
	console.log(redactForLog(req.query));
  //check if proper params sent
  if (![req.query.user, req.query.product_id].every(isText)) {
	//make sure all params are sent
	return res.send({'error':'generic error'});
  }
  
  let user = req.query.user;
  let product_id = req.query.product_id;
  
  //check if the proper access token is valid for this user/product combination
  let token_match = await matchProductTrans(user, product_id);
  
  res.send(token_match);
});

app.get("/productBoughtToken", async function(req, res) {
  //check if proper params sent
  if (![req.query.user, req.query.access_token, req.query.product_id].every(isText)) {
	//make sure all params are sent
	return res.send({'error':'generic error'});
  }
  
  let user = req.query.user;
  let access_token = req.query.access_token;
  let product_id = req.query.product_id;
  
  //check if the proper access token is valid for this user/product combination
  let token_match = await matchAccessToken(user, product_id, access_token);
 
  res.send(token_match);
});


app.get("/validatePassForDownload", fundsPassRetired);

/* Issues the logged-in user a NEW download token for a product they bought, so the ebook
 * can be downloaded again. The account comes from the login session only. A fresh token
 * (not the stored one re-enabled) means any token handed out before is dead from now on. */
const reissueDownloadRateLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false, keyGenerator: clientIpKey });
app.get("/reissueDownloadToken", reissueDownloadRateLimit, checkHdrs, keyRotationGate, async function(req, res) {
	const user = req.user._id;
	const product_id = req.query.product_id;
	if (typeof product_id !== 'string' || product_id.trim() === '') {
		res.send({ 'error': 'generic error' });
		return;
	}
	try {
		let token_match = await db.collection('user_product_key').findOne({ user: user, product_id: product_id });
		if (!token_match) {
			res.send({ 'error': 'Access token record not found' });
			return;
		}
		const access_token = crypto.randomBytes(24).toString('hex');
		await db.collection('user_product_key').updateOne(
			{ _id: token_match._id },
			{ $set: { access_token: access_token, enabled: true, last_updated: new Date() } }
		);
		res.send({ 'success': 'success', 'access_token': access_token });
	} catch (err) {
		console.error('Error updating access token:', err);
		res.status(500).send({ 'error': 'Database update failed' });
	}
});

/* function handles providing user for proper access to download ebook, while enforcing CORS */

app.get("/downEbook", async function(req, res) {
  //check if proper params sent
  if (![req.query.user, req.query.access_token, req.query.product_id].every(isText)) {
	//make sure all params are sent
	return res.send({'error':'generic error'});
  }
  
	let user = req.query.user;
	let access_token = req.query.access_token;
	let product_id = req.query.product_id;

	// check if the proper access token is valid for this user/product combination
	let token_match = await matchAccessToken(user, product_id, access_token);

	if (!token_match) {
		console.log('not found');
		res.send({ error: "access not permitted" });
		return;
	}

	if (!token_match.enabled) {
		console.log('found disabled');
		res.send({ error: "user access not permitted" });
		return;
	}

	// need to set download to disabled to prevent future unauthorized access
	token_match.enabled = false;
	token_match.last_used = new Date(); // Track when the token was consumed

	try {
		// FIX: Replace .save() with .replaceOne() and ADD 'await'
		// Using the unique _id ensures we update the exact token used
		await db.collection('user_product_key').replaceOne(
			{ _id: token_match._id },
			token_match,
			{ upsert: true }
		);
		
		console.log('Access token successfully consumed/disabled');
		// Proceed with the file download logic here...
		
	} catch (err) {
		console.error('Database Error during token consumption:', err);
		return res.status(500).send({ error: "System error processing access" });
	}

  const fileName = config.ebook1
  const filePath = config.ebook1pathofficlive + fileName
  
  const fs = require('fs');
  
  		
  const path = require('path');
  console.log(__dirname);
  let pathname = path.join(__dirname, filePath);
  console.log(pathname);
  //return;

  // Check if file specified by the filePath exists 
  fs.access(pathname, (err) => {
	  if (!err) {
		console.log('match ebook');
		res.writeHead(200, {
          "Content-Type": "application/pdf",
          "Content-Disposition": "attachment; filename=" + fileName
        });
        fs.createReadStream(filePath).pipe(res);
		return;
	  }
	  console.log(err);
	  console.log('ebook does not exist');
	  res.writeHead(400, {"Content-Type": "text/plain"});
      res.end("ERROR File does not exist");
	});
 
})
 
 
/*
 * Signup AFIT reward ceiling.
 *
 * IMPORTANT: this must be anchored to the amount actually observed on chain
 * (utils.confirmPaymentReceived records it on req.verified_payment), never to
 * a client-supplied figure. usd_invest is never validated anywhere -- a caller
 * that inflates both usd_invest and afit_reward would otherwise lift its own
 * ceiling and mint arbitrary AFIT, which matters because /app/confirmPayment
 * has no shared secret in front of it.
 *
 * Mirrors the web client's getMatchingAFIT(): one "lot" per $5 paid (minimum
 * one), each lot worth up to 100 AFIT, and never more than the paid USD buys
 * at the current AFIT price.
 */
const SIGNUP_AFIT_USD_PER_LOT = 5;
const SIGNUP_AFIT_PER_LOT = 100;
const PROMO_MAX_AFIT_REWARD_DEFAULT = 100;

/* USD price of one unit of the currency the user actually paid in */
const cryptoUsdPrice = function (currency) {
	const cur = (currency || '').toUpperCase();
	if (cur === 'HBD' || cur === 'SBD') {
		//dollar-pegged tokens
		return 1;
	}
	if (cur === 'HIVE') {
		return exchangeAfitPrice.afitHiveLastUsdPrice / exchangeAfitPrice.afitHiveLastPrice;
	}
	if (cur === 'STEEM') {
		return exchangeAfitPrice.afitSteemLastUsdPrice / exchangeAfitPrice.afitSteemLastPrice;
	}
	return NaN;
};

/*
 * Cap a requested reward against the verified payment. Returns the requested
 * value untouched when it is already within the ceiling. Returns 0 when no
 * verified payment is available, since without one there is nothing to justify
 * a reward on the paid path.
 */
const capSignupAfitReward = function (requestedReward, verifiedPayment) {
	const requested = parseFloat(requestedReward);
	if (!isFinite(requested) || requested <= 0) {
		return 0;
	}
	if (!verifiedPayment || !isFinite(parseFloat(verifiedPayment.amount))) {
		console.log('no verified payment recorded; refusing signup afit_reward of ' + requested);
		return 0;
	}
	const unitUsd = cryptoUsdPrice(verifiedPayment.currency);
	const afitUsdPrice = parseFloat(exchangeAfitPrice.afitHiveLastUsdPrice);
	if (!isFinite(unitUsd) || unitUsd <= 0 || !isFinite(afitUsdPrice) || afitUsdPrice <= 0) {
		console.log('cannot price ' + verifiedPayment.currency + '; refusing signup afit_reward of ' + requested);
		return 0;
	}
	const verifiedUsd = parseFloat(verifiedPayment.amount) * unitUsd;
	const lots = Math.max(1, Math.floor(verifiedUsd / SIGNUP_AFIT_USD_PER_LOT));
	const ceiling = Math.floor(Math.min(verifiedUsd / afitUsdPrice, SIGNUP_AFIT_PER_LOT * lots));
	if (requested > ceiling) {
		console.log('capping signup afit_reward from ' + requested + ' to ' + ceiling
			+ ' (verified ' + verifiedPayment.amount + ' ' + verifiedPayment.currency + ')');
		return ceiling;
	}
	return requested;
};

/*
 * Promo signups pay nothing, so there is no on-chain amount to anchor to. The
 * amount must therefore come from the promo record, not the request body.
 * Existing promo documents only carry boolean gates (signup_reward /
 * referrer_reward), so fall back to a server-side maximum rather than trusting
 * whatever the caller asked for.
 */
const promoSignupAfitReward = function (promoMatch, requestedReward) {
	const maxAllowed = parseFloat(config.promoMaxAfitReward) > 0
		? parseFloat(config.promoMaxAfitReward)
		: PROMO_MAX_AFIT_REWARD_DEFAULT;
	const fromRecord = parseFloat(promoMatch && promoMatch.signup_reward_amount);
	if (isFinite(fromRecord) && fromRecord >= 0) {
		return Math.min(fromRecord, maxAllowed);
	}
	const requested = parseFloat(requestedReward);
	if (!isFinite(requested) || requested <= 0) {
		return 0;
	}
	if (requested > maxAllowed) {
		console.log('capping promo afit_reward from ' + requested + ' to ' + maxAllowed);
		return maxAllowed;
	}
	return requested;
};

/* rate limiter for the app-facing signup route (no shared secret to gate it) */
const appSignupRateLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false, keyGenerator: clientIpKey });

/*
 * Handles confirming payment receipt, then proceeds with account creation,
 * reward and delegation. Shared by two routes -- see the registrations below.
 */
const handleConfirmPayment = async function(req,res){
	req.query = { ...req.body };
	if (req.query.confirm_payment_token != config.confirmPaymentToken){
	//if (false){
		res.send('{}');
	}else{
		let paymentReceivedTx = '';
		let accountCreated = false;
		let spToDelegate = 10;
		//keeping request alive to avoid timeouts
		let intID = setInterval(function(){
			res.write(' ');
		}, 6000);
		try{
			//check if promo code was sent, and confirm against available promo codes
			if (req.query.promo_code && typeof req.query.promo_code !== 'string'){
			  res.write(JSON.stringify({'paymentReceivedTx':'', 'accountCreated': false, 'reason': 'invalid_promo_code'}));
			  res.end();
			}else if (req.query.promo_code){
			  //Atomically claim one entry up front so two concurrent requests with the
			  //same single-use code cannot both proceed (a read-then-decrement left a
			  //double-spend window). The claim+restore below keeps the entry only on a
			  //successful creation: a failed attempt gives it back, so a failed try
			  //still never burns the link (incident 2026-10-12).
			  let promo_match = await db.collection('signup_promo_codes').findOneAndUpdate(
				  // earned codes are only redeemed through signupWithKeys (their caps and owner checks
				  // live there); retired-route codes (assigned, no source) are never redeemed
				  { code: req.query.promo_code, entries: { $gt: 0 }, source: { $ne: 'earned' }, $and: [signupWithKeys.promoNotExpired(Date.now()), signupWithKeys.notLegacyAssigned] },
				  { $inc: { entries: -1 } },
				  { includeResultMetadata: false }
			  );
			  console.log(promo_match);

			  //distinguish the ways this path can end short so the caller (and support)
			  //can tell them apart instead of one opaque "false"
			  let reason = '';
			  if (!promo_match){
				//the claim matched nothing: either no such code, or it had no entries left
				let existing = await db.collection('signup_promo_codes').findOne({code: req.query.promo_code});
				reason = existing ? 'promo_code_exhausted' : 'invalid_promo_code';
			  }else{
				//we now hold one claimed entry; create the account
				req.query.promo_proceed = true;
				req.query.signup_reward = promo_match.signup_reward;
				req.query.referrer_reward = promo_match.referrer_reward;
				//an earned code (earned_signups.js) refers its owner, never a referrer named in the request
				if (promo_match.assigned_user) req.query.referrer = promo_match.assigned_user;
				//no payment to anchor to on the promo path, so the amount comes from
				//the promo record (or a server-side maximum), never from the request
				req.query.afit_reward = promoSignupAfitReward(promo_match, req.query.afit_reward);
				try {
					accountCreated = await claimAndCreateAccount(req);

					if (accountCreated){
						paymentReceivedTx = req.query.promo_code;
						//delegation is a bonus; its failure must not flip a created account to "failed"
						if (promo_match.delegation) {
							try {
								await utils.delegateToAccount(
									req.query.new_account,
									spToDelegate,
									req.query.cur_bchain
								);
							} catch (delErr) {
								console.error('delegation failed (account still created):', delErr);
							}
						}
					} else {
						reason = 'account_creation_failed';
					}
				} catch (e) {
					console.error('Process error:', e);
					reason = 'account_creation_failed';
				}

				if (!accountCreated){
					//creation failed: give the claimed entry back so the link stays usable
					try {
						await db.collection('signup_promo_codes').updateOne(
							{ _id: promo_match._id },
							{ $inc: { entries: 1 } }
						);
						console.log('restored unused promo entry for ' + req.query.promo_code);
					} catch (err) {
						console.error('Database error restoring promo entry:', err);
					}
				}
			  }
			  res.write(JSON.stringify({'paymentReceivedTx':paymentReceivedTx, 'accountCreated': accountCreated, 'reason': reason}));
			  res.end();
			}else{
			    req.query.promo_proceed = false;
				let reason = '';

				//first step is to ensure memo has not been tampered with, nor has it been claimed before
				//to do that, let's try to find if any signup has been done using this memo
				let memo_used = await db.collection('signup_transactions').findOne({memo: req.query.memo});
				//console.log('memo_used:'+memo_used);
				if (typeof memo_used == "undefined" || memo_used == null){
					//check on which blockchain transaction was sent based on currency
					let bchain = (req.query&&req.query.bchain?req.query.bchain:'');
					if (req.query.sent_cur){
						if (req.query.sent_cur == 'STEEM' || req.query.sent_cur == 'SBD'){
							bchain = 'STEEM';
						}else if (req.query.sent_cur == 'HIVE' || req.query.sent_cur == 'HBD'){
							bchain = 'HIVE';
						}
					}
					paymentReceivedTx = await utils.confirmPaymentReceived(req, bchain, hivePrice);
					console.log('>>>> got TX '+paymentReceivedTx);
					if (paymentReceivedTx != ''){
						req.query.confirming_tx = paymentReceivedTx;
						//anchor the reward to what was actually received on chain
						req.query.afit_reward = capSignupAfitReward(req.query.afit_reward, req.verified_payment);
						console.log(redactForLog(req.query));
						try{
							accountCreated = await claimAndCreateAccount(req);
							if (accountCreated){
								await utils.delegateToAccount(req.query.new_account, spToDelegate, req.query.bchain);
							}else{
								reason = 'account_creation_failed';
							}
						}catch(e){
							console.log(e);
							reason = 'account_creation_failed';
						}
					}else{
						//no matching payment found on-chain within the poll window
						reason = 'payment_not_confirmed';
					}
				}else{
					//this memo was already consumed by an earlier signup
					reason = 'memo_already_used';
				}
				//res.send({'paymentReceivedTx':paymentReceivedTx, 'accountCreated': accountCreated});
				res.write(JSON.stringify({'paymentReceivedTx':paymentReceivedTx, 'accountCreated': accountCreated, 'reason': reason}));
				res.end();
			}
		}catch(err){
			console.log(err);
			//close the response even on an unexpected throw, so the client and the
			//6s keep-alive interval don't hang until socket timeout
			if (!res.writableEnded){
				try{
					res.end(JSON.stringify({'paymentReceivedTx':'', 'accountCreated': false, 'reason': 'server_error'}));
				}catch(endErr){
					console.log(endErr);
				}
			}
		}
		//we're done, let's clear our running interval
		clearInterval(intID);

	}
};

/*
 * Server-to-server route. Caller supplies confirm_payment_token itself -- used
 * by the website, which injects the secret in its own server-side proxy so it
 * is never exposed to the browser.
 */
app.post('/confirmPayment', function (req, res) { return securityDisabled(res, '/confirmPayment'); });

/*
 * App-facing route. The mobile app cannot hold confirmPaymentToken: anything
 * shipped in an APK is extractable, so we inject it here instead and the app
 * sends no secret at all. Rate limited because there is no shared secret in
 * front of it; the real protections are that account creation still requires a
 * matching on-chain payment, promo codes are validated against the database
 * with a decrementing entry count, and afit_reward is now capped server-side.
 */
app.post('/app/confirmPayment', appSignupRateLimit, async function(req,res){
	return securityDisabled(res, '/app/confirmPayment');
	req.body = Object.assign({}, req.body, { confirm_payment_token: config.confirmPaymentToken });
	return handleConfirmPayment(req, res);
});

/*
 * Signup with device-generated keys (signup_with_keys.js). The app sends only public keys.
 * Off until the `settings` doc {_id: 'signup_with_keys', enabled: true} exists; the old
 * confirmPayment routes above stay disabled.
 */
// every campaign-code signup answers captcha_unavailable without these (never log the values)
if (!config.captchaVerifyUrl || !config.captchaVerifySecret) {
	utils.log('signup: captchaVerifyUrl or captchaVerifySecret missing in config; captcha-checked promo codes will be refused', 'api');
}
// Meta Conversions API (promo_campaigns.js): CompleteRegistration from the signup path and
// JoinChallenge from the arena tailer, for consented campaign accounts only; off without
// meta_capi_token + meta_pixel_id
const metaCapi = promoCampaigns.createMetaCapi({
	getConfig: () => config,
	post: (u, body, opts) => axios.post(u, body, opts),
	log: (m) => utils.log(m, 'api'),
});
const promoJoinConversions = promoCampaigns.createJoinConversions({ getDb: () => db, send: metaCapi, log: (m) => utils.log(m, 'api') });
const signupCostUsd = () => (parseFloat(config.signupCostUsd) > 0 ? parseFloat(config.signupCostUsd) : 2.0);
signupWithKeys.registerSignupWithKeysRoutes(app, {
	getDb: () => db,
	// age assurance (18+): an under-18 signup is refused before anything else
	ageGate: ageGate,
	getConfig: () => config,
	log: (m) => utils.log(m, 'api'),
	hiveCall: (method, params) => utils.hiveDatabaseCall(method, params),
	isValidName: utils.isValidHiveAccountName,
	parseKeys: utils.parseSignupPublicKeys,
	// fee only from a claimed token: a paid signup never falls back to burning 3 HIVE
	createAccount: (name, keys) => utils.createHiveAccountWithKeys(name, keys, { allowFee: false }),
	quoteAmount: (cur) => utils.signupQuoteCrypto(cur, hivePrice),
	// same 10% tolerance as signupRequiredCrypto, but `live` says whether the price was real
	requiredAmount: async (cur) => {
		const q = await utils.signupQuoteCrypto(cur, hivePrice);
		return { amount: q.amount * 0.9, live: q.live };
	},
	// fixed server-side reward for the signup cost (not the amount paid), same ceiling as before
	paidAfitReward: () => capSignupAfitReward(SIGNUP_AFIT_PER_LOT, { amount: signupCostUsd(), currency: 'HBD' }),
	// existing promo docs carry no amount: fall back to the server maximum, as the old route allowed
	promoAfitReward: (promo) => promoSignupAfitReward(promo,
		parseFloat(config.promoMaxAfitReward) > 0 ? parseFloat(config.promoMaxAfitReward) : PROMO_MAX_AFIT_REWARD_DEFAULT),
	// earned codes (earned_signups.js): refused while the feature is off or the owner is
	// banned/phishing-listed, and capped per day overall and per owner
	earned: earnedSignups.createRedemptionGuard({
		getDb: () => db, getConfig: () => config,
		// an age-restricted (18+) owner's code is refused like a blocked owner's
		isBlocked: ageGate.orRestricted((u) => phishingAccounts.isPhishingAccount(u)),
		log: (m) => utils.log(m, 'api'),
	}),
	// the signup RC delegation (what utils.delegateToAccount(name, 10, 'HIVE') does), called
	// directly: delegateRC answers an Error instead of throwing, so judge the result here
	delegate: async (name) => promoCampaigns.broadcastOk(
		await utils.delegateRC(config.pay_account, config.pay_account_posting_key, [name], config.rc_delegation_new_signup)),
	// promo submits need a reCAPTCHA v3 token (signup_with_keys.js judges the score)
	verifyCaptcha: verifyCaptchaToken,
	// Meta Conversions API CompleteRegistration; off without meta_capi_token + meta_pixel_id
	onPromoCreated: metaCapi,
	recordSignup: async (s) => {
		const req = { params: {}, promoCampaign: s.promo_campaign || undefined, query: {
			new_account: s.new_account,
			memo: s.memo,
			referrer: s.referrer || undefined,
			email: s.email || undefined,
			afit_reward: s.afit_reward,
			confirming_tx: s.confirming_tx,
			usd_invest: s.promo ? 0 : signupCostUsd(),
			steem_invest: s.verified_amount,
			promo_code: s.promo ? s.promo.code : undefined,
			promo_proceed: !!s.promo,
			earned_code_owner: s.earned_code_owner || undefined,
			signup_reward: s.signup_reward,
			referrer_reward: s.referrer_reward,
		} };
		const stored = await storeSignupTransaction(req);
		if (req.query.referrer && (!s.promo || s.referrer_reward)) {
			await storeReferralReward(req);
		}
		return stored;
	},
}, { ipOf: clientIpKey,
	offerLimiter: rateLimit({ windowMs: 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false, keyGenerator: clientIpKey }) });

// Where people stop on a campaign link (signup_steps.js): anonymous daily counts, in /admin/promoReport.
// Always the same empty answer: it tells nothing about a code, and the page doesn't wait for it.
const signupSteps = signupStepsLib.createSignupSteps({ getDb: () => db });
app.post('/app/signupStep', rateLimit({ windowMs: 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false, keyGenerator: clientIpKey }), async function (req, res) {
	try {
		await signupSteps.count(req.body);
	} catch (err) {
		utils.log('signup step not counted: ' + (err && err.message), 'api');
	}
	res.status(204).end();
});

// Signup watcher (signup_watch.js): one email digest to report_emails for refunds owed,
// rewards not recorded, unmatched payments, low claimed tokens and new signups.
// SECOND_API only, so each item is mailed once. Set signup_watch_enabled: false to stop it.
if (process.env.BOT_THREAD == 'SECOND_API' && !(config.signup_watch_enabled === false || config.signup_watch_enabled === 'false')) {
	const signupWatch = require('./signup_watch').createSignupWatch({
		getDb: () => db,
		getConfig: () => config,
		log: (m) => utils.log(m, 'api'),
		hiveCall: (method, params) => utils.hiveDatabaseCall(method, params),
		// local require: keeps the SMTP transport out of boot, as the arena alerts do
		sendMail: (subject, body, to) => require('./mail').sendPlainMail(subject, body, to),
	});
	const signupWatchCron = config.signup_watch_cron || '*/10 * * * *';
	if (!schedule.scheduleJob(signupWatchCron, () => signupWatch.run())) {
		utils.log('signup watch NOT scheduled: invalid signup_watch_cron ' + JSON.stringify(signupWatchCron), 'api');
	}
}

// Campaign code watcher (promo_watch.js): pauses a campaign code whose signups look like one
// person making many accounts, and mails report_emails. SECOND_API only. Campaign codes stop
// working an hour after its last complete pass, so switching it off switches them off too.
if (process.env.BOT_THREAD == 'SECOND_API' && !(config.promo_watch_enabled === false || config.promo_watch_enabled === 'false')) {
	const promoWatch = require('./promo_watch').createPromoWatch({
		getDb: () => db,
		getConfig: () => config,
		log: (m) => utils.log(m, 'api'),
		sendMail: (subject, body, to) => require('./mail').sendPlainMail(subject, body, to),
	});
	const promoWatchCron = config.promo_watch_cron || '*/10 * * * *';
	if (!schedule.scheduleJob(promoWatchCron, () => promoWatch.run())) {
		utils.log('promo watch NOT scheduled: invalid promo_watch_cron ' + JSON.stringify(promoWatchCron), 'api');
	}
}

// Campaign promo signups (promo_campaigns.js): take the signup RC delegation back from
// campaign accounts inactive for promo_undelegate_inactive_days (30). SECOND_API only and OFF
// unless promo_undelegate_enabled: true; a dry run (logs only) until promo_undelegate_live: true.
if (process.env.BOT_THREAD == 'SECOND_API' && config.promo_undelegate_enabled === true) {
	const promoUndelegator = promoCampaigns.createCampaignUndelegator({
		getDb: () => db,
		getConfig: () => config,
		log: (m) => utils.log(m, 'api'),
		stillDelegated: async (name) => {
			const r = await utils.hiveApiCall('rc_api', 'list_rc_direct_delegations', { start: [config.pay_account, name], limit: 1 });
			const row = r && Array.isArray(r.rc_direct_delegations) ? r.rc_direct_delegations[0] : null;
			return !!(row && row.from === config.pay_account && row.to === name && Number(row.delegated_rc) > 0);
		},
		// same account and key as the signup delegation (utils.delegateToAccount -> delegateRC)
		undelegate: async (names) => {
			const r = await utils.delegateRC(config.pay_account, config.pay_account_posting_key, names, 0);
			if (!promoCampaigns.broadcastOk(r)) throw new Error('RC undelegation was not broadcast');
			return r.id;
		},
	});
	const promoUndelegateCron = config.promo_undelegate_cron || '17 3 * * *';
	if (!schedule.scheduleJob(promoUndelegateCron, () => promoUndelegator.run().catch((e) => utils.log('promo undelegate failed: ' + (e && e.message), 'api')))) {
		utils.log('promo undelegate NOT scheduled: invalid promo_undelegate_cron ' + JSON.stringify(promoUndelegateCron), 'api');
	}
}

// data minimisation: Meta browser ids kept for JoinChallenge go after CAPI_RETENTION_DAYS (always on, api2)
if (process.env.BOT_THREAD == 'SECOND_API') {
	schedule.scheduleJob('41 3 * * *', () => promoCampaigns.purgeExpiredCapi(db)
		.then((n) => { if (n) utils.log('promo capi: removed browser ids from ' + n + ' old signup(s)', 'api'); })
		.catch((e) => utils.log('promo capi purge failed: ' + (e && e.message), 'api')));
}

// Per code / campaign / UTC day report of promo signups (admin token only). IPs never leave
// the server: clusters name them ip-1, net-1. Same data as scripts/promo_report.js.
app.get('/admin/promoReport', adminOpsLimit, async function (req, res) {
	// header only: a token in the URL ends up in access logs
	if (!adminSecretOk(req.headers['x-admin-token'], config.admin_ops_token)) { return res.status(403).send({ error: 'forbidden' }); }
	const days = Math.min(Math.max(parseInt(req.query.days, 10) || 7, 1), 90);
	const campaign = typeof req.query.campaign === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(req.query.campaign) ? req.query.campaign : undefined;
	try {
		res.send(await promoCampaigns.buildPromoReport(db, { days, campaign }));
	} catch (err) {
		utils.log('promo report failed: ' + (err && err.message), 'api');
		res.status(500).send({ error: 'report_failed' });
	}
});

/* core function for discounted account claims and creation */
const claimAndCreateAccount = async function (req){
	let accountClaimed = false;
	let accountCreated = false;
	/*let results = '';
	try{
		results = await utils.getRC(config.account);
		console.log('Current RC: ' + utils.format(results.estimated_pct) + '% ');
		if (results.estimated_pct>50){
			//if we reached min threshold, claim more spots for discounted accounts
			accountClaimed = await utils.claimDiscountedAccount(req.query.cur_bchain);
		}
	}catch(err){
		console.log('error grabbing RC');
	}
	*/
	console.log('discounted account claimed:'+accountClaimed);
	//proceed creating account
	try{
		accountCreated = await proceedAccountCreation(req);
	}catch(err){
		console.log(err);
	}
	return accountCreated;

};

//grab account RC
app.get('/getRC', async function (req, res){
	let result = {};
	try{
		if (req.query && req.query.user){
			result = await utils.getNewRC(req.query.user, req.query.chain);
		}
	}catch(err){
		console.log(err);
	}
	res.send(result);
})

//send notification
app.get('/sendNotification', wrongSecretLimit((req) => req.query[config.verifyNotifParam], () => config.verifyNotifToken), async function(req,res){
	try {
		let passed_var = req.query[config.verifyNotifParam];
		console.log('sendnotification');
		//console.log(passed_var);
		//make sure needed security var is passed, and with proper value
		// constant-time, fail-closed (see adminSecretOk)
		if (!adminSecretOk(passed_var, config.verifyNotifToken)){
			console.log('missing');
			res.send('{}');
			return;
		}
		if (req.query.notifType == 'new_post'){
			//first notify post owner
			await utils.sendNotification(db, req.query.user, req.query.actionTaker, req.query.notifType, 'post', 'You successfully created a new actifit report "' + req.query.title + '" ', 'https://actifit.io/'+req.query.user+'/'+req.query.permlink);
			
			//fetch user friends
			let friends = await getUserFriends(req.query.user);
			//send out a notification for each friend
			for (let i=0;i<friends.length;i++){
				await utils.sendNotification(db, friends[i].friend, req.query.actionTaker, req.query.notifType, 'friendship', 'Your friend ' + req.query.user + ' created a new actifit report "' + req.query.title + '" ', 'https://actifit.io/'+req.query.user+'/'+req.query.permlink);
			}
		}else if (req.query.notifType == 'new_comment'){
			//console.log(req.query.permlink);
			await utils.sendNotification(db, req.query.user, req.query.actionTaker, req.query.notifType, 'comment', 'User "'+req.query.actionTaker+'" left you a comment on your post "' + req.query.title + '" ', 'https://actifit.io/'+req.query.actionTaker+'/'+req.query.permlink);
		}else if (req.query.notifType == 'mention'){
			//console.log(req.query.permlink);
			await utils.sendNotification(db, req.query.user, req.query.actionTaker, req.query.notifType, 'mention', 'User "'+req.query.actionTaker+'" has mentioned you.', 'https://actifit.io/'+req.query.actionTaker+'/'+req.query.permlink);
		}else if (req.query.notifType == 'transfer'){
			//console.log(req.query.permlink);
			await utils.sendNotification(db, req.query.user, req.query.actionTaker, req.query.subType, req.query.notifType, req.query.title, 'https://actifit.io/'+req.query.permlink);
		}else if (req.query.notifType == 'vote'){
			//console.log(req.query.permlink);
			await utils.sendNotification(db, req.query.user, req.query.actionTaker, req.query.notifType, req.query.notifType, 'User "'+req.query.actionTaker+'" has voted your post/comment with a "' + req.query.weight + '%" vote ', 'https://actifit.io/'+req.query.user+'/'+req.query.permlink);
		}else if (req.query.notifType == 'reblog'){
			//console.log(req.query.permlink);
			await utils.sendNotification(db, req.query.user, req.query.actionTaker, req.query.notifType, req.query.notifType, 'User "'+req.query.actionTaker+'" has reblogged your post ', 'https://actifit.io/'+req.query.user+'/'+req.query.permlink);
		}else if (req.query.notifType == 'payment'){
			let msg = '';
			let reflink = 'https://actifit.io/'+req.query.author+'/'+req.query.permlink;
			try {
				if (req.query.subType == 'curation_reward'){
					let reward = await utils.vestsToHivePower(req.query.reward);
					msg = "You have received curation payout of "+parseFloat(reward || 0).toFixed(4)+" HP for your vote on post/comment by "+req.query.author;
				}else if (req.query.subType == 'comment_payout_update'){
					msg = "You have received payout on one of your posts/comments";
				}else if (req.query.subType == 'author_reward'){
					let vesting_payout = await utils.vestsToHivePower(req.query.vesting_payout);
					msg = "You have received payout on one of your posts/comments with the amounts: "+req.query.hbd_payout+" "+req.query.hive_payout+" "+parseFloat(vesting_payout || 0).toFixed(4)+" HP";
				}else if (req.query.subType == 'comment_benefactor_reward'){
					let vesting_payout = await utils.vestsToHivePower(req.query.vesting_payout);
					msg = "You have received payout as beneficiary for post by "+req.query.author + " with payout of " +req.query.hbd_payout+" "+req.query.hive_payout+" "+parseFloat(vesting_payout || 0).toFixed(4)+" HP";
				}else if (req.query.subType == 'return_vesting_delegation'){
					let amount = await utils.vestsToHivePower(req.query.amount);
					msg = "Your cancelled delegation of " + parseFloat(amount || 0).toFixed(4)+" HP " + "has now returned to your account";
					reflink = 'https://actifit.io/'+req.query.author + '/wallet';
				}else if (req.query.subType == 'fill_order'){
					msg = "Your market exchange order of " + req.query.amount_filled+" has been filled by "+req.query.actionTaker+" for "+req.query.amount_received;
					reflink = 'https://actifit.io/'+req.query.user + '/wallet';
				}
				else if (req.query.subType == 'fill_vesting_withdraw'){
					let amount = await utils.vestsToHivePower(req.query.amount);
					msg = "Your power down has completed its weekly payout of " + parseFloat(amount || 0).toFixed(4) +" HP";
					reflink = 'https://actifit.io/'+req.query.user + '/wallet';
				}
			} catch (asyncErr) {
				console.log('Error processing payment notification data:', asyncErr);
				msg = "You have received a payment notification";
			}
			await utils.sendNotification(db, req.query.user, req.query.actionTaker, req.query.subType, req.query.notifType, msg, reflink);
			//console.log(req.query.permlink);
			
		}else if (req.query.notifType == 'hetokens'){
			//console.log(req.query.permlink);
			let msg = 'You have received '+req.query.quantity + ' ' + req.query.symbol + ' from '+req.query.actionTaker + ' with memo ' + req.query.memo ;
			if (req.query.subType == 'issuehetokens'){
				msg = ''+req.query.quantity + ' ' + req.query.symbol + ' have been issued to your wallet from '+req.query.actionTaker
			}
			if (req.query.subType == 'stakehetokens'){
				msg = ''+req.query.quantity + ' ' + req.query.symbol + ' have been staked to your wallet from '+req.query.actionTaker
			}
			await utils.sendNotification(db, req.query.user, req.query.actionTaker, req.query.subType, req.query.notifType, msg, 'https://actifit.io/'+req.query.user+'/wallet');
		}else if (req.query.notifType == 'proposal_pay'){
			//Proposal payout notification when user is a beneficiary or involved in proposal
			let msg = 'You have received a proposal payout: ' + req.query.amount ;
			let reflink = 'https://actifit.io/' + req.query.user + '/wallet';
			try {
				if (req.query.subType == 'proposal_payout'){
					//Direct proposal payout
					msg = 'You have received a proposal payout of ' + req.query.amount + ' HP for proposal "' + req.query.proposal_title + '"';
				} else if (req.query.subType == 'proposal_fund_payout'){
					//Proposal fund related payout
					msg = 'You have received a payout related to proposal "' + req.query.proposal_title + '": ' + req.query.amount + ' HP';
				}
			} catch (asyncErr) {
				console.log('Error processing proposal payout notification:', asyncErr);
				msg = 'You have received a proposal payout: ' + req.query.amount + ' HP';
			}
			await utils.sendNotification(db, req.query.user, req.query.actionTaker, req.query.subType || 'proposal_payout', req.query.notifType, msg, reflink);
		}else{
			res.status(400).send('{error: not supported}');
			return;
		}
		// Wait for all notifications to be saved before responding
		res.send('{status: success}');
	} catch (err) {
		console.error('sendNotification endpoint error:', err);
		res.status(500).send('{error: "Internal server error"}');
	}
});


//query our unique user count across a range - default 30 days
app.get('/findUniqueUsers', async function(req,res){
	let passedDays = 30;
	if (req.query && req.query.days){
		passedDays = parseInt(req.query.days);
		if (isNaN(req.query.days) || !(passedDays >= 0)) return res.send({});
	}
	//today is start date
	
	let startDate = moment(moment().utc().startOf('date').toDate()).format('YYYY-MM-DD');
	//go back in date according to param
	
	let days = passedDays>30?30:passedDays;
	let endDate = moment(moment(startDate).utc().subtract(days, 'days').toDate()).format('YYYY-MM-DD');
	let transQuery = {
		date: {
				$gte: new Date(endDate)
			}
	}
	let postContent = await db.collection('verified_posts').distinct('author', transQuery);
	console.log(postContent.length);
	console.log(postContent);
	res.send({uniqueUserCount: postContent.length, dayRange: days});
	
});

//function handles storing verified actifit posts to add additional security measures they came through our API and to avoid json metadata modifications
app.get('/appendVerifiedPost', wrongSecretLimit((req) => req.query[config.verifyParam], () => config.verifyPostToken), async function(req,res){
	var passed_var = req.query[config.verifyParam];
	//console.log(passed_var);
	//make sure needed security var is passed, and with proper value
	// constant-time, fail-closed (see adminSecretOk)
	if (!adminSecretOk(passed_var, config.verifyPostToken)){
		res.send('{}');
	}else{
		let json_metadata;
		try {
			json_metadata = JSON.parse(req.query.json_metadata);
		} catch (e) {
			res.send('{}');
			return;
		}
		// json_metadata arrives as a JSON string, so the global operator check never saw inside it
		if (typeof req.query.author !== 'string' || typeof req.query.permlink !== 'string'
			|| !json_metadata || typeof json_metadata !== 'object' || Array.isArray(json_metadata)
			|| hasOperatorKey(json_metadata, 0)) {
			console.log('appendVerifiedPost: refused a malformed post record for @' + String(req.query.author).slice(0, 20));
			res.send('{}');
			return;
		}
		let verified_post = {
			author: req.query.author,
			permlink: req.query.permlink,
			json_metadata: json_metadata,
			date: new Date(),
		};
		try{
			let transaction = await db.collection('verified_posts').insertOne(verified_post);
			console.log('success inserting post data');
			res.send('{success}');
		}catch(err){
			console.log(err);
			res.send('{error inserting post data}');
		}
	}
});

//function handles checking and fetching a verified post
app.get('/fetchVerifiedPost', async function(req,res){
	//make sure we have both an author and permlink passed
	if ((typeof req.query.author == 'undefined') || req.query.author == '' ||
		(typeof req.query.permlink == 'undefined') || req.query.permlink == '') {
		res.send('{}');
	}else{
		try{
			let verified_post = await db.collection('verified_posts').findOne({author: req.query.author, permlink: req.query.permlink});
			console.log('found verified post');
			res.send(verified_post);
		}catch(err){
			console.log(err);
			res.send('{}');
		}
	}
});


app.get('/userHasFundsPassSet/:user', fundsPassRetired);
app.post('/setUserFundsPass', fundsPassRetired);
app.get('/confirmPaymentPasswordVerify', fundsPassRetired);


/* end point finding whether user has a pending AFIT token swap */
app.get('/userHasPendingTokenSwap/:user', async function(req, res){
	let user_pending_swap = await db.collection('exchange_afit_steem').findOne({user: req.params.user,upvote_processed: {$in: [null, false, 'false']}},{projection : { _id:0} });
	res.send({user_pending_swap: user_pending_swap});
});

/* end point finding user's historical AFIT token swap */
app.get('/getUserTokenSwapHistory/:user', async function(req, res){
	let user_token_swap_hist = await db.collection('exchange_afit_steem').find({user: req.params.user},{projection : { _id:0} }).sort({'date': -1}).toArray();
	res.send({userTokenSwapHist: user_token_swap_hist});
});

/* end point for getting number of AFIT -> STEEM upvotes pending exchanges */
// banned users' exchanges are left out: the voter never matches them (a banned user's
// posts are never picked for a vote), so they take no place in the queue
app.get('/getPendingTokenSwapTransCount/', async function(req, res){
	let banned_arr = await getBannedAccountsArr();
	let pendingSwap = await db.collection('exchange_afit_steem').countDocuments({upvote_processed: {$ne: true}, user: {$nin: banned_arr}});
	res.send({pendingSwap: pendingSwap});
});


const getBannedAccountsArr = async function (){
	//fetch banned accounts
	let banned_users = await db.collection('banned_accounts').find({ban_status:"active"}, {projection : { user: 1, _id: 0 } }).toArray();
	//console.log(banned_users);
	let banned_arr = banned_users.map(entr => entr.user);
	banned_arr.push('');
	return banned_arr;
}

/* end point for getting exchanges pending upvotes  */
app.get('/getPendingTokenSwapTrans/', async function(req, res){
	// banned users' exchanges are not listed, numbered or counted: the voter never
	// matches them, so they take no place in the queue
	let banned_arr = await getBannedAccountsArr();
	let finalList = await db.collection('exchange_afit_steem').find({upvote_processed: {$ne: true}, user: {$nin: banned_arr}}).sort({'date': 1}).toArray();
	//generate total AFIT value as well
	let afit_count = 0;
	for (let i=0;i<finalList.length;i++){
		finalList[i].order = i+1;
		finalList[i].reward_round = Math.ceil((i+1)/config.max_afit_steem_upvotes_per_session);
		afit_count += +finalList[i].paid_afit
	}
	res.send({pendingTransactions: finalList, count: finalList.length, afit_tokens_pending: afit_count});
	//res.send({pendingTransactions: tokenSwapTrans, count: tokenSwapTrans.length, afit_tokens_pending: afit_count});
});

/* end point for getting exchanges processed upvotes  */
app.get('/getProcessedTokenSwapTrans/', async function(req, res){
	const asked = parseInt(req.query.limit, 10);
	const maxLimit = asked > 0 ? Math.min(asked, 300) : 300;
	let tokenSwapTrans = await db.collection('exchange_afit_steem').find({upvote_processed: true}).sort({'date': -1}).limit(maxLimit).toArray();
	//generate total AFIT value as well
	let afit_count = 0;
	for (let i=0;i<tokenSwapTrans.length;i++){
		afit_count += +tokenSwapTrans[i].paid_afit
	}
	res.send({count: tokenSwapTrans.length, afit_tokens_exchanged: afit_count, pendingTransactions: tokenSwapTrans});
});

app.get('/getUnverifiedFundsAccountList/', fundsPassRetired);
app.get('/getFullFundsAccountList/', fundsPassRetired);

/* end point handling storing transaction for AFIT/STEEM upvote exchange.
 * Authorised by the user's login session (checkHdrs) for that same account. It is not
 * key-rotation gated: it only spends the account's own AFIT on votes for its own reports.
 * (So a session opened with an old key keeps working here until the user logs in with
 * the new one, which ends the other sessions.)
 * It used to accept the account's funds password instead; every funds
 * password is treated as known to the attacker since the 2026-10-21 incident, so it is
 * no longer used here. A per-account lock stops a double submit from paying twice. */
app.post('/performAfitSteemExchange', modActionRateLimit, checkHdrs, async function(req, res){
	const user = req.user._id;
	if (req.body && req.body.user && req.body.user !== user) {
		res.send({'error': 'User mismatch'});
		return;
	}
	if (!req.body || typeof req.body.tokens == 'undefined' || req.body.tokens === '') {
		res.send({'error':'generic error'});
		return;
	}
	let lock = null;
	try {
		// the shared per-user AFIT lock: also serialises this against gadget buys and the
		// balance rebuild (/recalculateUserTokens), which must never run mid-spend
		lock = await acquireUserLock(afitBalance.AFIT_LOCK, user, AFIT_LOCK_WAIT_MS);
		if (!lock) {
			res.send({'error': AFIT_BUSY_ERROR});
			return;
		}
		await performAfitUpvoteExchange(req, res, user, req.body.tokens);
	} catch (err) {
		console.log('performAfitSteemExchange failed for ' + user + ' - ' + (err && err.message ? err.message : err));
		if (!res.headersSent) res.send({'error': 'Error converting AFIT to upvotes'});
	} finally {
		if (lock) await lock.release();
	}
});

// Every path that changes a user's AFIT balance takes ONE per-user lock (key 'afit:<user>'),
// so the balance rebuild (/recalculateUserTokens) can never run in the middle of a spend or
// a credit and undo it, and two spends by one user run one after the other. Callers wait up
// to AFIT_LOCK_WAIT_MS for it. Returns {busy: true} when it could not be had, else
// {value: <what fn returned>}.
const AFIT_LOCK_WAIT_MS = 5000;
const AFIT_BUSY_ERROR = 'Another AFIT transaction for this account is being processed. Please try again in a moment.';
async function withAfitLock(user, fn, waitMs) {
	const lock = await acquireUserLock(afitBalance.AFIT_LOCK, user, waitMs === undefined ? AFIT_LOCK_WAIT_MS : waitMs);
	if (!lock) return { busy: true };
	try {
		return { value: await fn() };
	} finally {
		await lock.release();
	}
}

// One request at a time per user and action (see afit_balance.acquireLock): insertOne on a
// fixed _id is atomic, so a second concurrent caller gets a duplicate-key error. A lock
// older than two minutes is from a crashed request and is replaced. `waitMs` keeps retrying
// for that long before giving up (null = busy).
function acquireUserLock(action, user, waitMs) {
	return afitBalance.acquireLock(db, action + ':' + user, { waitMs: waitMs || 0 });
}

async function performAfitUpvoteExchange(req, res, user, paid_tokens) {
	//confirm proper AFIT token count. Test against our own minimum, and the request's minimum
	// Both numbers must be REAL numbers. A NaN balance passed this check (NaN < x is
	// false), letting an account with a corrupted balance exchange without limit; and
	// a negative `tokens` passed it too, then got recorded as token_count: -(-n) = +n,
	// i.e. it minted AFIT.
	// The amount must be one of the exchange tiers (utils.UPVOTE_EXCHANGE_TIERS - see there:
	// any other amount breaks the voting round or buys a boost at a legacy price).
	// min_afit_for_steem_upvote is a separate minimum BALANCE to hold, checked below.
	const requestedTokens = utils.finiteAmount(paid_tokens);
	if (requestedTokens === null || !utils.UPVOTE_EXCHANGE_TIERS.includes(requestedTokens)){
		res.send({'error': 'Invalid AFIT amount. Choose one of: ' + utils.UPVOTE_EXCHANGE_TIERS.join(', ')});
		return;
	}
	paid_tokens = requestedTokens;
	// The minimum balance comes from config and must be a real number: missing, the check
	// used to compare against undefined and silently pass.
	const minBalance = Number(config.min_afit_for_steem_upvote);
	if (!Number.isFinite(minBalance)){
		console.log('performAfitSteemExchange: min_afit_for_steem_upvote is not configured');
		res.send({'error': 'AFIT exchange is temporarily unavailable'});
		return;
	}
	let user_info = await grabUserTokensFunc (user);
	let cur_user_token_count = utils.finiteAmount(user_info.tokens);
	if (cur_user_token_count === null || cur_user_token_count < minBalance || cur_user_token_count < paid_tokens){
		res.send({'error': 'Account does not have enough AFIT funds in wallet. Minimum required is '+minBalance});
		return;
	}
	
	//check if user already has an unprocessed entry
	let user_pending_swap = await db.collection('exchange_afit_steem').findOne({user: user,upvote_processed: {$in: [null, false, 'false']}});
	if (user_pending_swap){
		res.send({'error': 'You already have a pending AFIT/STEEM upvote exchange. You can only request one per each reward cycle'});
		return;
	}
	
	// Take the AFIT FIRST, in one conditional update: only if the stored balance still covers
	// both the minimum and the amount at this instant (afit_balance.debitAfit), then write the
	// ledger row - the AFIT is given back if that fails. The old read-check-replaceOne let two
	// spenders (this route and a gadget buy, say) both pass against the same balance and both
	// write it back - spending it twice.
	const debit = await afitBalance.debitAfit(db, user, paid_tokens, {
		minBalance,
		ledgerRow: { reward_activity: 'Exchange AFIT To Upvote', date: new Date() },
		context: 'afit-upvote-exchange',
	});
	if (!debit.ok){
		if (debit.reason === 'ledger_failed'){
			res.send({'error': 'Error converting AFIT to STEEM upvotes'});
		}else{
			res.send({'error': 'Account does not have enough AFIT funds in wallet. Minimum required is '+minBalance});
		}
		return;
	}
	
	//store in pending AFIT/Upvote list
	try{
		await db.collection('exchange_afit_steem').insertOne({
			user: user,
			paid_afit: paid_tokens,
			upvote_processed: false,
			date: new Date(),
		});
	}catch(err){
		console.log(err);
		// undo the ledger row too (otherwise the daily rebuild would still charge the user) and
		// give the AFIT back; undoDebit logs loudly if either step fails
		await afitBalance.undoDebit(db, user, debit, 'afit-upvote-exchange');
		res.send({'error': 'Error storing the exchange transaction to queue'});
		return;
	}
	
	//notify the user only once the exchange is fully recorded
	utils.sendNotification(db, user, 'actifit', 'pay_afit', 'payment', 'You have successfully paid '+paid_tokens+' AFIT for "AFIT to upvote exchange"', 'https://actifit.io/'+user+'/wallet');
	res.send({'status': 'Success'});
}

/* end point handling cancelling outdated exchange transactions for AFIT/STEEM upvote exchange */
app.get('/cancelOutdatedAfitSteemExchange', adminOpsLimit, async function(req, res){
	if (!adminOpsTokenOk(req)) { return res.send({}); }
	//grab list of pending & outdated exchange requests
	let startDate = moment(moment().utc().startOf('date').toDate()).format('YYYY-MM-DD');
	let endDate = moment(moment(startDate).utc().subtract(config.exchange_refund_max_days, 'days').toDate()).format('YYYY-MM-DD');
	let transQuery = {
		upvote_processed: {$in: [null, false, 'false']},
		date: {
				$lte: new Date(endDate)
			}
	}
	let outdatedTokenSwapTrans = await db.collection('exchange_afit_steem').find(transQuery).toArray();
	console.log(outdatedTokenSwapTrans);

	let refundedCount = 0;

	// go through each transaction and cancel it
	for (let i = 0, transLen = outdatedTokenSwapTrans.length; i < transLen; i++) {
		let currentTrans = outdatedTokenSwapTrans[i];
		const refund_amount = afitBalance.positiveAmount(currentTrans.paid_afit);
		if (typeof currentTrans.user !== 'string' || refund_amount === null) {
			console.log('cancelOutdatedAfitSteemExchange: skipping exchange ' + currentTrans._id + ' - invalid user or paid_afit');
			continue;
		}
		const pendingFilter = { _id: currentTrans._id, upvote_processed: { $in: [null, false, 'false'] } };
		try {
			// set as processed, and flag as refunded - only if it is STILL pending, so two
			// overlapping runs (or the voter processing it meanwhile) cannot refund it twice.
			// $set only these fields (the whole document used to be replaced).
			const marked = await db.collection('exchange_afit_steem').updateOne(pendingFilter, { $set: {
				refunded: true,
				refund_reason: 'overdue for ' + config.exchange_refund_max_days + ' days',
				upvote_processed: true,
			} });
			if (!marked || marked.matchedCount !== 1) {
				console.log('exchange transaction ' + currentTrans._id + ' no longer pending, skipped');
				continue;
			}
			console.log('exchange transaction cancelled');
		} catch (err) {
			console.log('unable to cancel exchange transaction');
			res.send({ 'error': 'Unable to cancel exchange transaction' });
			return;
		}

		// send out refunded AFIT tokens: ledger row, then an atomic $inc (afitBalance.creditAfit)
		let tokenExchangeTrans = {
			reward_activity: 'Refund Exchange AFIT To Upvote',
			note: 'Refund Exchange AFIT To Upvote due to overdue pending ' + config.exchange_refund_max_days + ' days without Actifit report card',
			date: new Date(),
		};
		let credit;
		try {
			credit = await withAfitLock(currentTrans.user, () => afitBalance.creditAfit(db, currentTrans.user, refund_amount, tokenExchangeTrans, { context: 'exchange-refund' }), 30000);
		} catch (err) {
			credit = { value: { ok: false, reason: err && err.message } };
		}
		if (credit.busy || !credit.value.ok) {
			console.error('exchange refund not credited for ' + currentTrans.user + ' - ' + (credit.busy ? 'busy' : credit.value.reason));
			// put the exchange back to pending so the next run retries the refund
			await db.collection('exchange_afit_steem').updateOne({ _id: currentTrans._id }, { $set: { upvote_processed: false }, $unset: { refunded: '', refund_reason: '' } })
				.catch((e) => console.log('cancelOutdatedAfitSteemExchange: EXCHANGE ' + currentTrans._id + ' MARKED REFUNDED BUT NOT REFUNDED (manual fix needed) - ' + e.message));
			res.send({ 'error': 'Error converting AFIT to STEEM upvotes' });
			return;
		}
		console.log('tokens refunded for user, new_token_count: ' + credit.value.balance);

		// notify user
		utils.sendNotification(db, currentTrans.user, 'actifit', 'pay_afit', 'payment', 'You received a refund of ' + refund_amount + ' AFIT for unused exchange service', 'https://actifit.io/' + currentTrans.user + '/wallet');

		refundedCount += 1;
	}
	//we got here, we're good
	res.send({'status': 'Success', 'trans_refunded_count': refundedCount});
});

/* end point handling the display of categorized token holders */
app.get('/fetchTokenHoldersByCategory', async function(req, res){
	//connect to DB, and identify token holders by category
	try {
		let results = await db.collection('user_tokens').aggregate([
		{
		  $project: {
			"range": {
			   $concat: [
				  { $cond: [{$lt: ["$tokens",1]}, "< 1 AFIT", ""]},
				  { $cond: [{$and:[ {$gte:["$tokens", 1 ]}, {$lt: ["$tokens", 11]}]}, "1 - 10 AFIT", ""] },
				  { $cond: [{$and:[ {$gte:["$tokens",11]}, {$lt:["$tokens", 101]}]}, "11 - 100 AFIT", ""]},
				  { $cond: [{$and:[ {$gte:["$tokens",101]}, {$lt:["$tokens", 1001]}]}, "101 - 1,000 AFIT", ""]},
				  { $cond: [{$and:[ {$gte:["$tokens",1001]}, {$lt:["$tokens", 10001]}]}, "1,001 - 10,000 AFIT", ""]},
				  { $cond: [{$and:[ {$gte:["$tokens",10001]}, {$lt:["$tokens", 50001]}]}, "10,001 - 50,000 AFIT", ""]},
				  { $cond: [{$and:[ {$gte:["$tokens",50001]}, {$lt:["$tokens", 100001]}]}, "50,001 - 100,000 AFIT", ""]},
				  { $cond: [{$and:[ {$gte:["$tokens",100001]}, {$lt:["$tokens", 500001]}]}, "100,001 - 500,000 AFIT", ""]},
				  { $cond: [{$and:[ {$gte:["$tokens",500001]}, {$lt:["$tokens", 1000001]}]}, "500,001 - 1,000,000 AFIT", ""]},
				  { $cond: [{$gte:["$tokens",1000001]}, "> 1,000,000 AFIT", ""]}
			   ]
			}
		  }
		},
		{
		  $group: {
			"_id" : "$range",
			count: {
			  $sum: 1
			}
		  }
		},
		{
		  $sort: {
			"count": -1,
		  }
		}
		]).toArray();
		if (req.query.pretty==1){
			let output = '|Category|Count|<br/>';
			output += '|---|---|<br/>';
			for (let entry of results) {
				output += '|' + entry._id + '|' + entry.count + '<br/>';
			}
			res.send(output);
		}else{
			res.send(results);
		}
	} catch (err) {
		console.log('fetchTokenHoldersByCategory error:', err.message);
		res.send(req.query.pretty==1 ? '' : []);
	}

});


/* end point handling additional reward to user votes via web */
app.get('/rewardActifitWebVote/:user', wrongSecretLimit((req) => req.query.web_vote_token, () => config.actifitWebVoteToken), async function(req,res){
	if (!adminSecretOk(req.query.web_vote_token, config.actifitWebVoteToken)){
		res.send('{}');
	}else{
		let reward_activity = 'Web Vote';
		let rewarded = await rewardActifitTokenWeb(req, reward_activity);
		res.send({'rewarded':rewarded, amount: config.actifitWebVoteRewardAmount});
	}
});

/* end point handling rewarding web edits */
app.get('/rewardActifitWebEdit/:user', wrongSecretLimit((req) => req.query.web_edit_token, () => config.actifitWebEditToken), async function(req,res){
	if (!adminSecretOk(req.query.web_edit_token, config.actifitWebEditToken)){
		res.send('{}');
	}else{
		let reward_activity = 'Web Edit';
		let rewarded = await rewardActifitTokenWeb(req, reward_activity);
		res.send({'rewarded':rewarded, amount: config.actifitWebEditRewardAmount});
	}
});

/* end point handling additional reward to user comments via web */
app.get('/rewardActifitWebComment/:user', wrongSecretLimit((req) => req.query.web_comment_token, () => config.actifitWebCommentToken), async function(req,res){
	if (!adminSecretOk(req.query.web_comment_token, config.actifitWebCommentToken)){
		res.send('{}');
	}else{
		let reward_activity = 'Web Comment';
		let rewarded = await rewardActifitTokenWeb(req, reward_activity);
		res.send({'rewarded':rewarded, amount: config.actifitWebCommentRewardAmount});
	}
});


function parseHivePostUrl(rawUrl) {
	try {
		const { pathname } = new URL(rawUrl);
		const m = pathname.match(/\/@([a-z][a-z0-9.-]{2,15})\/([^/]+)/);
		if (m) return { author: m[1], permlink: m[2] };
	} catch {}
	return null;
}

/* core function handling user rewards for various web related activities */
const rewardActifitTokenWeb = async function (req, reward_activity) {
	//store outcome
	let rewarded = false;

	//make sure we have user and url params set
	if (req.params.user && typeof req.query.url!= "undefined" && req.query.url!=null) {
	  try{
		// Refuse reward if the user does not exist on the Hive blockchain
		const userExists = await utils.hiveAccountExists(req.params.user);
		if (!userExists) {
			console.log('rewardActifitTokenWeb: non-existent user rejected: ' + req.params.user);
			return rewarded;
		}

		// Verify the caller's token belongs to the user being rewarded
		const userToken = (req.headers['x-acti-token'] || '').replace('Bearer ', '');
		if (!userToken) {
			console.log('rewardActifitTokenWeb: missing auth token for ' + req.params.user);
			return rewarded;
		}
		// the token must be a valid, unexpired session for this user, not just a stored value
		let decoded = null;
		try { decoded = jwt.verify(userToken, config.secret); } catch (e) { decoded = null; }
		if (!decoded || decoded.username !== req.params.user) {
			console.log('rewardActifitTokenWeb: invalid or expired session for user ' + req.params.user);
			return rewarded;
		}
		const tokenEntry = await db.collection('user_login_token').findOne(sessionToken.sessionFilter(req.params.user, userToken));
		if (!tokenEntry) {
			console.log('rewardActifitTokenWeb: invalid token for user ' + req.params.user);
			return rewarded;
		}
		// a security hold ends every session, as in checkHdrs (an unreadable ban list refuses too)
		const ban = await banCheck.status(req.params.user);
		if (!ban || ban.hold) {
			console.log('rewardActifitTokenWeb: ' + (ban ? 'security hold' : 'ban list unavailable') + ' for ' + req.params.user);
			return rewarded;
		}
		// no web rewards in an account's first days (an unreadable creation time refuses too)
		const age = await newAccountCheck(req.params.user);
		if (!age.ok) {
			console.log('rewardActifitTokenWeb: ' + (age.unknown ? 'account age unreadable' : 'new account') + ' ' + req.params.user);
			return rewarded;
		}
		// Blockchain verification: confirm the action was performed via the Actifit interface
		if (reward_activity === 'Web Vote') {
			const voteCount = await utils.countActifitVotesToday(req.params.user);
			if (voteCount < 3) {
				console.log('rewardActifitTokenWeb: insufficient actifit_vote ops for ' + req.params.user + ': ' + voteCount);
				return rewarded;
			}
		} else if (reward_activity === 'Web Edit') {
			const postRef = parseHivePostUrl(req.query.url);
			if (!postRef || postRef.author !== req.params.user) {
				console.log('rewardActifitTokenWeb: post URL author mismatch for ' + req.params.user);
				return rewarded;
			}
			const edited = await utils.verifyPostSuppEdit(postRef.author, postRef.permlink);
			if (!edited) {
				console.log('rewardActifitTokenWeb: suppEdit not found for ' + req.params.user + ' at ' + req.query.url);
				return rewarded;
			}
		} else if (reward_activity === 'Web Comment') {
			const commentCount = await utils.countUserCommentsToday(req.params.user);
			if (commentCount < 3) {
				console.log('rewardActifitTokenWeb: insufficient comments for ' + req.params.user + ': ' + commentCount);
				return rewarded;
			}
		}

		//let's reward this user for performing an edit using our web interface
		let reward_date = new Date();
		
		//only one reward per day, disregard time
		reward_date.setHours(0,0,0,0);

		// age assurance (18+): a flagged account is not rewarded; the reward is recorded as held
		// (one per account, activity and day, like the reward itself; not when already paid)
		const heldId = 'web_reward:' + reward_activity + ':' + reward_date.toISOString() + ':' + req.params.user;
		if (await ageGate.holdIfRestricted(req.params.user, { id: heldId, kind: 'web_reward', amount: parseFloat(config.actifitWebEditRewardAmount),
			currency: 'AFIT', ref: { activity: reward_activity, reward_date: reward_date.toISOString(), url: req.query.url } })) {
			console.log('rewardActifitTokenWeb: age-restricted account, not rewarded');
			return rewarded;
		}
		
		let new_transaction = {
			user: req.params.user,
			reward_activity: reward_activity,
			token_count: parseFloat(config.actifitWebEditRewardAmount),
			date: new Date(),
			reward_date: reward_date,
			url: req.query.url,
		}
		
		//make sure we're not double rewarding user. New url edits override older ones on same date
		let query = { 
			user: req.params.user,
			reward_activity: reward_activity,
			reward_date: reward_date,
		};
		
		// One reward per (user, activity, day): the check and the insert-if-absent run under
		// the per-user AFIT lock, so concurrent requests for one user are serialised and the
		// second finds the row; the unique index afit_web_reward_unique (when built) is the
		// database-level backstop - a duplicate-key error means the other request won.
		// Awaited: un-awaited, a failed write was an unhandled rejection and the user was
		// notified of a reward that was never recorded.
		const locked = await withAfitLock(req.params.user, async () => {
		  //check if we have a match already to skip rewarding and/or notifying the user
		  let user_pre_rewarded = await db.collection('token_transactions').findOne(query);
		  if (user_pre_rewarded) return false;
		  // a reward held (age assurance) for this day is paid by hand by support
		  if (await ageGateLib.heldExists(db, heldId)) return false;
		  console.log('first reward today');
		  try{
		    let transaction = await db.collection('token_transactions')
				.updateOne(query, { $setOnInsert: new_transaction }, { upsert: true });
		    return !!(transaction && transaction.upsertedCount === 1);
		  }catch(e){
		    if (!afitBalance.isDuplicateKeyError(e)) console.log(e);
		    return false;
		  }
		});
		rewarded = !locked.busy && locked.value === true;

		//also notify user of AFIT payment
		if (rewarded){
			utils.sendNotification(db, req.params.user, 'actifit', 'receive_afit', 'payment', 'You received an AFIT reward of '+config.actifitWebEditRewardAmount+' AFIT for editing your post via Actifit.io', 'https://actifit.io/'+req.params.user+'/wallet');
		}
		console.log(rewarded);
		
	  }catch(err){
		console.log(err);
	  }
	}
	
	return rewarded;
}


/* end point for returning total post count on a specific date */
app.get('/recentVerifiedPosts', async function(req, res) {
	
	var startDate = moment(moment().utc().startOf('date').toDate()).format('YYYY-MM-DD');
	if (req.query.targetDate){
		startDate = moment(moment(req.query.targetDate).utc().startOf('date').toDate()).format('YYYY-MM-DD');
	}
	var endDate = moment(moment(startDate).utc().add(2, 'days').toDate()).format('YYYY-MM-DD');
	console.log("startDate:"+startDate+" endDate:"+endDate);
	
	let maxCount = 100;
	if (req.query.maxCount && !isNaN(req.query.maxCount)){
		maxCount = parseInt(req.query.maxCount);
	}
	
	
	
	//fetch banned accounts
	let banned_users = await db.collection('banned_accounts').find({ban_status:"active"}, {projection : { user: 1, _id: 0 } }).toArray();
	
	//console.log(banned_users);
	let banned_arr = banned_users.map(entr => entr.user);
	
	//exclude current user from fetched data
	if (req.query.exclude){
		banned_arr.push(req.query.exclude);
	}
	
	banned_arr.push('');
	//console.log(banned_arr);
	
	// NOTE: mongodb driver v5 dropped callback support, so the old .toArray(cb) never fired and
	// res.send was never called → the request hung. Use the promise form and always respond.
	try {
		let results = await db.collection('verified_posts').aggregate([
			{$match:
				{
					date: {
						$lte: new Date(endDate),
						$gt: new Date(startDate)
					},
					author: {
						$nin: banned_arr,
					}
				},
			},
			{$sort:
				{
					date:1
				},
			},
			{$group:
				{
				   _id: '$author',
				}
			}
		   ]).limit(maxCount).toArray();
		console.log(results.length);
		res.send(results);
	} catch (err) {
		console.log('recentVerifiedPosts error:', err.message);
		res.send([]);
	}

});

/* end point for returning total post count on a specific date */
app.get('/recentAuthorsData', async function(req, res) {
	
	var startDate = moment(moment().utc().startOf('date').toDate()).format('YYYY-MM-DD');
	if (req.query.targetDate){
		startDate = moment(moment(req.query.targetDate).utc().startOf('date').toDate()).format('YYYY-MM-DD');
	}
	var endDate = moment(moment(startDate).utc().add(1, 'days').toDate()).format('YYYY-MM-DD');
	let maxCount = 10;
	if (req.query.maxCount && !isNaN(req.query.maxCount)){
		maxCount = parseInt(req.query.maxCount);
	}
	console.log("startDate:"+startDate+" endDate:"+endDate);
	
	// mongodb v5 dropped .toArray(cb); use the promise form so the response is actually sent.
	try {
		let results = await db.collection('verified_posts').aggregate([
			{
				$match:
				{
					"date": {
						"$lte": new Date(endDate),
						"$gt": new Date(startDate)
					}
				}
			}
		   ]).toArray();
		console.log(results.length);
		results = results.reverse();
		let finalSet = [];
		if (!req.params){
			req.params = new Object();
		}
		let lim = Math.min(maxCount, results.length);   // guard: fewer authors than maxCount
		for (let i=0;i < lim;i++){
			req.params.user = results[i].author;
			let rank = await calcRank (req, res);
			finalSet.push({'author': results[i].author, 'rank': rank});
		}
		res.send(finalSet);
	} catch (err) {
		console.log('recentAuthorsData error:', err.message);
		res.send([]);
	}

});

/* end point for returning total post count on a specific date */
app.get('/totalPostsSubmitted', async function(req, res) {
	
	var startDate = moment(moment().utc().startOf('date').toDate()).format('YYYY-MM-DD');
	if (req.query.targetDate){
		startDate = moment(moment(req.query.targetDate).utc().startOf('date').toDate()).format('YYYY-MM-DD');
	}
	var endDate = moment(moment(startDate).utc().add(1, 'days').toDate()).format('YYYY-MM-DD');
	console.log("startDate:"+startDate+" endDate:"+endDate);
	
	try {
		let results = await db.collection('verified_posts').aggregate([
			{
				$match:
				{
					"date": {
						"$lte": new Date(endDate),
						"$gt": new Date(startDate)
					}
				}
			}
		   ]).toArray();
		console.log(results.length);
		res.send({count:results.length});
	} catch (err) {
		console.log('totalPostsSubmitted error:', err.message);
		res.send({count:0});
	}

});

/* end point for fetching user's recorded metrics */
app.get('/trackedMeasurements/:user', async function(req, res) {
	let query = {"author": req.params.user,
					$or: [
						{ "json_metadata.weight": {$exists: true} },
						{ "json_metadata.height": {$exists: true} },
						{ "json_metadata.chest": {$exists: true} },
						{ "json_metadata.waist": {$exists: true} },
						{ "json_metadata.thighs": {$exists: true} },
						{ "json_metadata.bodyfat": {$exists: true} }
					]
				}
	const posts = await db.collection('verified_posts').find(query, {projection : { _id:0} }).sort({date: -1}).toArray();
	res.send(posts);
});



/* end point for fetching user's recorded activity records */
app.get('/trackedActivity/:user', async function(req, res) {
	let query = {"author": req.params.user}
	const posts = await db.collection('verified_posts').find(query, {projection : { _id:0} }).sort({date: -1}).toArray();
	res.send(posts);
});



function gk_add_commas(nStr) {
	if (isNaN(nStr)){ 
		return nStr;
	}
	nStr += '';
	var x = nStr.split('.');
	var x1 = x[0];
	var x2 = x.length > 1 ? '.' + x[1] : '';
	var rgx = /(\d+)(\d{3})/;
	while (rgx.test(x1)) {
		x1 = x1.replace(rgx, '$1' + ',' + '$2');
	}
	return x1 + x2;
}	


/*************************** X BOOST REWARDS *************************/

// In-memory cache for up to 2 latest Actifit tweets — refreshed once per hour
let xLatestTweetCache = { tweets: [], fetchedAt: 0 };

async function getLatestActifitTweet() {
	const ONE_HOUR = 60 * 60 * 1000;
	if (xLatestTweetCache.tweets.length > 0 && Date.now() - xLatestTweetCache.fetchedAt < ONE_HOUR) {
		return xLatestTweetCache.tweets;
	}
	const bearerToken = config.x_bearer_token || process.env.X_BEARER_TOKEN;
	const userId = config.x_actifitapp_user_id || process.env.X_ACTIFITAPP_USER_ID;
	if (!bearerToken || !userId) {
		console.error('x_bearer_token or x_actifitapp_user_id not configured');
		return null;
	}
	try {
		// Fetch latest tweets with text, media attachments, and author profile image
		const tweetsResp = await axios.get(
			`https://api.twitter.com/2/users/${userId}/tweets?max_results=5&exclude=replies,retweets&tweet.fields=created_at,text,attachments&expansions=author_id,attachments.media_keys&user.fields=profile_image_url&media.fields=url,preview_image_url,type`,
			{ headers: { Authorization: `Bearer ${bearerToken}` } }
		);
		const tweets = tweetsResp.data.data;
		if (!tweets || tweets.length === 0) return null;

		const authorUser = tweetsResp.data.includes?.users?.[0];
		const rawProfileImg = authorUser?.profile_image_url || '';
		const profileImageUrl = rawProfileImg.replace('_normal', '_400x400');
		const mediaItems = tweetsResp.data.includes?.media || [];

		const result = [];
		for (let i = 0; i < Math.min(2, tweets.length); i++) {
			const tweet = tweets[i];
			const tweetId = tweet.id;
			const tweetText = tweet.text || '';
			const createdAt = tweet.created_at || null;
			const tweetUrl = `https://x.com/actifit_fitness/status/${tweetId}`;

			// Match media to this specific tweet via its media keys
			const mediaKeys = tweet.attachments?.media_keys || [];
			const tweetMedia = mediaItems.filter(m => mediaKeys.includes(m.media_key));
			const photo = tweetMedia.find(m => m.type === 'photo');
			const tweetImageUrl = photo?.url || photo?.preview_image_url || profileImageUrl;

			result.push({ tweetId, tweetUrl, tweetText, createdAt, profileImageUrl, tweetImageUrl });
		}

		xLatestTweetCache = { tweets: result, fetchedAt: Date.now() };
		return result;
	} catch (err) {
		console.error('getLatestActifitTweet error:', err.message);
		return xLatestTweetCache.tweets.length > 0 ? xLatestTweetCache.tweets : null;
	}
}

/* Returns up to 2 latest Actifit X post details — fetched automatically, cached 1 hour */
app.get('/latestXPost', async function (req, res) {
	const tweets = await getLatestActifitTweet();
	if (!tweets || tweets.length === 0) {
		return res.send({ error: 'Unable to fetch latest X post' });
	}
	res.send({
		tweets: tweets.map(tweet => ({
			tweetId: tweet.tweetId,
			tweetUrl: tweet.tweetUrl,
			tweetText: tweet.tweetText || '',
			tweetTimestamp: tweet.createdAt ? moment(tweet.createdAt).fromNow() : '',
			tweetImageUrl: tweet.tweetImageUrl || tweet.profileImageUrl || ''
		}))
	});
});

/*************************** END X BOOST REWARDS *************************/

let srvr = app.listen(appPort);
srvr.setTimeout(120000);

module.exports = app;
