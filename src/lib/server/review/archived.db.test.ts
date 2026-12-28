import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type { ProgramStatus } from '$db';
import { createSession, validateSession } from '$lib/server/auth';
import { canAccessProgram, sessionMemberships } from '$lib/server/authz';
import { claimSubmission } from '$lib/server/claims';
import { db } from '$lib/server/db';
import { generateMcpToken, validateMcpToken } from '$lib/server/mcp/auth';
import { callTool } from '$lib/server/mcp/toolsTestFixture';
import { archiveProgram, unarchiveProgram } from '$lib/server/settings/status';
import { actions as reviewedActions } from '../../../routes/p/[program]/(shell)/reviewed/+page.server';
import { claimShip, heartbeatShip, takeoverShip } from './claimActions';
import { decideShip } from './decide';
import { saveDraft } from './draft';
import { loadReviewPage } from './load';
import { requeueShip, revertShip } from './overrides';
import { resyncShip } from './resync';
import {
	decisionForm,
	formOf,
	longAudit,
	reviewFixtures,
	thrownStatus
} from './reviewTestFixtures';
import { confirmSecondPass } from './secondPass';
import { returnSecondPass } from './secondPassReturn';
import { uploadShipImage } from './shipEdit';
import { launchVm } from './vmActions';
import { dismissWarning } from './warnings';

const fixtures = reviewFixtures('archivedTest');
const { programId } = fixtures;
const consoleLog = spyOn(console, 'log').mockImplementation(() => {});
let reviewer: App.SessionUser;
let organizer: App.SessionUser;
let settingsManager: App.SessionUser;

const setStatus = (status: ProgramStatus) =>
	db.program.update({ where: { id: programId }, data: { status } });
const statusOf = async (id: string) =>
	(await db.submission.findUniqueOrThrow({ where: { id } })).status;

async function signedInAs(user: App.SessionUser): Promise<App.SessionUser> {
	const { rawToken } = await createSession(user.id);
	const session = (await validateSession(rawToken))!;
	return { ...user, memberships: sessionMemberships(session.user.memberships) };
}

async function tokenOf(user: App.SessionUser) {
	const { raw, hash, last4 } = generateMcpToken();
	await db.mcpToken.create({
		data: {
			tokenHash: hash,
			userId: user.id,
			label: 'token',
			last4,
			canReview: true,
			canWrite: true
		}
	});
	return (await validateMcpToken(raw))!;
}

beforeAll(async () => {
	await fixtures.setup({ allowVms: true });
	reviewer = await fixtures.user('Reviewer', {
		permissions: ['VIEW_REVIEWED', 'SECOND_PASS', 'OVERRIDE_DECISIONS', 'USE_VMS']
	});
	organizer = await fixtures.user('Organizer', { isPoc: true });
	settingsManager = await fixtures.user('Settings', { permissions: ['MANAGE_SETTINGS'] });
});

beforeEach(async () => {
	await setStatus('ACTIVE');
});

afterAll(async () => {
	await fixtures.cleanup();
	consoleLog.mockRestore();
});

describe('access to an archived program', () => {
	test('reviewers lose their seat, whoever can restore it keeps one', async () => {
		for (const status of ['DRAFT', 'ACTIVE'] as const) {
			await setStatus(status);
			for (const user of [reviewer, organizer, settingsManager])
				expect(canAccessProgram(await signedInAs(user), programId)).toBe(true);
		}
		await setStatus('ARCHIVED');
		expect(canAccessProgram(await signedInAs(reviewer), programId)).toBe(false);
		expect(canAccessProgram(await signedInAs(organizer), programId)).toBe(true);
		expect(canAccessProgram(await signedInAs(settingsManager), programId)).toBe(true);
		await setStatus('ACTIVE');
		expect(canAccessProgram(await signedInAs(reviewer), programId)).toBe(true);
	});

	test('a token follows its owner out', async () => {
		const ship = await fixtures.ship('TokenRead');
		const read = async (user: App.SessionUser) =>
			callTool<{ id: string }>('get_submission', { id: ship.id }, await tokenOf(user));
		expect(await read(reviewer)).toBeTruthy();
		await setStatus('ARCHIVED');
		await expect(read(reviewer)).rejects.toThrow('No submission with id');
		expect(await read(organizer)).toBeTruthy();
		await expect(
			callTool(
				'decide_submission',
				{ id: ship.id, decision: 'rejected', noteToMaker: 'No.', auditNote: longAudit },
				await tokenOf(organizer)
			)
		).rejects.toMatchObject({ status: 409 });
		expect(await statusOf(ship.id)).toBe('pending');
	});

	test('an organizer opens a ship read-only', async () => {
		const open = await fixtures.ship('Read');
		const held = await fixtures.ship('ReadHeld', { status: 'secondpass' });
		const decided = await fixtures.ship('ReadDecided', { status: 'approved' });
		const page = (submissionId: string) =>
			loadReviewPage({
				user: organizer,
				programId,
				submissionId,
				url: new URL(`http://localhost/p/${programId}/review/${submissionId}`),
				meta: {
					color: '#338eda',
					archived: true,
					excludeOwnProjects: false,
					reauthRequired: true,
					reauthTtlMinutes: 60,
					reviewGoal: 10,
					allowVms: true,
					allowDeflation: true,
					hoursJustification: false
				}
			});
		expect(await page(open.id)).toMatchObject({
			lock: { claimable: false, readOnly: true },
			liveChecks: null,
			state: { archived: true, canLaunchVm: false }
		});
		expect((await page(held.id)).state.canEditHeld).toBe(false);
		expect((await page(decided.id)).state.canRevert).toBe(false);
	});
});

describe('review writes on an archived program', () => {
	test('every one is refused, for people still holding a session from before', async () => {
		const open = await fixtures.ship('Write');
		const held = await fixtures.ship('WriteHeld');
		await db.program.update({ where: { id: programId }, data: { secondPass: true } });
		expect((await decideShip('approved', reviewer, programId, held.id, decisionForm())).ok).toBe(
			true
		);
		await db.program.update({ where: { id: programId }, data: { secondPass: false } });
		const decided = await fixtures.ship('WriteDecided');
		await decideShip('approved', reviewer, programId, decided.id, decisionForm());
		await claimSubmission(open.id, reviewer.id);
		const sent = (await fixtures.deliveries(decided.id)).length;
		await setStatus('ARCHIVED');

		const texts = () => formOf({ public: 'Sorry', audit: 'Undo', reason: 'Undo' });
		const resend = (user: App.SessionUser) =>
			reviewedActions.resend({
				request: new Request('http://localhost/', {
					method: 'POST',
					body: formOf({ id: decided.id })
				}),
				params: { program: programId },
				locals: { user, sessionId: null }
			} as never);
		for (const [name, write] of [
			['decide', () => decideShip('rejected', reviewer, programId, open.id, decisionForm())],
			['confirm', () => confirmSecondPass(organizer, programId, held.id, null)],
			['return', () => returnSecondPass(organizer, programId, held.id, texts())],
			['revert', () => revertShip(reviewer, programId, decided.id, texts())],
			['requeue', () => requeueShip(reviewer, programId, decided.id, texts())],
			['resync', () => resyncShip(reviewer, programId, open.id)],
			['launchVm', () => launchVm(reviewer, programId, open.id, formOf({ type: 'linux' }))],
			['dismiss', () => dismissWarning(reviewer, programId, open.id, formOf({ warningId: 'one' }))],
			['upload', () => uploadShipImage(reviewer, programId, open.id, new FormData())],
			['resend', () => resend(reviewer)]
		] as const) {
			expect([name, await thrownStatus(write as () => Promise<unknown>)]).toEqual([name, 409]);
		}
		for (const claim of [claimShip, takeoverShip]) {
			expect(await claim(reviewer, programId, open.id)).toMatchObject({
				ok: false,
				status: 409,
				failure: { code: 'shipClosed', closed: true }
			});
		}
		expect(await saveDraft(reviewer, programId, open.id, {})).toEqual({
			ok: false,
			status: 409,
			error: 'archived'
		});
		expect(await heartbeatShip(reviewer, programId, open.id)).toEqual({ ok: false, lost: true });

		expect([await statusOf(open.id), await statusOf(held.id), await statusOf(decided.id)]).toEqual([
			'pending',
			'secondpass',
			'approved'
		]);
		expect(await fixtures.deliveries(decided.id)).toHaveLength(sent);

		await setStatus('ACTIVE');
		expect((await decideShip('rejected', reviewer, programId, open.id, decisionForm())).ok).toBe(
			true
		);
	});

	test('requeue through a token is refused too', async () => {
		const ship = await fixtures.ship('TokenRequeue', { status: 'approved' });
		await setStatus('ARCHIVED');
		await expect(
			callTool('requeue_submission', { id: ship.id, auditReason: 'Undo' }, await tokenOf(organizer))
		).rejects.toMatchObject({ status: 409 });
		expect(await statusOf(ship.id)).toBe('approved');
	});

	test('a decision that reaches its commit after the archive waits for it and fails', async () => {
		const ship = await fixtures.ship('Commit');
		let archived = () => {};
		const locked = new Promise<void>((resolve) => (archived = resolve));
		// the archive holds the program row while the decision passes its early checks and queues up
		const archive = db.$transaction(async (transaction) => {
			await transaction.program.update({ where: { id: programId }, data: { status: 'ARCHIVED' } });
			archived();
			await Bun.sleep(300); // long enough for the decision to be waiting on the row
		});
		await locked;
		const decision = thrownStatus(() =>
			decideShip('approved', reviewer, programId, ship.id, decisionForm())
		);
		await archive;
		expect(await decision).toBe(409);
		expect(await statusOf(ship.id)).toBe('pending');
		expect(await db.review.count({ where: { submissionId: ship.id } })).toBe(0);
	});

	test('no decision is recorded after the archive, however the two interleave', async () => {
		for (let round = 0; round < 8; round++) {
			await unarchiveProgram(programId, organizer.id);
			const ship = await fixtures.ship(`Race${round}`);
			const [decided] = await Promise.all([
				thrownStatus(() => decideShip('approved', reviewer, programId, ship.id, decisionForm())),
				Bun.sleep(round * 2).then(() => archiveProgram(programId, organizer.id)) // 0 to 14 ms in
			]);
			const [review] = await db.review.findMany({ where: { submissionId: ship.id } });
			expect(Boolean(review)).toBe(decided === null);
			expect(await statusOf(ship.id)).toBe(review ? 'approved' : 'pending');
		}
	});
});
