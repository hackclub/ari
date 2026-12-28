import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { db } from '$lib/server/db';
import { hashMcpToken, validateMcpToken } from './auth';
import { descendantTokenIds, mintDerivedToken, revokeTokenTree } from './tokenLineage';
import { deleteToken, revokeToken } from './tokens';
import { mcpFixture } from './toolsTestFixture';

const fixture = mcpFixture('tokenLineageTest');
const { prefix, adminId, mintToken } = fixture;

const tokenIdOf = async (raw: string) =>
	(await db.mcpToken.findUniqueOrThrow({ where: { tokenHash: hashMcpToken(raw) } })).id;

beforeAll(fixture.create);
afterAll(fixture.remove);

describe('token lineage', () => {
	test('revoking a parent revokes every derived token, however deep', async () => {
		const rootId = await tokenIdOf(await mintToken(adminId, false));
		const childId = await tokenIdOf(await mintToken(adminId, false, { parentTokenId: rootId }));
		const grandchildId = await tokenIdOf(
			await mintToken(adminId, false, { parentTokenId: childId })
		);
		const unrelatedId = await tokenIdOf(await mintToken(adminId, false));
		expect((await descendantTokenIds(rootId)).sort()).toEqual([childId, grandchildId].sort());

		await revokeTokenTree(rootId);
		const rows = await db.mcpToken.findMany({
			where: { id: { in: [rootId, childId, grandchildId, unrelatedId] } },
			select: { id: true, revokedAt: true }
		});
		const revoked = rows.filter((row) => row.revokedAt).map((row) => row.id);
		expect(revoked.sort()).toEqual([rootId, childId, grandchildId].sort());
	});

	const mintChain = async (length: number) => {
		const tokens = [await mintToken(adminId, false)];
		while (tokens.length < length) {
			const parentTokenId = await tokenIdOf(tokens.at(-1)!);
			tokens.push(await mintToken(adminId, false, { parentTokenId }));
		}
		return tokens;
	};

	test('a chain of 15 is revoked to its end, by revoke and by delete', async () => {
		for (const end of [revokeToken, deleteToken]) {
			const tokens = await mintChain(15);
			expect(await validateMcpToken(tokens.at(-1)!)).not.toBeNull();
			expect(await end(await tokenIdOf(tokens[0]), adminId)).toEqual({ ok: true });
			for (const token of tokens) expect(await validateMcpToken(token)).toBeNull();
			const left = await db.mcpToken.findMany({
				where: { tokenHash: { in: tokens.map(hashMcpToken) } },
				select: { revokedAt: true }
			});
			expect(left.every((token) => token.revokedAt !== null)).toBe(true);
		}
	});

	test('a token is refused when only an ancestor is revoked, or the chain loops', async () => {
		const tokens = await mintChain(12);
		const rootId = await tokenIdOf(tokens[0]);
		await db.mcpToken.update({ where: { id: rootId }, data: { revokedAt: new Date() } });
		expect(await validateMcpToken(tokens.at(-1)!)).toBeNull();

		const looped = await mintChain(3);
		const [firstId, , lastId] = await Promise.all(looped.map(tokenIdOf));
		await db.mcpToken.update({ where: { id: firstId }, data: { parentTokenId: lastId } });
		expect(await validateMcpToken(looped[1])).not.toBeNull();
		await revokeTokenTree(firstId);
		for (const token of looped) expect(await validateMcpToken(token)).toBeNull();
	});

	test('no exchange that races a revocation leaves a live token behind', async () => {
		for (let round = 0; round < 10; round++) {
			const tokens = await mintChain(3);
			const [rootId, , parentTokenId] = await Promise.all(tokens.map(tokenIdOf));
			const hashes = [...Array(4).keys()].map((index) => `${prefix}Race${round}x${index}`);
			const mint = (tokenHash: string) =>
				mintDerivedToken(parentTokenId, {
					tokenHash,
					last4: 'race',
					label: `${prefix} race`,
					userId: adminId,
					canWrite: false,
					canReview: false,
					programIds: [],
					expiresAt: new Date(Date.now() + 86400000) // 1 day: 24 * 60 * 60 * 1000
				});
			await Promise.all([
				mint(hashes[0]),
				mint(hashes[1]),
				round % 2 ? revokeTokenTree(rootId) : deleteToken(parentTokenId, adminId),
				mint(hashes[2]),
				mint(hashes[3])
			]);
			expect(
				await db.mcpToken.count({ where: { tokenHash: { in: hashes }, revokedAt: null } })
			).toBe(0);
		}
	});
});
