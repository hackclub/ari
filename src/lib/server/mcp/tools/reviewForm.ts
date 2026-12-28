import type { RuleFieldType } from '$lib/review/reviewRules';
import { auditMinimumLength } from '$lib/review/reviewRules';
import { hasPermission } from '$lib/server/authz';
import { claimTtlMs, isClaimStale } from '$lib/server/claims';
import { db } from '$lib/server/db';
import { programReauthConfig } from '$lib/server/reauth';
import { fixTargets, openFixRequest } from '$lib/server/review/loadHistory';
import { viewableShip } from './access';
import type { Tool } from './shared';

export const getReviewForm: Tool = {
	spec: {
		name: 'get_review_form',
		description:
			'What a decision on one ship needs, as the review screen shows it: the checklist in the order decide_submission takes it, the custom review fields for the ship’s track, the earlier change request whose fixes an approval must confirm, the note rules (every decision needs noteToMaker and auditNote; an approval’s audit needs auditMinimumCharacters; with hoursJustification on, an approval needs technicalFeatures and any deflation a deflationReason), the ship’s ingestVersion, who holds the claim, and whether the program asks reviewers to re-verify their identity (a token cannot, so those ships are reviewed in the app).',
		inputSchema: {
			type: 'object',
			properties: { id: { type: 'string', description: 'Submission id.' } },
			required: ['id'],
			additionalProperties: false
		}
	},
	handler: async (args, context) => {
		const { id, programId } = await viewableShip(context, args.id);
		const ship = await db.submission.findUniqueOrThrow({
			where: { id },
			select: {
				id: true,
				title: true,
				status: true,
				track: true,
				version: true,
				externalId: true,
				ingestVersion: true,
				claimedById: true,
				claimedAt: true,
				claimedBy: { select: { name: true } },
				program: {
					select: {
						hoursJustification: true,
						allowDeflation: true,
						reviewersCannotReviewOwnProjects: true
					}
				}
			}
		});
		const [checklist, fields, fixRequest, reauth] = await Promise.all([
			db.checklistItem.findMany({
				where: { programId, tracks: { has: ship.track } },
				orderBy: { order: 'asc' },
				select: { label: true }
			}),
			db.reviewField.findMany({
				where: { programId, tracks: { has: ship.track } },
				orderBy: { order: 'asc' },
				select: {
					key: true,
					label: true,
					type: true,
					description: true,
					options: true,
					required: true
				}
			}),
			openFixRequest(
				context.user,
				{ programId, externalId: ship.externalId, version: ship.version },
				ship.program.reviewersCannotReviewOwnProjects
			),
			programReauthConfig(programId)
		]);
		const liveClaim = ship.claimedById && !isClaimStale(ship.claimedAt) ? ship.claimedAt : null;
		return {
			id: ship.id,
			title: ship.title,
			status: ship.status,
			track: ship.track,
			version: ship.version,
			ingestVersion: ship.ingestVersion,
			reauthRequired: reauth.required,
			claim: {
				mine: Boolean(liveClaim) && ship.claimedById === context.user.id,
				heldBy: liveClaim ? (ship.claimedBy?.name ?? null) : null,
				until: liveClaim ? new Date(liveClaim.getTime() + claimTtlMs()).toISOString() : null
			},
			rules: {
				auditMinimumCharacters: auditMinimumLength(),
				hoursJustification: ship.program.hoursJustification,
				allowDeflation: ship.program.allowDeflation
			},
			checklist: checklist.map((item) => item.label),
			fields: fields.map((field) => ({ ...field, type: field.type as RuleFieldType })),
			fixes: fixTargets(fixRequest, hasPermission(context.user, programId, 'VIEW_REVIEWED')).map(
				(fix) => ({
					reviewId: fix.reviewId,
					version: fix.version,
					reviewer: fix.reviewerName,
					note: fix.note,
					audit: fix.audit
				})
			)
		};
	}
};
