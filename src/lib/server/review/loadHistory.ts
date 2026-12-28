import type { Prisma } from '$db';
import type { Adjustments } from '$lib/review/settlement';
import type {
	EarlierInputs,
	FieldValue,
	FixTarget,
	PastReview,
	RecordedDecision
} from '$lib/review/reviewTypes';
import { emptyDraft } from '$lib/review/state/draftSeed';
import { visibleShipWhere } from '$lib/server/authz';
import { db } from '$lib/server/db';
import { whenLabel } from '$lib/server/serialize';
import {
	storedApprovedSeconds,
	storedDeductedSeconds,
	type SettlementRows
} from '$lib/server/settlementStore';
import { isSecondsReview, reportedSeconds, storedTimeRequest } from '$lib/server/review/heldReview';
import { closedStatuses, decidedStatuses, heldStatuses } from '$lib/server/review/guards';

const historyInclude = {
	reviewer: true,
	submission: { select: { id: true, version: true } }
} satisfies Prisma.ReviewInclude;

export type HistoryReview = Prisma.ReviewGetPayload<{ include: typeof historyInclude }>;

// a project's versions differ in track, status and people, so each one is shown by its own rules
export const projectReviews = (
	user: App.SessionUser,
	programId: string,
	externalId: string,
	excludeOwnProjects: boolean
): Promise<HistoryReview[]> =>
	db.review.findMany({
		where: { submission: { externalId, ...visibleShipWhere(user, programId, excludeOwnProjects) } },
		include: historyInclude,
		orderBy: { createdAt: 'desc' }
	});

type ShipKey = { id: string; status: string; version: number };

// the page and the approval share this, so nobody has to confirm a fix they cannot see
export async function openFixRequest(
	user: App.SessionUser,
	ship: { programId: string; externalId: string; version: number },
	excludeOwnProjects: boolean
): Promise<HistoryReview | null> {
	const latestPrior = await db.review.findFirst({
		where: {
			submission: {
				programId: ship.programId,
				externalId: ship.externalId,
				version: { lt: ship.version },
				status: { notIn: ['secondpass', 'fraudreview'] } // never sent to the maker
			}
		},
		include: historyInclude,
		orderBy: { createdAt: 'desc' }
	});
	if (latestPrior?.decision !== 'changes') return null;
	const visible = await db.submission.count({
		where: {
			id: latestPrior.submissionId,
			...visibleShipWhere(user, ship.programId, excludeOwnProjects)
		}
	});
	return visible ? latestPrior : null;
}

export function fixTargets(
	latestPrior: HistoryReview | null,
	canViewReviewed: boolean
): FixTarget[] {
	if (!latestPrior) return [];
	return [
		{
			reviewId: latestPrior.id,
			shipId: latestPrior.submission.id,
			version: latestPrior.submission.version,
			reviewerName: latestPrior.reviewer.name,
			when: whenLabel(latestPrior.createdAt),
			// the maker-visible note is shown to everyone: the fix cannot be verified without it
			note: latestPrior.noteToMaker,
			audit: canViewReviewed ? latestPrior.auditNote : null
		}
	];
}

export function pastReviewRows(
	reviews: HistoryReview[],
	ship: ShipKey,
	canViewReviewed: boolean,
	nameByMakerId: Map<string, string>
): PastReview[] {
	// the latest own review of a decided, held or parked ship is the recorded decision itself
	const hidesLatestOwn = [...decidedStatuses, 'secondpass', 'fraudreview'].includes(ship.status);
	const latestOwnId = reviews.find((review) => review.submissionId === ship.id)?.id;
	return reviews
		.filter(
			(review) => review.submissionId !== ship.id || !hidesLatestOwn || review.id !== latestOwnId
		)
		.map((review) => ({
			reviewId: review.id,
			shipId: review.submission.id,
			version: review.submission.version,
			decision: review.decision,
			reviewerName: review.reviewer.name,
			reviewerColor: review.reviewer.avatarColor,
			reviewerSlackId: review.reviewer.slackId,
			createdAt: review.createdAt.toISOString(),
			when: whenLabel(review.createdAt),
			// without VIEW_REVIEWED the row keeps who, when and what, and loses the substance
			approvedSeconds: canViewReviewed ? storedApprovedSeconds(review) : null,
			note: canViewReviewed ? review.noteToMaker : null,
			audit: canViewReviewed ? review.auditNote : null,
			collaboratorNotes: canViewReviewed
				? Object.entries((review.collaboratorNotes ?? {}) as Record<string, string>).map(
						([makerId, note]) => ({ name: nameByMakerId.get(makerId) ?? 'Collaborator', note })
					)
				: []
		}));
}

function earlierInputs(review: EarlierInputs): EarlierInputs | null {
	const inputs = {
		timeEvidence: review.timeEvidence,
		supportingEvidence: review.supportingEvidence,
		hoursReasoning: review.hoursReasoning,
		additionalJustification: review.additionalJustification
	};
	return Object.values(inputs).some((text) => text.trim()) ? inputs : null;
}

type ReplayRows = Parameters<typeof reportedSeconds>[1] & SettlementRows;

// the draft is gone once a ship is decided: the rail shows what was recorded instead
export function recordedDecision(
	reviews: HistoryReview[],
	ship: ShipKey,
	rows: ReplayRows,
	viewer: { id: string; canViewReviewed: boolean },
	liveDeductions?: Record<string, number>
): RecordedDecision | null {
	if (!closedStatuses.includes(ship.status)) return null;
	const stored = reviews.find((review) => review.submissionId === ship.id);
	if (!stored) return null;
	// a held decision is confirmed with the fixed cuts as they are now, so it shows them
	const own = heldStatuses.includes(ship.status)
		? { ...stored, deductionsSeconds: liveDeductions ?? null }
		: stored;
	const madeByViewer = own.reviewerId === viewer.id;
	// a held ship only opens to a second passer, who confirms the decision from these
	const restricted = !viewer.canViewReviewed && !madeByViewer && ship.status !== 'secondpass';
	const outcome = {
		reviewId: own.id,
		decision: own.decision,
		settlementVersion: own.settlementVersion,
		timeModel: isSecondsReview(own) ? ('seconds' as const) : ('legacyMinutes' as const),
		madeByViewer,
		restricted,
		reviewerName: own.reviewer.name,
		decidedAt: own.createdAt.toISOString(),
		when: whenLabel(own.createdAt),
		approvedSeconds: storedApprovedSeconds(own),
		reported: reportedSeconds(own, rows),
		deductedSeconds: isSecondsReview(own) ? storedDeductedSeconds(own, rows) : 0
	};
	// the time credited is on the reviewed list for everyone. how it was decided is not
	if (restricted) return { ...emptyDraft(), ...outcome, earlierInputs: null };
	const time = storedTimeRequest(own);
	return {
		...outcome,
		note: own.noteToMaker,
		audit: own.auditNote,
		technicalFeatures: own.technicalFeatures,
		deflationReason: own.deflationReason,
		earlierInputs: earlierInputs(own),
		adjustments: time.adjustments as Adjustments,
		deflateSeconds: time.deflateSeconds,
		collaboratorDeflates: time.collaboratorDeflates,
		collaboratorNotes: (own.collaboratorNotes ?? {}) as Record<string, string>,
		fieldValues: (own.fieldValues ?? {}) as Record<string, FieldValue>,
		checks: Array.isArray(own.checklist) ? own.checklist.map((tick) => tick === true) : [],
		fixChecks: Array.isArray(own.fixChecks)
			? own.fixChecks.filter((id): id is string => typeof id === 'string')
			: []
	};
}
