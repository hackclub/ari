import type { ActionOutcome } from '$lib/review/actionTypes';
import { decisionFormBody, draftFromUnknown } from '$lib/review/decisionForm';
import type { Decision } from '$lib/review/reviewRules';
import { claimTtlMs } from '$lib/server/claims';
import { claimShip, releaseShip } from '$lib/server/review/claimActions';
import { decideShip } from '$lib/server/review/decide';
import { viewableShip } from './access';
import { requireReview, ToolRefusal, type Tool } from './shared';

const decisions: Decision[] = ['approved', 'changes', 'rejected'];

const idInput = {
	type: 'object',
	properties: { id: { type: 'string', description: 'Submission id.' } },
	required: ['id'],
	additionalProperties: false
};

function settled<Data>(outcome: ActionOutcome<Data>): Data {
	if (outcome.ok) return outcome.data;
	// the step-up is a browser sign-in, which a token cannot do
	if (outcome.failure.code === 'reauthRequired')
		throw new ToolRefusal(
			403,
			'This program asks reviewers to re-verify their identity before reviewing, which a token cannot do. Review this ship in the app.'
		);
	const messages = outcome.failure.problems?.map((problem) => problem.message);
	throw new ToolRefusal(outcome.status, messages?.join(' ') || outcome.failure.error);
}

export const claimSubmissionTool: Tool = {
	spec: {
		name: 'claim_submission',
		description:
			'(review) Claim a pending ship, as opening it on the review screen does, so no other reviewer picks it up while you review it. The claim lasts 30 minutes; claiming the same ship again renews it, and claiming a ship releases any other you hold. Refused when another reviewer holds a live claim, the ship is no longer pending, or it is outside your tracks.',
		inputSchema: idInput
	},
	review: true,
	handler: async (args, context) => {
		requireReview(context);
		const ship = await viewableShip(context, args.id);
		settled(await claimShip(context.user, ship.programId, ship.id, { via: 'mcp' }));
		return {
			claimed: true,
			id: ship.id,
			until: new Date(Date.now() + claimTtlMs()).toISOString()
		};
	}
};

export const releaseSubmission: Tool = {
	spec: {
		name: 'release_submission',
		description:
			'(review) Let go of a ship you claimed without deciding it, so another reviewer can pick it up. Releasing a ship you do not hold changes nothing.',
		inputSchema: idInput
	},
	review: true,
	handler: async (args, context) => {
		requireReview(context);
		const ship = await viewableShip(context, args.id);
		await releaseShip(context.user, ship.id);
		return { released: true, id: ship.id };
	}
};

export const decideSubmission: Tool = {
	spec: {
		name: 'decide_submission',
		description:
			'(review) Record a decision on a pending ship as the token’s owner, through the same checks as the review screen: the note, audit, checklist, field, fix and deflation rules (see get_review_form), your tracks, self-review and claims. A refusal lists everything that is missing and saves nothing. The program is told as it is for a decision made in the app, unless the decision is held for second pass (outcome held) or fraud review (outcome parked). Deciding releases your claim. Hours are settled from the captured evidence minus deflateSeconds; the result reports approvedSeconds.',
		inputSchema: {
			type: 'object',
			properties: {
				id: { type: 'string', description: 'Submission id.' },
				decision: {
					type: 'string',
					enum: decisions,
					description: 'approved, changes (send it back to the maker) or rejected.'
				},
				noteToMaker: {
					type: 'string',
					description: 'The note the maker receives. Required for every decision.'
				},
				auditNote: {
					type: 'string',
					description:
						'The internal audit note. Required for every decision, and an approval needs at least the minimum length get_review_form gives.'
				},
				technicalFeatures: {
					type: 'string',
					description:
						'The technical features that account for the hours. Required for approvals when the program asks for hours justification.'
				},
				deflationReason: {
					type: 'string',
					description:
						'Why the hours were deflated. Required with a deflation when the program asks for hours justification.'
				},
				deflateSeconds: {
					type: 'integer',
					minimum: 0,
					description: 'Seconds to take off the captured time. Leave out for none.'
				},
				checklist: {
					type: 'array',
					items: { type: 'boolean' },
					description:
						'One tick per checklist item, in the order get_review_form lists them. An approval needs every item ticked.'
				},
				fields: {
					type: 'object',
					description:
						'Custom review field values by field key: true/false for checkbox, a number for number, a string for text and select, an array of strings for multiselect.'
				},
				fixChecks: {
					type: 'array',
					items: { type: 'string' },
					description:
						'The reviewId of each earlier change request in get_review_form’s fixes that you checked was addressed. An approval must confirm all of them.'
				},
				collaboratorNotes: {
					type: 'object',
					description: 'Notes for individual collaborators, by collaborator makerId.'
				},
				collaboratorDeflatesSeconds: {
					type: 'object',
					description: 'Seconds to take off individual collaborators, by collaborator makerId.'
				},
				ingestVersion: {
					type: 'integer',
					description:
						'The ingestVersion you reviewed, from get_review_form. When the ship was updated since, the decision is refused instead of applying to data you have not seen. Leave out to use the current one.'
				}
			},
			required: ['id', 'decision'],
			additionalProperties: false
		}
	},
	review: true,
	handler: async (args, context) => {
		requireReview(context);
		const ship = await viewableShip(context, args.id);
		const decision = decisions.find((entry) => entry === args.decision);
		if (!decision) throw new ToolRefusal(400, 'decision must be approved, changes or rejected.');
		const draft = draftFromUnknown({
			note: args.noteToMaker,
			audit: args.auditNote,
			technicalFeatures: args.technicalFeatures,
			deflationReason: args.deflationReason,
			deflateSeconds: args.deflateSeconds,
			checks: args.checklist,
			fieldValues: args.fields,
			fixChecks: args.fixChecks,
			collaboratorNotes: args.collaboratorNotes,
			collaboratorDeflates: args.collaboratorDeflatesSeconds
		});
		// 0 reads as not sent, so the ship's current version is used
		const ingestVersion = Number.isInteger(args.ingestVersion) ? Number(args.ingestVersion) : 0;
		const form = new FormData();
		for (const [key, value] of Object.entries(decisionFormBody(draft, ingestVersion))) {
			form.set(key, value);
		}
		const result = settled(
			await decideShip(decision, context.user, ship.programId, ship.id, form, { via: 'mcp' })
		);
		return {
			id: ship.id,
			decision: result.decision,
			outcome: result.outcome,
			approvedSeconds: result.approvedSeconds
		};
	}
};
