import { afterAll, describe, expect, test } from 'bun:test';
import { db } from '$lib/server/db';
import { POST as registerPost } from './register/+server';

const prefix = `oauthRegistrationTest${Date.now()}${Math.floor(Math.random() * 1000000)}`;
const origin = 'http://ari.test';

const jsonRequest = (path: string, body: unknown) =>
	new Request(`${origin}${path}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body)
	});

const register = async (body: unknown, address = `${prefix}Address`) => {
	const response = await registerPost({
		request: jsonRequest('/oauth/register', body),
		getClientAddress: () => address
	} as never);
	return { status: response.status, body: (await response.json()) as Record<string, unknown> };
};

afterAll(() => db.mcpOauthClient.deleteMany({ where: { clientName: { startsWith: prefix } } }));

describe('dynamic client registration', () => {
	test('persists the client and answers with the rfc 7591 shape', async () => {
		const registered = await register({
			client_name: `${prefix} second`,
			redirect_uris: ['http://localhost:4242/cb']
		});
		expect(registered.status).toBe(201);
		expect(registered.body).toMatchObject({
			client_name: `${prefix} second`,
			redirect_uris: ['http://localhost:4242/cb'],
			token_endpoint_auth_method: 'none',
			grant_types: ['authorization_code'],
			response_types: ['code']
		});
		expect(typeof registered.body.client_id_issued_at).toBe('number');
		const row = await db.mcpOauthClient.findUnique({
			where: { id: String(registered.body.client_id) }
		});
		expect(row?.redirectUris).toEqual(['http://localhost:4242/cb']);
	});

	test('rejects missing, excessive, insecure and credentialed redirect uris and long names', async () => {
		expect((await register({})).status).toBe(400);
		expect((await register({ redirect_uris: [] })).status).toBe(400);
		expect((await register({ redirect_uris: ['http://example.com/cb'] })).status).toBe(400);
		expect((await register({ redirect_uris: ['https://u:p@example.com/cb'] })).status).toBe(400);
		expect((await register({ redirect_uris: ['https://example.com/cb', 7] })).status).toBe(400);
		const eleven = [...Array(11).keys()].map((index) => `https://example.com/cb${index}`);
		expect((await register({ redirect_uris: eleven })).status).toBe(400);
		const longName = await register({
			client_name: 'n'.repeat(101),
			redirect_uris: ['https://example.com/cb']
		});
		expect(longName.status).toBe(400);
		expect(longName.body.error).toBe('invalid_client_metadata');
		const malformed = await registerPost({
			request: new Request(`${origin}/oauth/register`, { method: 'POST', body: '{nope' })
		} as never);
		expect(malformed.status).toBe(400);
	});

	const bulkClient = (index: number) => ({
		client_name: `${prefix} bulk ${index}`,
		redirect_uris: ['https://example.com/cb']
	});
	const clearBulk = () =>
		db.mcpOauthClient.deleteMany({ where: { clientName: { startsWith: `${prefix} bulk` } } });

	test('the same name and redirect uris answer with the same client', async () => {
		const redirectUris = ['https://example.com/one', 'https://example.com/two'];
		const first = await register({ client_name: `${prefix} same`, redirect_uris: redirectUris });
		const again = await register(
			{ client_name: `${prefix} same`, redirect_uris: [...redirectUris].reverse() },
			`${prefix}Elsewhere`
		);
		expect([first.status, again.status]).toEqual([201, 201]);
		expect(again.body).toEqual(first.body);
		const narrower = await register({
			client_name: `${prefix} same`,
			redirect_uris: ['https://example.com/one']
		});
		expect(narrower.body.client_id).not.toBe(first.body.client_id);
	});

	test('one source runs out of registrations without touching anyone else', async () => {
		const source = '2001:db8:1:2::1';
		// sent together: the count and the insert must not interleave
		const answers = await Promise.all(
			[...Array(25).keys()].map((index) => register(bulkClient(index), source))
		);
		expect(answers.filter((answer) => answer.status === 201)).toHaveLength(20);
		expect(answers.filter((answer) => answer.status === 429)).toHaveLength(5);

		const known = answers.findIndex((answer) => answer.status === 201);
		expect((await register(bulkClient(known), source)).status).toBe(201);
		expect((await register(bulkClient(100), '2001:db8:1:2:ffff::9')).status).toBe(429);
		expect((await register(bulkClient(100), '2001:db8:1:3::1')).status).toBe(201);
		await clearBulk();
	});

	test('a caller without a usable address still counts against a quota', async () => {
		const answers: number[] = [];
		for (let index = 0; index < 21; index++) {
			const response = await registerPost({
				request: jsonRequest('/oauth/register', bulkClient(index)),
				getClientAddress: () => {
					throw new Error('no address header');
				}
			} as never);
			answers.push(response.status);
		}
		expect(answers.filter((status) => status === 201)).toHaveLength(20);
		expect(answers.at(-1)).toBe(429);
		await clearBulk();
	});

	test('the global ceiling is a backstop that known clients pass', async () => {
		await db.mcpOauthClient.createMany({
			data: [...Array(1000).keys()].map((index) => ({
				clientName: `${prefix} bulk ${index}`,
				redirectUris: ['https://example.com/cb']
			}))
		});
		const refused = await register(bulkClient(1000));
		expect([refused.status, refused.body.error]).toEqual([429, 'too_many_registrations']);
		expect((await register(bulkClient(7))).status).toBe(201);
		await clearBulk();
	});
});
