// Made-up text with the shape of a private key or a generated password (none is a real key: the
// checksums are wrong).
const wif = '5J' + 'x'.repeat(49);
module.exports = { sampleKeys: [wif, 'P' + wif, 'ab'.repeat(32), '0x' + 'AB'.repeat(32)] };
