import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { ReviewDecision, SubmissionStatus, Track } from '$db';
import { generateMcpToken, validateMcpToken } from '$lib/server/mcp/auth';
import { callTool } from '$lib/server/mcp/toolsTestFixture';
import { db } from '$lib/server/db';
import { actions as reviewedActions } from '../../../routes/p/[program]/(shell)/reviewed/+page.server';
import { decideShip } from './decide';
import { loadReviewPage } from './load';
import { decisionForm, formOf, reviewFixtures } from './reviewTestFixtures';

const fixtures = reviewFixtures('historyAccessTest');
const { prefix, programId } = fixtures;
const consoleLog = spyOn(console, 'log').mockImplementation(() => {});
let author: App.SessionUser;
let plain: App.SessionUser;
let historian: App.SessionUser;
let softwareOnly: App.SessionUser;
let secondPasser: App.SessionUser;
let organizer: App.SessionUser;

const pageFor = (user: App.SessionUser, submissionId: string) =>
	loadReviewPage({
		user,
		programId,
		submissionId,
		url: new URL(`http://localhost/p/${programId}/review/${submissionId}`),
		meta: {
			color: '#338eda',
			archived: false,
			excludeOwnProjects: true,
			reauthRequired: false,
			reauthTtlMinutes: 60,
			reviewGoal: 10,
			allowVms: false,
			allowDeflation: true,
			hoursJustification: false
		}
	});

async function version(
	project: string,
	number: number,
	options: {
		status?: SubmissionStatus;
		track?: Track;
		decision?: ReviewDecision;
		makerEmail?: string;
	} = {}
) {
	const label = `${project}${number}`;
	const ship = await fixtures.ship(label, {
		externalId: `${prefix}${project}`,
		version: number,
		status: options.status,
		track: options.track,
		makerEmail: options.makerEmail
	});
	if (options.decision) {
		await db.review.create({
			data: {
				id: `${ship.id}Review`,
				submissionId: ship.id,
				reviewerId: author.id,
				decision: options.decision,
				noteToMaker: `${label} note`,
				auditNote: `${label} audit`,
				technicalFeatures: `${label} features`,
				deflationReason: `${label} reason`,
				collaboratorNotes: { [ship.firstMaker]: `${label} personal` },
				fieldValues: { quality: `${label} field` },
				checklist: [true],
				settlementVersion: 3,
				approvedMinutes: 60,
				approvedSeconds: 3600, // 60 * 60
				adjustmentsSeconds: { devlogs: { [ship.devlogId]: 1111 } }
			}
		});
	}
	return ship;
}

beforeAll(async () => {
	await fixtures.setup({ reviewersCannotReviewOwnProjects: true });
	author = await fixtures.user('Author');
	plain = await fixtures.user('Plain');
	historian = await fixtures.user('Historian', { permissions: ['VIEW_REVIEWED'] });
	softwareOnly = await fixtures.user('Software', {
		permissions: ['VIEW_REVIEWED', 'OVERRIDE_DECISIONS'],
		tracks: ['software']
	});
	secondPasser = await fixtures.user('SecondPasser', { permissions: ['SECOND_PASS'] });
	organizer = await fixtures.user('Organizer', { isPoc: true });
});

afterAll(async () => {
	await fixtures.cleanup();
	consoleLog.mockRestore();
});

describe('the history of a project', () => {
	test('leaves out versions the viewer could not open', async () => {
		await version('Mixed', 1, { status: 'changes', decision: 'changes' });
		await version('Mixed', 2, { status: 'approved', decision: 'approved', track: 'hardware' });
		await version('Mixed', 3, { status: 'secondpass', decision: 'rejected' });
		await version('Mixed', 4, { status: 'fraudreview', decision: 'approved' });
		await version('Mixed', 5, {
			status: 'approved',
			decision: 'approved',
			makerEmail: softwareOnly.email
		});
		const open = await version('Mixed', 6);
		const seen = async (user: App.SessionUser) =>
			(await pageFor(user, open.id)).pastReviews.map((review) => review.version).sort();
		expect(await seen(softwareOnly)).toEqual([1]);
		expect(await seen(historian)).toEqual([1, 2, 5]);
		expect(await seen(secondPasser)).toEqual([1, 2, 3, 5]);
		expect(await seen(organizer)).toEqual([1, 2, 3, 4, 5]);
	});

	test('a held request for changes is neither shown nor asked for', async () => {
		await version('Held', 1, { status: 'secondpass', decision: 'changes' });
		const open = await version('Held', 2);
		const { raw, hash, last4 } = generateMcpToken();
		await db.mcpToken.create({
			data: { tokenHash: hash, userId: plain.id, label: 'token', last4, canReview: true }
		});
		const form = await callTool<{ fixes: unknown[] }>(
			'get_review_form',
			{ id: open.id },
			(await validateMcpToken(raw))!
		);
		expect(form.fixes).toEqual([]);
		for (const user of [plain, secondPasser])
			expect((await pageFor(user, open.id)).fixes).toEqual([]);
		expect((await decideShip('approved', plain, programId, open.id, decisionForm())).ok).toBe(true);
	});

	test('whoever has to confirm a fix is shown it, and nobody else has to', async () => {
		const asked = await version('Moved', 1, {
			status: 'changes',
			decision: 'changes',
			track: 'hardware'
		});
		const open = await version('Moved', 2);
		expect((await pageFor(softwareOnly, open.id)).fixes).toEqual([]);
		const [fix] = (await pageFor(plain, open.id)).fixes;
		// the maker saw the note, never the audit
		expect(fix).toMatchObject({ reviewId: `${asked.id}Review`, note: 'Moved1 note', audit: null });

		expect(await decideShip('approved', plain, programId, open.id, decisionForm())).toMatchObject({
			ok: false,
			failure: { code: 'fixesUnconfirmed' }
		});
		expect(
			(await decideShip('approved', softwareOnly, programId, open.id, decisionForm())).ok
		).toBe(true);
	});
});

describe('a decided ship', () => {
	const details = (label: string) => [
		`${label} note`,
		`${label} audit`,
		`${label} features`,
		`${label} reason`,
		`${label} personal`,
		`${label} field`
	];

	test('tells a plain reviewer the outcome and keeps how it was decided on the server', async () => {
		const ship = await version('Done', 1, { status: 'approved', decision: 'approved' });
		const { recorded } = await pageFor(plain, ship.id);
		expect(recorded).toMatchObject({
			restricted: true,
			decision: 'approved',
			reviewerName: 'Author',
			approvedSeconds: 3600,
			note: '',
			audit: '',
			adjustments: {},
			fieldValues: {},
			checks: []
		});
		const sent = JSON.stringify(recorded);
		for (const detail of details('Done1')) expect(sent).not.toContain(detail);

		for (const user of [historian, organizer, author]) {
			const full = (await pageFor(user, ship.id)).recorded;
			expect(full?.restricted).toBe(false);
			for (const detail of details('Done1')) expect(JSON.stringify(full)).toContain(detail);
		}
		// the second-pass grant is about held ships, not finished ones
		expect((await pageFor(secondPasser, ship.id)).recorded?.restricted).toBe(true);
	});

	test('a held one opens in full to whoever confirms it', async () => {
		const held = await version('Waiting', 1, { status: 'secondpass', decision: 'approved' });
		const { recorded } = await pageFor(secondPasser, held.id);
		expect(recorded?.restricted).toBe(false);
		for (const detail of details('Waiting1')) expect(JSON.stringify(recorded)).toContain(detail);
	});
});

describe('resending a decision', () => {
	const resend = async (user: App.SessionUser, submissionId: string) =>
		(await reviewedActions.resend({
			request: new Request('http://localhost/', {
				method: 'POST',
				body: formOf({ id: submissionId })
			}),
			params: { program: programId },
			locals: { user, sessionId: null }
		} as never)) as { status?: number; resent?: boolean };

	test('stays inside the tracks and projects the sender may open', async () => {
		const hardware = await version('SendHardware', 1, {
			status: 'approved',
			decision: 'approved',
			track: 'hardware'
		});
		const own = await version('SendOwn', 1, {
			status: 'approved',
			decision: 'approved',
			makerEmail: `${prefix}send@example.com`.toLowerCase()
		});
		const software = await version('Send', 1, { status: 'approved', decision: 'approved' });
		const sender = { ...softwareOnly, email: `${prefix}send@example.com`.toLowerCase() };
		for (const ship of [hardware, own]) {
			expect((await resend(sender, ship.id)).status).toBe(404);
			expect(await fixtures.deliveries(ship.id)).toEqual([]);
		}
		expect(await resend(sender, software.id)).toEqual({ resent: true });
		expect(await fixtures.deliveries(software.id)).toHaveLength(1);
		expect(await resend(organizer, hardware.id)).toEqual({ resent: true });
	});
});
