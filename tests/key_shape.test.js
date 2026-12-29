const { looksLikeKey } = require('../key_shape');
const { sampleKeys } = require('./helpers/sample_keys');

test.each(sampleKeys)('%s is recognised alone, inside a sentence and next to punctuation', (key) => {
  for (const text of [key, `my key is ${key} ok`, `key:${key}.`, `https://node.test/${key}`]) expect(looksLikeKey(text)).toBe(true);
});

test.each([
  ['a public key', 'STM5J' + 'x'.repeat(49)],
  ['a longer code containing the shape', '#ab5J' + 'x'.repeat(80)],
  ['a Hive transaction id', 'ab'.repeat(20)],
  ['a BSC address', '0x' + 'ab'.repeat(20)],
  ['ordinary text', 'Thanks for the 5K run!'], ['empty', ''], ['not text', { a: 1 }], ['nothing', undefined],
])('%s is not', (_name, text) => expect(looksLikeKey(text)).toBe(false));
