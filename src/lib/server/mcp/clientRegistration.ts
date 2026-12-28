import { createHmac } from 'node:crypto';
import { isIP } from 'node:net';
import type { Prisma } from '$db';
import { env } from '$env/dynamic/private';
import { db } from '$lib/server/db';

export function sourceNetwork(address: string): string {
	const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
	if (mapped) return mapped[1];
	if (isIP(address) !== 6) return address;
	const [head, tail] = address
		.toLowerCase()
		.split('::')
		.map((half) => (half ? half.split(':') : []));
	const groups = tail
		? [...head, ...new Array<string>(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail]
		: head;
	return groups
		.slice(0, 4) // one ipv6 subscriber holds a whole /64: 64 / 16 bits a group
		.map((group) => group.replace(/^0+(?=.)/, ''))
		.join(':');
}

const sourceHashOf = (address: string) =>
	createHmac('sha256', env.TOKEN_ENC_KEY ?? '')
		.update(`mcpOauthClient:${sourceNetwork(address)}`)
		.digest('hex');

const equivalentClient = (
	client: Prisma.TransactionClient,
	clientName: string,
	redirectUris: string[]
) =>
	client.mcpOauthClient.findFirst({
		where: { clientName, redirectUris: { equals: redirectUris } },
		orderBy: { createdAt: 'asc' }
	});

// a client holds no secret, so the same name and redirect uris are the same client
export async function registerClient(clientName: string, uris: string[], address: string) {
	const redirectUris = [...new Set(uris)].sort();
	const known = await equivalentClient(db, clientName, redirectUris);
	if (known) return known;

	const sourceHash = sourceHashOf(address);
	const createdAt = { gte: new Date(Date.now() - 3600000) }; // 1 hour: 60 * 60 * 1000
	return db.$transaction(async (transaction) => {
		// parallel calls would all count before any of them inserts
		await transaction.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('McpOauthClient'))`;
		const registered = await equivalentClient(transaction, clientName, redirectUris);
		if (registered) return registered;
		const fromSource = await transaction.mcpOauthClient.count({ where: { sourceHash, createdAt } });
		if (fromSource >= 20) return null; // per network and hour: room for an office behind one address
		const fromAnyone = await transaction.mcpOauthClient.count({ where: { createdAt } });
		if (fromAnyone >= 1000) return null; // per hour: 50 networks at their own limit of 20
		return transaction.mcpOauthClient.create({ data: { clientName, redirectUris, sourceHash } });
	});
}
