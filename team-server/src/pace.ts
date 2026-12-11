/**
 * How fast Lumi teaches one ticket. This is the lead's dial, not the assistance level:
 * Slow / Steady / Fast never moves a* (Teach stays Teach). It only changes how much
 * of the step Lumi unpacks on the next turn, including mid-task.
 *
 * Thresholds match lumi-ide/.../lumiAdaptivePace.ts.
 */

export type LearningPace = 'slow' | 'steady' | 'fast';

export const PACE_RATE: Readonly<Record<LearningPace, number>> = { slow: 0.4, steady: 1, fast: 1.8 };

export interface IPaceRecord {
	rate: number;
	pace: LearningPace;
	updatedAt: number;
}

export function clampRate(rate: number): number {
	return Math.max(0.25, Math.min(2.5, Math.round(rate * 100) / 100));
}

export function paceOf(rate: number): LearningPace {
	if (rate < 0.7) {
		return 'slow';
	}
	if (rate > 1.3) {
		return 'fast';
	}
	return 'steady';
}

export function paceRecord(input: { rate?: unknown; pace?: unknown }, at: number): IPaceRecord {
	const named = input.pace === 'slow' || input.pace === 'steady' || input.pace === 'fast' ? input.pace : undefined;
	const numeric = typeof input.rate === 'number' && Number.isFinite(input.rate) ? input.rate : undefined;
	const rate = clampRate(numeric ?? (named ? PACE_RATE[named] : 1));
	return { rate, pace: paceOf(rate), updatedAt: at };
}
