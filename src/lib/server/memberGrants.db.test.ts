import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type { ProgramPermission, Track } from '$db';
import { db } from '$lib/server/db';
import { validateMcpToken, type McpContext } from '$lib/server/mcp/auth';
import { callTool, mcpFixture } from '$lib/server/mcp/toolsTestFixture';
import { actions } from '../../routes/p/[program]/(shell)/reviewers/+page.server';

const fixture = mcpFixture('memberGrantsTest');
const { prefix, programId } = fixture;
const managerId = `${prefix}Manager`;
const accountId = `${prefix}Account`;
const accountEmail = `${accountId}@example.com`.toLowerCase();
const invitedEmail = `${prefix}invited@example.com`.toLowerCase();
const consoleLog = spyOn(console, 'log').mockImplementation(() => {});

const unheld = 'You can only grant permissions you hold yourself.';
const outsideScope = 'You can only assign tracks inside your own track scope.';

let manager: McpContext;

const asManager = async (permissions: ProgramPermission[], tracks: Track[]) => {
	await db.membership.update({
		where: { userId_programId: { userId: managerId, programId } },
		data: { permissions: ['MANAGE_REVIEWERS', ...permissions], tracks }
	});
	manager = (await validateMcpToken(await fixture.mintToken(managerId, true)))!;
};

async function addInBrowser(emails: string[], permissions: string[], tracks: string[]) {
	const form = new FormData();
	for (const email of emails) form.append('emails', email);
	for (const permission of permissions) form.append('permissions', permission);
	for (const track of tracks) form.append('tracks', track);
	return (await actions.add({
		request: new Request('http://localhost/', { method: 'POST', body: form }),
		params: { program: programId },
		locals: { user: manager.user, sessionId: null }
	} as never)) as { status?: number; data?: { error: string }; added?: number };
}

const addWithToken = (email: string, permissions?: string[], tracks?: string[]) =>
	callTool<{ result: string }>(
		'add_member',
		{ program: programId, email, permissions, tracks },
		manager
	);

const accountAccess = () =>
	db.membership.findUnique({
		where: { userId_programId: { userId: accountId, programId } },
		select: { permissions: true, tracks: true }
	});
const pendingInvites = () =>
	db.invite.findMany({
		where: { programId, acceptedAt: null },
		select: { email: true, permissions: true, tracks: true }
	});
const nothingWritten = async () => {
	expect(await accountAccess()).toBeNull();
	expect(await pendingInvites()).toEqual([]);
	expect(await db.activityEvent.count({ where: { programId, kind: 'MEMBER' } })).toBe(0);
};

beforeAll(async () => {
	await fixture.create();
	await db.user.createMany({
		data: [managerId, accountId].map((id) => ({
			id,
			email: `${id}@example.com`.toLowerCase(),
			name: id,
			avatarColor: '#338eda'
		}))
	});
	await db.membership.create({ data: { userId: managerId, programId } });
});

beforeEach(async () => {
	await db.membership.deleteMany({ where: { userId: accountId, programId } });
	await db.invite.deleteMany({ where: { programId } });
	await db.activityEvent.deleteMany({ where: { programId, kind: 'MEMBER' } });
	await asManager(['VIEW_REVIEWED'], ['software']);
});

afterAll(async () => {
	await fixture.remove();
	await db.user.deleteMany({ where: { id: { in: [managerId, accountId] } } });
	consoleLog.mockRestore();
});

describe('the add reviewer action', () => {
	test('refuses an unheld permission or an outside track before anyone is added', async () => {
		for (const emails of [[accountEmail], [invitedEmail], [accountEmail, invitedEmail]]) {
			for (const [permissions, tracks, message] of [
				[['OVERRIDE_DECISIONS'], ['software'], unheld],
				[['VIEW_REVIEWED', 'MANAGE_SETTINGS'], ['software'], unheld],
				[[], ['hardware'], outsideScope],
				[['VIEW_REVIEWED'], ['software', 'hardware'], outsideScope]
			] as [string[], string[], string][]) {
				const refused = await addInBrowser(emails, permissions, tracks);
				expect([refused.status, refused.data?.error]).toEqual([403, message]);
				await nothingWritten();
			}
		}
	});

	test('the default track is checked like a picked one', async () => {
		await asManager([], ['hardware']);
		const refused = await addInBrowser([accountEmail, invitedEmail], [], []);
		expect([refused.status, refused.data?.error]).toEqual([403, outsideScope]);
		await nothingWritten();
		expect(await addInBrowser([accountEmail], [], ['hardware'])).toMatchObject({ added: 1 });
	});

	test('grants what the manager holds, in their own track', async () => {
		expect(
			await addInBrowser([accountEmail, invitedEmail], ['VIEW_REVIEWED'], ['software'])
		).toMatchObject({ success: true, added: 2 });
		const access = { permissions: ['VIEW_REVIEWED'], tracks: ['software'] };
		expect(await accountAccess()).toEqual(access as never);
		expect(await pendingInvites()).toEqual([{ email: invitedEmail, ...access }] as never);
	});

	test('one refused invite update stops the whole request', async () => {
		await db.invite.create({
			data: { email: invitedEmail, programId, permissions: ['SECOND_PASS'], tracks: ['software'] }
		});
		const refused = await addInBrowser(
			[accountEmail, invitedEmail],
			['SECOND_PASS', 'VIEW_FRAUD'],
			['software']
		);
		expect(refused.data?.error).toBe(unheld);
		expect(await accountAccess()).toBeNull();
		// what the invite already carried may stay, but nothing new is added to it
		const kept = await addInBrowser([invitedEmail], ['SECOND_PASS'], ['software', 'hardware']);
		expect(kept.status).toBe(403);
		expect(await pendingInvites()).toEqual([
			{ email: invitedEmail, permissions: ['SECOND_PASS'], tracks: ['software'] }
		]);
		expect(await addInBrowser([invitedEmail], ['SECOND_PASS'], ['software'])).toMatchObject({
			added: 1
		});
	});
});

describe('add_member', () => {
	test('refuses the same grants, for an account and for an invite', async () => {
		for (const email of [accountEmail, invitedEmail]) {
			await expect(addWithToken(email, ['OVERRIDE_DECISIONS'], ['software'])).rejects.toThrow(
				unheld
			);
			await expect(addWithToken(email, [], ['hardware'])).rejects.toThrow(outsideScope);
			await expect(
				addWithToken(email, ['VIEW_REVIEWED'], ['software', 'hardware'])
			).rejects.toThrow(outsideScope);
			await nothingWritten();
		}
		await asManager([], ['hardware']);
		for (const email of [accountEmail, invitedEmail]) {
			await expect(addWithToken(email)).rejects.toThrow(outsideScope);
		}
		await nothingWritten();
	});

	test('grants inside the manager’s own reach', async () => {
		expect((await addWithToken(accountEmail, ['VIEW_REVIEWED'], ['software'])).result).toBe(
			'added'
		);
		expect((await addWithToken(invitedEmail, ['VIEW_REVIEWED'])).result).toBe('invited');
		const access = { permissions: ['VIEW_REVIEWED'], tracks: ['software'] };
		expect(await accountAccess()).toEqual(access as never);
		expect(await pendingInvites()).toEqual([{ email: invitedEmail, ...access }] as never);
	});
});
