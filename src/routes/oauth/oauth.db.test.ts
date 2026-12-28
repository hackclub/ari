import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { db } from '$lib/server/db';
import { hashMcpToken, validateMcpToken } from '$lib/server/mcp/auth';
import { baseUrl, consumeAuthCode, issueAuthCode } from '$lib/server/mcp/oauth';
import { deleteToken } from '$lib/server/mcp/tokens';
import { mcpFixture } from '$lib/server/mcp/toolsTestFixture';
import { actions as authorizeActions, load as authorizeLoad } from './authorize/+page.server';
import { POST as registerPost } from './register/+server';
import { POST as tokenPost } from './token/+server';

const fixture = mcpFixture('oauthFlowTest');
const { prefix, adminId, mintToken } = fixture;
const origin = 'http://ari.test';
const redirectUri = `https://client.example/${prefix}/callback`;
const otherRedirectUri = `https://client.example/${prefix}/other`;

const consoleLog = spyOn(console, 'log').mockImplementation(() => {});

let clientId = '';
let adminToken = '';
let adminTokenId = '';

const tokenIdOf = async (raw: string) =>
	(await db.mcpToken.findUniqueOrThrow({ where: { tokenHash: hashMcpToken(raw) } })).id;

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

function pkcePair() {
	const verifier = randomBytes(32).toString('base64url');
	const challenge = createHash('sha256').update(verifier).digest('base64url');
	return { verifier, challenge };
}

const authorizeParams = (overrides: Record<string, string> = {}) => ({
	client_id: clientId,
	redirect_uri: redirectUri,
	response_type: 'code',
	state: 'xyz',
	code_challenge: pkcePair().challenge,
	code_challenge_method: 'S256',
	scope: 'mcp',
	resource: `${origin}/api/mcp`,
	...overrides
});

const loadConsent = (params: Record<string, string>) =>
	authorizeLoad({
		url: new URL(`${origin}/oauth/authorize?${new URLSearchParams(params)}`)
	} as never) as Promise<{ params: unknown; client: { name: string; redirectHost: string } }>;

async function loadFails(params: Record<string, string>): Promise<string> {
	try {
		await loadConsent(params);
	} catch (thrown) {
		const httpError = thrown as { status: number; body: { message: string } };
		expect(httpError.status).toBe(400);
		return httpError.body.message;
	}
	throw new Error('expected the consent load to reject');
}

async function consent(params: Record<string, string>, token: string): Promise<unknown> {
	const form = new FormData();
	for (const [key, value] of Object.entries({ ...params, token })) form.set(key, value);
	const request = new Request(`${origin}/oauth/authorize`, { method: 'POST', body: form });
	try {
		return await authorizeActions.default({
			request,
			url: new URL(`${origin}/oauth/authorize`)
		} as never);
	} catch (thrown) {
		return thrown;
	}
}

// runs the consent step and returns the code it redirected with
async function issueCode(params: Record<string, string>, token = adminToken): Promise<string> {
	const result = (await consent(params, token)) as { status: number; location: string };
	expect(result.status).toBe(303);
	const destination = new URL(result.location);
	expect(destination.origin + destination.pathname).toBe(redirectUri);
	expect(destination.searchParams.get('state')).toBe(params.state ?? 'xyz');
	expect(destination.searchParams.get('iss')).toBe(baseUrl(origin));
	return destination.searchParams.get('code') ?? '';
}

async function exchange(body: Record<string, string>) {
	const request = new Request(`${origin}/oauth/token`, {
		method: 'POST',
		headers: { 'content-type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams(body).toString()
	});
	const response = await tokenPost({ request } as never);
	return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const exchangeBody = (code: string, verifier: string, overrides: Record<string, string> = {}) => ({
	grant_type: 'authorization_code',
	code,
	code_verifier: verifier,
	redirect_uri: redirectUri,
	client_id: clientId,
	...overrides
});

beforeAll(async () => {
	await fixture.create();
	const registered = await register({
		client_name: `${prefix} client`,
		redirect_uris: [redirectUri, otherRedirectUri]
	});
	expect(registered.status).toBe(201);
	clientId = String(registered.body.client_id);
	adminToken = await mintToken(adminId, false);
	adminTokenId = await tokenIdOf(adminToken);
});

afterAll(async () => {
	await db.mcpOauthClient.deleteMany({ where: { clientName: { startsWith: prefix } } });
	await fixture.remove();
	consoleLog.mockRestore();
});

describe('authorize', () => {
	test('shows the client name and redirect host for a valid request', async () => {
		const consentPage = await loadConsent(authorizeParams());
		expect(consentPage.client).toEqual({
			name: `${prefix} client`,
			redirectHost: 'client.example'
		});
	});

	test('rejects an unknown client, an unregistered redirect_uri and weak or missing pkce', async () => {
		expect(await loadFails(authorizeParams({ client_id: '' }))).toMatch(/client_id/);
		expect(await loadFails(authorizeParams({ client_id: `${clientId}x` }))).toMatch(/Unknown/);
		expect(await loadFails(authorizeParams({ redirect_uri: '' }))).toMatch(/redirect_uri/);
		expect(await loadFails(authorizeParams({ redirect_uri: `${redirectUri}/` }))).toMatch(
			/not registered/
		);
		expect(
			await loadFails(authorizeParams({ redirect_uri: 'https://evil.example/callback' }))
		).toMatch(/not registered/);
		expect(await loadFails(authorizeParams({ code_challenge: '' }))).toMatch(/PKCE/);
		expect(await loadFails(authorizeParams({ code_challenge_method: 'plain' }))).toMatch(/S256/);
		expect(await loadFails(authorizeParams({ code_challenge_method: '' }))).toMatch(/S256/);
		expect(await loadFails(authorizeParams({ response_type: 'token' }))).toMatch(/response_type/);
		// a missing response_type is read as code
		expect((await loadConsent(authorizeParams({ response_type: '' }))).client.name).toBe(
			`${prefix} client`
		);
	});

	test('the consent post applies the same checks before looking at the token', async () => {
		const result = (await consent(
			authorizeParams({ redirect_uri: 'https://evil.example/cb' }),
			adminToken
		)) as {
			status: number;
		};
		expect(result.status).toBe(400);
		expect(await db.mcpAuthCode.count({ where: { clientId } })).toBe(0);
	});

	test('a bad token re-renders with an error and issues nothing', async () => {
		const result = (await consent(authorizeParams(), 'ari_mcp_nope')) as {
			status: number;
			data: { error: string; client: { name: string } };
		};
		expect(result.status).toBe(400);
		expect(result.data.error).toMatch(/invalid/);
		expect(result.data.client.name).toBe(`${prefix} client`);
		expect(await db.mcpAuthCode.count({ where: { clientId } })).toBe(0);
	});

	test('a valid token redirects with a code bound to the client and the pasted token', async () => {
		const { challenge } = pkcePair();
		await issueCode(authorizeParams({ code_challenge: challenge }));
		const row = await db.mcpAuthCode.findFirstOrThrow({ where: { clientId } });
		expect(row.parentTokenId).toBe(adminTokenId);
		expect(row.redirectUri).toBe(redirectUri);
		expect(row.codeChallenge).toBe(challenge);
		await db.mcpAuthCode.delete({ where: { id: row.id } });
	});
});

describe('token exchange', () => {
	test('rejects a missing verifier, a wrong verifier, wrong redirect_uri and wrong client_id', async () => {
		for (const [overrides, error] of [
			[{ code_verifier: '' }, 'invalid_request'],
			[{ code_verifier: 'not-the-verifier' }, 'invalid_grant'],
			[{ redirect_uri: '' }, 'invalid_grant'],
			[{ redirect_uri: otherRedirectUri }, 'invalid_grant'],
			[{ client_id: '' }, 'invalid_grant'],
			[{ client_id: `${clientId}x` }, 'invalid_grant']
		] as const) {
			const { verifier, challenge } = pkcePair();
			const code = await issueCode(authorizeParams({ code_challenge: challenge }));
			const result = await exchange(exchangeBody(code, verifier, overrides));
			expect([result.status, result.body.error]).toEqual([400, error]);
			// the code is burnt by the failed attempt
			const retry = await exchange(exchangeBody(code, verifier));
			expect(retry.body.error).toBe('invalid_grant');
		}
	});

	test('a code stored without a challenge can never be exchanged', async () => {
		const code = await issueAuthCode({
			userId: adminId,
			clientId,
			parentTokenId: adminTokenId,
			canWrite: false,
			canReview: false,
			programIds: [],
			codeChallenge: '',
			redirectUri
		});
		const result = await exchange(exchangeBody(code, 'anything'));
		expect([result.status, result.body.error]).toEqual([400, 'invalid_grant']);
	});

	test('mints a token derived from the pasted one, capped at its expiry', async () => {
		const parentExpiry = new Date(Date.now() + 86400000); // 1 day: 24 * 60 * 60 * 1000
		const parentToken = await mintToken(adminId, true, {
			expiresAt: parentExpiry,
			canReview: true
		});
		const parentId = await tokenIdOf(parentToken);
		const { verifier, challenge } = pkcePair();
		const code = await issueCode(authorizeParams({ code_challenge: challenge }), parentToken);
		const result = await exchange(exchangeBody(code, verifier));
		expect(result.status).toBe(200);
		expect(result.body.token_type).toBe('Bearer');
		expect(Number(result.body.expires_in)).toBeLessThanOrEqual(86400); // 1 day: 24 * 60 * 60
		const minted = await db.mcpToken.findUniqueOrThrow({
			where: { tokenHash: hashMcpToken(String(result.body.access_token)) }
		});
		expect(minted.parentTokenId).toBe(parentId);
		expect(minted.canWrite).toBe(true);
		expect(minted.canReview).toBe(true);
		expect(minted.expiresAt?.getTime()).toBe(parentExpiry.getTime());
		expect((await validateMcpToken(String(result.body.access_token)))?.user.id).toBe(adminId);
	});

	test('a parent revoked between consent and exchange blocks the exchange', async () => {
		const parentToken = await mintToken(adminId, false);
		const { verifier, challenge } = pkcePair();
		const code = await issueCode(authorizeParams({ code_challenge: challenge }), parentToken);
		await db.mcpToken.update({
			where: { tokenHash: hashMcpToken(parentToken) },
			data: { revokedAt: new Date() }
		});
		const result = await exchange(exchangeBody(code, verifier));
		expect([result.status, result.body.error]).toEqual([400, 'invalid_grant']);
	});

	test('a revoked ancestor blocks the exchange even when the pasted token is untouched', async () => {
		const rootId = await tokenIdOf(await mintToken(adminId, false));
		const parentToken = await mintToken(adminId, false, { parentTokenId: rootId });
		const { verifier, challenge } = pkcePair();
		const code = await issueCode(authorizeParams({ code_challenge: challenge }), parentToken);
		await db.mcpToken.update({ where: { id: rootId }, data: { revokedAt: new Date() } });
		const result = await exchange(exchangeBody(code, verifier));
		expect([result.status, result.body.error]).toEqual([400, 'invalid_grant']);
	});

	test('deleting the pasted token takes its unused codes with it', async () => {
		const parentToken = await mintToken(adminId, false);
		const { verifier, challenge } = pkcePair();
		const code = await issueCode(authorizeParams({ code_challenge: challenge }), parentToken);
		const parentTokenId = await tokenIdOf(parentToken);
		expect(await db.mcpAuthCode.count({ where: { parentTokenId } })).toBe(1);
		expect(await deleteToken(parentTokenId, adminId)).toEqual({ ok: true });
		const before = await db.mcpToken.count({ where: { userId: adminId } });
		const result = await exchange(exchangeBody(code, verifier));
		expect([result.status, result.body.error]).toEqual([400, 'invalid_grant']);
		expect(await db.mcpToken.count({ where: { userId: adminId } })).toBe(before);
	});

	test('a code with no authorizing token is never exchanged', async () => {
		const { verifier, challenge } = pkcePair();
		const code = await issueAuthCode({
			userId: adminId,
			clientId,
			parentTokenId: null,
			canWrite: true,
			canReview: true,
			programIds: [],
			codeChallenge: challenge,
			redirectUri
		});
		const result = await exchange(exchangeBody(code, verifier));
		expect([result.status, result.body.error]).toEqual([400, 'invalid_grant']);
	});

	test('a code redeemed twice at once is consumed once', async () => {
		const code = await issueCode(authorizeParams());
		const consumed = await Promise.all([...Array(5).keys()].map(() => consumeAuthCode(code)));
		expect(consumed.filter(Boolean)).toHaveLength(1);
	});

	test('an unknown grant type or a bad code is an oauth error, not a 500', async () => {
		expect((await exchange({ grant_type: 'client_credentials' })).body.error).toBe(
			'unsupported_grant_type'
		);
		expect((await exchange(exchangeBody('nope', 'nope'))).body.error).toBe('invalid_grant');
	});
});
