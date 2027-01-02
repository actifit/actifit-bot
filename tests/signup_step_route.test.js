/**
 * POST /app/signupStep (app.js): what the page sends reaches the counter, and every caller gets
 * the same empty answer, so the route tells nothing about a code.
 */
const mockCount = jest.fn();
jest.mock('../signup_steps', () => ({ ...jest.requireActual('../signup_steps'), createSignupSteps: () => ({ count: mockCount }) }));
const { bootHiveBuyApp } = require('./helpers/app_on_fake_db');

const ctx = bootHiveBuyApp({});
const request = require('supertest');
const send = (ip, body = 'code=hs_ads&step=form') => request(ctx.app).post('/app/signupStep').set('X-Forwarded-For', ip).type('form').send(body);

test('counts the step the page sent', async () => {
	mockCount.mockResolvedValue(true);
	expect((await send('10.6.0.1')).status).toBe(204);
	expect(mockCount.mock.calls[0][0]).toEqual({ code: 'hs_ads', step: 'form' });
});

test('an ignored step and a database problem answer the same', async () => {
	mockCount.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('db down'));
	for (let i = 0; i < 2; i++) {
		const res = await send('10.6.0.2', 'code=nope&step=x');
		expect([res.status, res.text]).toEqual([204, '']);
	}
});

test('one address can send 60 a minute', async () => {
	mockCount.mockClear().mockResolvedValue(true);
	for (let i = 0; i < 60; i++) expect((await send('10.6.0.3')).status).toBe(204);
	expect((await send('10.6.0.3')).status).toBe(429);
	expect(mockCount).toHaveBeenCalledTimes(60);
});
