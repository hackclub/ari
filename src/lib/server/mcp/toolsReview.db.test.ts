import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { db } from '$lib/server/db';
import { longAudit, reviewFixtures } from '$lib/server/review/reviewTestFixtures';
import { generateMcpToken, validateMcpToken, type McpContext } from './auth';
import { callTool } from './toolsTestFixture';

const fixtures = reviewFixtures('mcpReviewTest');
const { prefix, programId } = fixtures;

let reviewer: McpContext;
let otherReviewer: McpContext;
let readOnly: McpContext;
let elsewhere: McpContext;

const consoleLog = spyOn(console, 'log').mockImplementation(() => {});
const consoleError = spyOn(console, 'error').mockImplementation(() => {});

async function tokenFor(
	user: App.SessionUser,
	scope: { canReview?: boolean; programIds?: string[] } = {}
): Promise<McpContext> {
	const { raw, hash, last4 } = generateMcpToken();
	await db.mcpToken.create({
		data: { tokenHash: hash, userId: user.id, label: `${user.name} token`, last4, ...scope }
	});
	return (await validateMcpToken(raw))!;
}

const shipRow = (id: string) => db.submission.findUniqueOrThrow({ where: { id } });

const approval = {
	decision: 'approved',
	noteToMaker: 'Nice work, approved.',
	auditNote: longAudit,
	technicalFeatures: 'A parser and a renderer built from scratch.',
	deflateSeconds: 1800,
	deflationReason: 'Time logged while writing the readme.',
	checklist: [true, true],
	fields: { quality: 'Great' }
};

beforeAll(async () => {
	await fixtures.setup({ hoursJustification: true });
	reviewer = await tokenFor(await fixtures.user('Reviewer'), { canReview: true });
	otherReviewer = await tokenFor(await fixtures.user('Other'), { canReview: true });
	readOnly = await tokenFor(await fixtures.user('Reader'));
	elsewhere = await tokenFor(await fixtures.user('Elsewhere'), {
		canReview: true,
		programIds: [`${prefix}Elsewhere`]
	});
	await db.checklistItem.createMany({
		data: [
			{ programId, order: 1, label: 'Demo works', tracks: ['software'] },
			{ programId, order: 0, label: 'Repository is public', tracks: ['software'] },
			{ programId, order: 0, label: 'Photos included', tracks: ['hardware'] }
		]
	});
	await db.reviewField.createMany({
		data: [
			{
				programId,
				order: 0,
				type: 'select',
				label: 'Project quality',
				key: 'quality',
				options: ['Okay', 'Great'],
				required: true,
				tracks: ['software']
			},
			{
				programId,
				order: 1,
				type: 'text',
				label: 'Wiring',
				key: 'wiring',
				required: false,
				tracks: ['hardware']
			}
		]
	});
});

afterAll(async () => {
	await fixtures.cleanup();
	consoleLog.mockRestore();
	consoleError.mockRestore();
});

describe('get_review_form', () => {
	test('lists what a decision needs for the ship’s track, in order, with any token', async () => {
		const ship = await fixtures.ship('Form');
		expect(await callTool('get_review_form', { id: ship.id }, readOnly)).toEqual({
			id: ship.id,
			title: 'Form ship',
			status: 'pending',
			track: 'software',
			version: 1,
			ingestVersion: 1,
			reauthRequired: false,
			claim: { mine: false, heldBy: null, until: null },
			rules: { auditMinimumCharacters: 100, hoursJustification: true, allowDeflation: true },
			checklist: ['Repository is public', 'Demo works'],
			fields: [
				{
					key: 'quality',
					label: 'Project quality',
					type: 'select',
					description: null,
					options: ['Okay', 'Great'],
					required: true
				}
			],
			fixes: []
		});
	});

	test('names the change request a reship has to confirm', async () => {
		const first = await fixtures.ship('ReshipOne', {
			externalId: `${prefix}Reship`,
			status: 'changes'
		});
		const second = await fixtures.ship('ReshipTwo', { externalId: `${prefix}Reship`, version: 2 });
		const request = await db.review.create({
			data: {
				submissionId: first.id,
				reviewerId: otherReviewer.user.id,
				decision: 'changes',
				noteToMaker: 'Add a demo link.',
				auditNote: 'No demo on the first ship.',
				fieldValues: {},
				checklist: []
			}
		});
		const form = await callTool<{ fixes: unknown[] }>(
			'get_review_form',
			{ id: second.id },
			reviewer
		);
		// the audit stays hidden without VIEW_REVIEWED, as on the review screen
		expect(form.fixes).toEqual([
			{ reviewId: request.id, version: 1, reviewer: 'Other', note: 'Add a demo link.', audit: null }
		]);
	});
});

describe('claims', () => {
	test('a claim holds the ship against other reviewers until it is released', async () => {
		const ship = await fixtures.ship('Claimed');
		const claimed = await callTool<{ claimed: boolean; until: string }>(
			'claim_submission',
			{ id: ship.id },
			reviewer
		);
		expect(claimed.claimed).toBe(true);
		expect(new Date(claimed.until).getTime()).toBeGreaterThan(Date.now());
		expect((await shipRow(ship.id)).claimedById).toBe(reviewer.user.id);

		await expect(callTool('claim_submission', { id: ship.id }, otherReviewer)).rejects.toThrow(
			'Reviewer is reviewing this.'
		);
		await expect(
			callTool('decide_submission', { id: ship.id, ...approval }, otherReviewer)
		).rejects.toThrow('Another reviewer is reviewing this ship.');
		expect(
			await callTool<{ claim: unknown }>('get_review_form', { id: ship.id }, otherReviewer)
		).toMatchObject({ claim: { mine: false, heldBy: 'Reviewer' } });

		await callTool('release_submission', { id: ship.id }, reviewer);
		expect((await shipRow(ship.id)).claimedById).toBeNull();
		await callTool('claim_submission', { id: ship.id }, otherReviewer);
		expect((await shipRow(ship.id)).claimedById).toBe(otherReviewer.user.id);
	});
});

describe('decide_submission', () => {
	test('an approval lands like one made on the review screen', async () => {
		const ship = await fixtures.ship('Approved');
		await callTool('claim_submission', { id: ship.id }, reviewer);
		expect(
			await callTool('decide_submission', { id: ship.id, ...approval, ingestVersion: 1 }, reviewer)
		).toEqual({
			id: ship.id,
			decision: 'approved',
			outcome: 'final',
			approvedSeconds: 5488 // 7288 captured - 1800 deflated
		});

		const decided = await shipRow(ship.id);
		expect(decided.status).toBe('approved');
		expect(decided.claimedById).toBeNull();
		const [review] = await db.review.findMany({ where: { submissionId: ship.id } });
		expect(review).toMatchObject({
			reviewerId: reviewer.user.id,
			decision: 'approved',
			noteToMaker: approval.noteToMaker,
			auditNote: longAudit,
			technicalFeatures: approval.technicalFeatures,
			deflationReason: approval.deflationReason,
			deflateSeconds: 1800,
			// stored undeflated, with the cut beside it
			approvedSeconds: 7288,
			fieldValues: { quality: 'Great' },
			checklist: [true, true]
		});
		const events = await fixtures.events(ship.id);
		expect(events.at(-1)).toMatchObject({
			kind: 'APPROVED',
			actorId: reviewer.user.id,
			meta: { decision: 'approved', via: 'mcp' }
		});
		expect((await fixtures.deliveries(ship.id)).map((delivery) => delivery.event)).toEqual([
			'review.approved'
		]);
	});

	test('a refused decision lists everything missing and saves nothing', async () => {
		const ship = await fixtures.ship('Refused');
		const refusal = await callTool(
			'decide_submission',
			{ id: ship.id, decision: 'approved' },
			reviewer
		)
			.then(() => '')
			.catch((caught: Error) => caught.message);
		for (const missing of [
			'A note to the maker is required.',
			'An internal audit note is required.',
			'Describe the specific technical features that account for these hours.',
			'"Project quality" is required before approving.',
			'Complete the approval checklist before approving.'
		]) {
			expect(refusal).toContain(missing);
		}
		expect((await shipRow(ship.id)).status).toBe('pending');
		expect(await db.review.count({ where: { submissionId: ship.id } })).toBe(0);
	});

	test('changes need only the notes, and an unknown decision is refused', async () => {
		const ship = await fixtures.ship('Changes');
		await expect(
			callTool('decide_submission', { id: ship.id, decision: 'maybe' }, reviewer)
		).rejects.toThrow('decision must be approved, changes or rejected.');
		const result = await callTool<{ decision: string; outcome: string }>(
			'decide_submission',
			{
				id: ship.id,
				decision: 'changes',
				noteToMaker: 'Add a demo link.',
				auditNote: 'No demo yet.'
			},
			reviewer
		);
		expect(result).toMatchObject({ decision: 'changes', outcome: 'final' });
		expect((await shipRow(ship.id)).status).toBe('changes');
	});

	test('a decision on data that changed since it was read loses', async () => {
		const ship = await fixtures.ship('Stale');
		await db.submission.update({ where: { id: ship.id }, data: { ingestVersion: 2 } });
		await expect(
			callTool('decide_submission', { id: ship.id, ...approval, ingestVersion: 1 }, reviewer)
		).rejects.toThrow('This ship was updated while you were reviewing it.');
		expect((await shipRow(ship.id)).status).toBe('pending');
	});
});

describe('scope and reach', () => {
	test('a token without the review scope sees the form but cannot claim or decide', async () => {
		const ship = await fixtures.ship('ReadOnly');
		const refusal =
			'This token cannot review. Mint a token with Review switched on to claim or decide ships.';
		await expect(callTool('claim_submission', { id: ship.id }, readOnly)).rejects.toThrow(refusal);
		await expect(callTool('release_submission', { id: ship.id }, readOnly)).rejects.toThrow(
			refusal
		);
		await expect(
			callTool('decide_submission', { id: ship.id, ...approval }, readOnly)
		).rejects.toThrow(refusal);
		expect(await db.review.count({ where: { submissionId: ship.id } })).toBe(0);
	});

	test('a token limited to other programs cannot reach the ship', async () => {
		const ship = await fixtures.ship('OutOfReach');
		await expect(callTool('claim_submission', { id: ship.id }, elsewhere)).rejects.toThrow(
			`No submission with id "${ship.id}".`
		);
		await expect(
			callTool('decide_submission', { id: ship.id, ...approval }, elsewhere)
		).rejects.toThrow(`No submission with id "${ship.id}".`);
		expect((await shipRow(ship.id)).status).toBe('pending');
	});

	test('a program that asks reviewers to re-verify is reviewed in the app', async () => {
		const ship = await fixtures.ship('Reauth');
		await db.program.update({ where: { id: programId }, data: { reviewerReauth: true } });
		try {
			expect(
				await callTool<{ reauthRequired: boolean }>('get_review_form', { id: ship.id }, reviewer)
			).toMatchObject({ reauthRequired: true });
			for (const [name, args] of [
				['claim_submission', { id: ship.id }],
				['decide_submission', { id: ship.id, ...approval }]
			] as const) {
				await expect(callTool(name, args, reviewer)).rejects.toThrow(
					'This program asks reviewers to re-verify their identity before reviewing'
				);
			}
			expect((await shipRow(ship.id)).status).toBe('pending');
		} finally {
			await db.program.update({ where: { id: programId }, data: { reviewerReauth: false } });
		}
	});
});
