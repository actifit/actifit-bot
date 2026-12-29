// Text that has the shape of a private key or a generated Hive password, for fields that are public.
// Shape only: nothing is decoded, compared or logged. Load-time safe.

// a private key in its usual form (51 characters), or a generated password (P in front of one)
const WIF = /(^|[^A-Za-z0-9])P?5[HJK][1-9A-HJ-NP-Za-km-z]{49}(?![A-Za-z0-9])/;
// 64 hex characters, with or without 0x
const HEX_KEY = /(^|[^A-Za-z0-9])(0x)?[0-9a-f]{64}(?![A-Za-z0-9])/i;

function looksLikeKey(text) {
	return typeof text === 'string' && (WIF.test(text) || HEX_KEY.test(text));
}

module.exports = { looksLikeKey };
