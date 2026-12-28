import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	spyOn,
	test
} from 'bun:test';
import { claimSubmission } from '$lib/server/claims';
import { db } from '$lib/server/db';
import { generateMcpToken, validateMcpToken } from '$lib/server/mcp/auth';
import { callTool } from '$lib/server/mcp/toolsTestFixture';
import { grantReauth, touchReauth } from '$lib/server/reauth';
import { claimShip, heartbeatShip } from './claimActions';
import { formOf, longAudit, reviewFixtures } from './reviewTestFixtures';
import { editShip, uploadShipImage } from './shipEdit';
import { launchVm } from './vmActions';

const fixtures = reviewFixtures('reauthGateTest');
const { programId } = fixtures;
const otherProgramId = `${programId}Other`;
let reviewer: App.SessionUser;
let secondPasser: App.SessionUser;

const vmCalls: string[] = [];
let platform: ReturnType<typeof Bun.serve>;
const vmEnv = { base: process.env.VM_API_BASE, token: process.env.VM_API_TOKEN };
const consoleLog = spyOn(console, 'log').mockImplementation(() => {});

const lapsed = () => new Date(Date.now() - 3660000); // 61 minutes: 61 * 60 * 1000, the ttl is 60
const setGrant = (lastActiveAt: Date, userId = reviewer.id, grantProgramId = programId) =>
	db.reviewerReauth.upsert({
		where: { userId_programId: { userId, programId: grantProgramId } },
		create: { userId, programId: grantProgramId, reauthAt: lastActiveAt, lastActiveAt },
		update: { lastActiveAt }
	});
const lastActive = async (grantProgramId = programId) =>
	(
		await db.reviewerReauth.findUniqueOrThrow({
			where: { userId_programId: { userId: reviewer.id, programId: grantProgramId } }
		})
	).lastActiveAt.getTime();

const refused = {
	ok: false,
	status: 401,
	failure: { code: 'reauthRequired', reauth: true }
};
const launch = (submissionId: string, user = reviewer) =>
	launchVm(user, programId, submissionId, formOf({ type: 'linux' }));

beforeAll(async () => {
	await fixtures.setup({ reviewerReauth: true, reviewerReauthTtlMinutes: 60, allowVms: true });
	reviewer = await fixtures.user('Reviewer', { permissions: ['USE_VMS'] });
	secondPasser = await fixtures.user('SecondPasser', { permissions: ['USE_VMS', 'SECOND_PASS'] });
	await db.program.create({
		data: { id: otherProgramId, name: otherProgramId, color: '#338eda', reviewerReauth: true }
	});
	platform = Bun.serve({
		port: 0,
		fetch(request) {
			vmCalls.push(`${request.method} ${new URL(request.url).pathname}`);
			return Response.json({ vmid: 4242, name: 'vm1', guac: { url: 'https://example.com/vm' } });
		}
	});
	process.env.VM_API_BASE = `http://localhost:${platform.port}`;
	process.env.VM_API_TOKEN = 'token';
});

beforeEach(async () => {
	vmCalls.length = 0;
	await db.reviewerReauth.deleteMany({
		where: { userId: { in: [reviewer.id, secondPasser.id] } }
	});
});

afterEach(async () => {
	await db.reviewerVm.deleteMany({ where: { programId } });
});

afterAll(async () => {
	for (const [name, value] of [
		['VM_API_BASE', vmEnv.base],
		['VM_API_TOKEN', vmEnv.token]
	] as const) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	await platform.stop(true);
	await db.program.deleteMany({ where: { id: otherProgramId } });
	await fixtures.cleanup();
	consoleLog.mockRestore();
});

describe('launchVm', () => {
	test('a missing or lapsed grant never reaches the platform and keeps the running vm', async () => {
		const ship = await fixtures.ship('Vm');
		await db.reviewerVm.create({
			data: {
				submissionId: ship.id,
				reviewerId: reviewer.id,
				programId,
				vmid: 7,
				vmType: 'linux',
				name: 'vm0',
				guacUrl: 'https://example.com/vm'
			}
		});
		expect(await launch(ship.id)).toMatchObject(refused);
		await setGrant(lapsed());
		expect(await launch(ship.id)).toMatchObject(refused);
		expect(vmCalls).toEqual([]);
		expect((await db.reviewerVm.findFirstOrThrow({ where: { submissionId: ship.id } })).vmid).toBe(
			7
		);

		await grantReauth(reviewer.id, programId);
		expect(await launch(ship.id)).toEqual({ ok: true, data: { success: true } });
		expect(vmCalls).toContain('POST /vms');
		expect((await db.reviewerVm.findFirstOrThrow({ where: { submissionId: ship.id } })).vmid).toBe(
			4242
		);
	});

	test('a held ship is not a claim, so its second passer needs no step-up', async () => {
		const held = await fixtures.ship('VmHeld', { status: 'secondpass' });
		expect((await launch(held.id, secondPasser)).ok).toBe(true);
	});
});

describe('editing a ship', () => {
	test('neither an edit nor an upload lands without a fresh grant', async () => {
		const ship = await fixtures.ship('Edit');
		const email = `${ship.firstMaker.toLowerCase()}@example.com`;
		const edit = () =>
			editShip(
				reviewer,
				programId,
				ship.id,
				formOf({
					title: 'Renamed ship',
					track: 'software',
					description: 'A ship for a test.',
					repoUrl: 'https://github.com/maker/ship',
					demoUrl: 'https://example.com/demo',
					thumbnailUrl: '',
					hackatimeProjects: JSON.stringify(['ship']),
					authorNames: JSON.stringify({ [email]: 'EditOne' })
				})
			);
		const upload = () => uploadShipImage(reviewer, programId, ship.id, new FormData());

		for (const prepare of [async () => {}, () => setGrant(lapsed())]) {
			await prepare();
			expect(await edit()).toMatchObject(refused);
			expect(await upload()).toMatchObject(refused);
		}
		const untouched = await db.submission.findUniqueOrThrow({ where: { id: ship.id } });
		expect(untouched.title).toBe('Edit ship');
		expect(await fixtures.deliveries(ship.id)).toEqual([]);
		expect(await fixtures.events(ship.id)).toEqual([]);

		await grantReauth(reviewer.id, programId);
		expect(await edit()).toMatchObject({ ok: true, data: { changed: 1 } });
		// past the gate: an empty form has no file to store
		expect(await upload()).toMatchObject({ ok: false, failure: { code: 'uploadFailed' } });
	});
});

describe('heartbeat', () => {
	test('keeps a live grant alive and leaves a lapsed one lapsed', async () => {
		const ship = await fixtures.ship('Beat');
		await claimSubmission(ship.id, reviewer.id);
		const earlier = new Date(Date.now() - 1800000); // 30 minutes: 30 * 60 * 1000
		await setGrant(earlier);
		expect(await heartbeatShip(reviewer, programId, ship.id)).toEqual({ ok: true, lost: false });
		expect(await lastActive()).toBeGreaterThan(earlier.getTime());

		const expired = lapsed();
		await setGrant(expired);
		await heartbeatShip(reviewer, programId, ship.id);
		await touchReauth(reviewer.id, programId);
		expect(await lastActive()).toBe(expired.getTime());
		expect(await claimShip(reviewer, programId, ship.id)).toMatchObject(refused);
	});

	test('a claim in one program does nothing for a grant in another', async () => {
		const ship = await fixtures.ship('BeatElsewhere');
		await claimSubmission(ship.id, reviewer.id);
		const claimedAt = async () =>
			(await db.submission.findUniqueOrThrow({ where: { id: ship.id } })).claimedAt?.getTime();
		const before = await claimedAt();
		const earlier = new Date(Date.now() - 1800000); // 30 minutes: 30 * 60 * 1000
		await setGrant(earlier, reviewer.id, otherProgramId);
		const member: App.SessionUser = {
			...reviewer,
			memberships: [
				...reviewer.memberships,
				{ ...reviewer.memberships[0], programId: otherProgramId }
			]
		};
		expect(await heartbeatShip(member, otherProgramId, ship.id)).toEqual({ ok: false, lost: true });
		expect(await lastActive(otherProgramId)).toBe(earlier.getTime());
		expect(await claimedAt()).toBe(before);
	});
});

describe('review tokens', () => {
	test('a fresh browser grant opens nothing for a token and is not prolonged by one', async () => {
		const ship = await fixtures.ship('Token');
		const { raw, hash, last4 } = generateMcpToken();
		await db.mcpToken.create({
			data: { tokenHash: hash, userId: reviewer.id, label: 'token', last4, canReview: true }
		});
		const context = (await validateMcpToken(raw))!;
		const earlier = new Date(Date.now() - 1800000); // 30 minutes: 30 * 60 * 1000
		await setGrant(earlier);

		await expect(callTool('claim_submission', { id: ship.id }, context)).rejects.toThrow(
			'which a token cannot do'
		);
		await expect(
			callTool(
				'decide_submission',
				{ id: ship.id, decision: 'rejected', noteToMaker: 'No.', auditNote: longAudit },
				context
			)
		).rejects.toThrow('which a token cannot do');
		expect(await lastActive()).toBe(earlier.getTime());
		expect(await db.submission.findUniqueOrThrow({ where: { id: ship.id } })).toMatchObject({
			status: 'pending',
			claimedById: null
		});
		// the same grant still works where it was made
		expect((await claimShip(reviewer, programId, ship.id)).ok).toBe(true);
	});
});
