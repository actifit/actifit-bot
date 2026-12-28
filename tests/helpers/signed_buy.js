// For route tests on a real MongoDB: store the signed transaction a gadget buy names, as
// findVerifyTrx stores it once found on chain (the buy routes look it up before taking locks).
// AFIT buys (/buyGadget, /buyMultiGadget) get a buy-gadget custom_json signed by the buyer; HIVE
// buys (/buyGadgetHive*, /buyMultiGadgetHive*) a transfer from the buyer to `payee`.
const BUY_URL = /^\/(buy(?:Multi)?Gadget(Hive)?(Keychain)?)\/([^/]+)\/([^/]+)\/(?:[^/]+\/)?([^/?]+)\/[A-Z]+$/;

function signedBuyRow(url, payee) {
	const m = BUY_URL.exec(url);
	if (!m) return null;
	const [, , hive, , user, gadgets, trx] = m;
	const op = hive
		? ['transfer', { from: user, to: payee, amount: '5.000 HIVE', memo: 'buy-gadget:' + gadgets }]
		: ['custom_json', { id: 'actifit', required_auths: [], required_posting_auths: [user], json: JSON.stringify({ transaction: 'buy-gadget', gadget: gadgets }) }];
	const expiration = new Date(Date.now() + 30 * 60 * 1000).toISOString().slice(0, 19);
	return { tx_id: trx, chain: 'HIVE', date: new Date(), tx: { expiration, operations: [op] } };
}

// stores the row for `url` once (an existing row for that trx is kept)
async function seedSignedBuy(db, url, payee) {
	const row = signedBuyRow(url, payee);
	if (row) await db.collection('verified_tx').updateOne({ tx_id: row.tx_id }, { $setOnInsert: row }, { upsert: true });
}

module.exports = { signedBuyRow, seedSignedBuy };
