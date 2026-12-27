/**
 * The HIVE gadget buy routes with hive_order_claim_recovery left off (the default, and the setting
 * for a deploy while api and api2 may run different versions): a trx claimed with no order row
 * does not go on to an order, and an order row that could not be written is not answered retryable.
 */
const { ObjectId } = require('mongodb');
const { bootHiveBuyApp, seedPayment } = require('./helpers/app_on_fake_db');

const ctx = bootHiveBuyApp({ gadget_buy_account: 'gadget.payee' });
const fake = ctx.fake;
const request = require('supertest');

const P1 = new ObjectId().toHexString();
const get = (url) => request(ctx.app).get(url).then((r) => r.body);

beforeEach(() => {
  fake.reset();
  fake.rows('products').push({ _id: new ObjectId(P1), name: 'Shoe', level: 1, type: 'ticket', active: true,
    price: [{ price: 100, currency: 'AFIT' }], benefits: { time_span: 3, time_unit: 'posts' } });
});

describe.each([
  ['plain', (trx) => `/buyGadgetHive/alice/${P1}/1/${trx}/HIVE`],
  ['Keychain', (trx) => `/buyGadgetHiveKeychain/alice/${P1}/${trx}/HIVE`],
])('%s route with the claim recovery off', (_name, url) => {
  test('the order row cannot be written: not retryable, and a retry does not deliver', async () => {
    seedPayment(fake, 'off1', 'alice', P1, 'gadget.payee');
    fake.failNext('gadget_transactions_hive', 'insertOne');
    expect(await get(url('off1'))).toEqual({ error: 'Error performing buy action. DB storing issue' });
    expect(await get(url('off1'))).toEqual({ status: 'error' });
    expect(fake.rows('gadget_transactions_hive')).toHaveLength(0);
    expect(fake.rows('user_gadgets')).toHaveLength(0);
  });

  test('a normal order and a retry after a stopped delivery still work', async () => {
    seedPayment(fake, 'off2', 'alice', P1, 'gadget.payee');
    fake.failNext('user_gadgets', 'insertOne');
    expect((await get(url('off2'))).retryable).toBe(true);
    expect(await get(url('off2'))).toEqual({ status: 'Success' });
    expect(fake.rows('user_gadgets')).toHaveLength(1);
  });
});
