import type { Prisma } from '$db';
import { db } from '$lib/server/db';

// union, not union all: dropping repeats is what ends a loop in the data
export async function descendantTokenIds(
	rootId: string,
	client: Prisma.TransactionClient = db
): Promise<string[]> {
	const rows = await client.$queryRaw<{ id: string }[]>`
		WITH RECURSIVE "descendant" AS (
			SELECT "id" FROM "McpToken" WHERE "parentTokenId" = ${rootId}
			UNION
			SELECT "child"."id" FROM "McpToken" "child"
			JOIN "descendant" ON "child"."parentTokenId" = "descendant"."id"
		)
		SELECT "id" FROM "descendant" WHERE "id" <> ${rootId}`;
	return rows.map((row) => row.id);
}

export async function lineageRevoked(
	tokenId: string,
	client: Prisma.TransactionClient = db
): Promise<boolean> {
	const [row] = await client.$queryRaw<{ revoked: boolean }[]>`
		WITH RECURSIVE "lineage" AS (
			SELECT "id", "parentTokenId", "revokedAt" FROM "McpToken" WHERE "id" = ${tokenId}
			UNION
			SELECT "parent"."id", "parent"."parentTokenId", "parent"."revokedAt" FROM "McpToken" "parent"
			JOIN "lineage" ON "parent"."id" = "lineage"."parentTokenId"
		)
		SELECT COALESCE(bool_or("revokedAt" IS NOT NULL), true) AS "revoked" FROM "lineage"`;
	return row.revoked;
}

async function revokeTree(client: Prisma.TransactionClient, rootId: string): Promise<void> {
	const revokedAt = new Date();
	let ids = [rootId];
	// an exchange share-locks the parent until its child commits, so the next pass finds that child
	while (ids.length > 0) {
		await client.mcpToken.updateMany({
			where: { id: { in: ids }, revokedAt: null },
			data: { revokedAt }
		});
		const live = await client.mcpToken.findMany({
			where: { id: { in: await descendantTokenIds(rootId, client) }, revokedAt: null },
			select: { id: true }
		});
		ids = live.map((token) => token.id);
	}
}

// a parent losing trust takes everything derived from it along
export async function revokeTokenTree(rootId: string): Promise<void> {
	await db.$transaction((transaction) => revokeTree(transaction, rootId));
}

// deleting the row nulls the children's link, so nothing could trace them back afterwards
export async function deleteTokenTree(rootId: string): Promise<void> {
	await db.$transaction(async (transaction) => {
		await revokeTree(transaction, rootId);
		await transaction.mcpToken.deleteMany({ where: { id: rootId } });
	});
}

export interface DerivedToken {
	tokenHash: string;
	last4: string;
	label: string;
	userId: string;
	canWrite: boolean;
	canReview: boolean;
	programIds: string[];
	expiresAt: Date;
}

export async function mintDerivedToken(
	parentTokenId: string,
	token: DerivedToken
): Promise<{ expiresAt: Date } | null> {
	return db.$transaction(async (transaction) => {
		const [parent] = await transaction.$queryRaw<{ id: string }[]>`
			SELECT "id" FROM "McpToken" WHERE "id" = ${parentTokenId} FOR SHARE`;
		if (!parent || (await lineageRevoked(parentTokenId, transaction))) return null;
		const { expiresAt: parentExpiry } = await transaction.mcpToken.findUniqueOrThrow({
			where: { id: parentTokenId },
			select: { expiresAt: true }
		});
		if (parentExpiry && parentExpiry.getTime() <= Date.now()) return null;
		// a derived token never outlives the one that authorized it
		const expiresAt =
			parentExpiry && parentExpiry.getTime() < token.expiresAt.getTime()
				? parentExpiry
				: token.expiresAt;
		await transaction.mcpToken.create({ data: { ...token, expiresAt, parentTokenId } });
		return { expiresAt };
	});
}
