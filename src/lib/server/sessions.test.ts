import { expect, test } from 'bun:test';
import { buildSessions, sessionsWithin } from './sessions';

const now = new Date('2026-03-17T12:00:00.000Z').getTime();

test('a session keeps only its visible ships', () => {
	const at = (minutes: number) => new Date(now + minutes * 60000); // ms in a minute: 60 * 1000
	const [session] = buildSessions(
		[
			['shipOne', 0, 5],
			['shipTwo', 5, 15],
			['shipThree', 15, 16]
		].map(([submissionId, opened, closed]) => ({
			submissionId: String(submissionId),
			title: String(submissionId),
			openedAt: at(Number(opened)),
			closedAt: at(Number(closed)),
			closeReason: submissionId === 'shipThree' ? 'decided' : 'left'
		})),
		[{ submissionId: 'shipThree', decision: 'rejected', createdAt: at(16) }],
		null,
		now
	);
	expect(session.reviewCount).toBe(3);
	expect(sessionsWithin([session], new Set(['shipOne', 'shipTwo']))).toEqual([
		{
			startedAt: at(0),
			endedAt: at(15),
			totalMs: 900000, // 15 minutes: 15 * 60 * 1000
			reviewCount: 2,
			reason: 'left',
			live: false,
			reviews: session.reviews.slice(0, 2)
		}
	]);
	expect(sessionsWithin([session], new Set(['shipFour']))).toEqual([]);
});
