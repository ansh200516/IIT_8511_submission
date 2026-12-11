/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { IManagerMetrics } from './lumiAdaptiveManager.js';
import { LearningPace } from './lumiAdaptivePace.js';
import { ADAPTIVE_BAND_EDGES } from './lumiAdaptiveParams.js';
import { AdaptiveBandAnswer } from './lumiAdaptiveTools.js';
import {
	ADAPTIVE_BAND_STATE_NAMES,
	ADAPTIVE_BANDS,
	AdaptiveBand,
	AdaptiveEventKind,
	AdaptiveVerificationGate,
	IAdaptiveBudget,
	IAdaptiveCost,
	IAdaptiveCurvePoint,
	IAdaptiveReceipt,
	IAdaptiveSession,
	IAdaptiveTicket,
	ICapabilityPolicy,
} from './lumiAdaptiveTypes.js';
import { ILumiBoardBeat, ILumiBoardCodeAnchor, ILumiBoardHeader, ILumiBoardPiece } from './lumiBoardScript.js';

/**
 * Lumi Coach on the whiteboard. Lumi has no chat panel: everything the companion has to say is
 * told the way Lumi explains anything else, a beat at a time, drawn while it is spoken, with the
 * cursor underlining the code each beat is about. These builders turn the Coach's state into such
 * boards; they are deterministic, so nothing here waits on a model.
 */

export interface ILumiBoardScript {
	readonly header: ILumiBoardHeader;
	readonly beats: readonly ILumiBoardBeat[];
}

/** A piece of code a beat is about, for the cursor to underline while it is spoken. */
export interface ICoachCodeSpan extends ILumiBoardCodeAnchor {
	readonly path: string;
	readonly name: string;
}

/** What the level costs and what the engineer still owes, told next to the level. */
export interface ICoachContext {
	readonly cost: IAdaptiveCost;
	readonly budget: IAdaptiveBudget;
	/** Concepts the AI wrote for the engineer, by the ticket where it happened. */
	readonly owed: Readonly<Record<string, string>>;
}

const f2 = (value: number) => value.toFixed(2);
const f1 = (value: number) => value.toFixed(1);
const pct = (value: number) => `${Math.round(value * 100)}%`;
const hours = (value: number) => `${Math.round(value)} h`;
const fileName = (path: string) => path.split('/').pop() ?? path;
const listOf = (items: readonly string[]) => items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;

const BAND_RANGES: Readonly<Record<AdaptiveBand, string>> = {
	TEACH: 'questions + hints',
	PARTIAL_CONTRACT_TESTS: 'tests + interfaces',
	PARTIAL_FADED_SCAFFOLD: 'plumbing, core is yours',
	PARTIAL_DRAFT_BLANKS: 'draft, edges are yours',
	DO: 'full patch',
};

/** What Lumi takes on in each band, in one spoken sentence. */
export const COACH_BAND_PROMISES: Readonly<Record<AdaptiveBand, string>> = {
	TEACH: 'I coach with questions and pointers; you write the code.',
	PARTIAL_CONTRACT_TESTS: 'I write the tests and the interfaces; the function bodies are yours.',
	PARTIAL_FADED_SCAFFOLD: 'I scaffold the plumbing; the core logic is yours.',
	PARTIAL_DRAFT_BLANKS: 'I draft it and leave the edge cases to you.',
	DO: 'I write the fix and a regression test.',
};

/** Where a* sits on a ladder of five equal-width bands (the real bands are not equally wide). */
export function ladderPosition(aStar: number): number {
	const edges = [0, ...ADAPTIVE_BAND_EDGES, 1];
	const a = Math.min(1, Math.max(0, aStar));
	let index = 0;
	while (index < 4 && a >= edges[index + 1]) {
		index++;
	}
	return (index + (a - edges[index]) / (edges[index + 1] - edges[index])) / 5;
}

/** The assistance ladder with a* marked on it. */
export function ladderPiece(aStar: number, gated: boolean): ILumiBoardPiece {
	return {
		kind: 'scale',
		from: 'you write it',
		to: 'the AI writes it',
		bands: ADAPTIVE_BANDS.map(band => ({ t: ADAPTIVE_BAND_STATE_NAMES[band], d: BAND_RANGES[band] })),
		marker: ladderPosition(aStar),
		markerLabel: `a* = ${f2(aStar)}${gated ? ' + gate' : ''}`,
	};
}

/** J(a), with the curve before the last event dashed. The steep end is left off so the peak reads. */
export function objectivePiece(curve: readonly IAdaptiveCurvePoint[], aStar: number, zpdTarget: number, previous?: readonly IAdaptiveCurvePoint[]): ILumiBoardPiece {
	const totals = [...curve, ...(previous ?? [])].map(p => p.total);
	const top = Math.max(...totals);
	const inner = curve.filter(p => p.a >= 0.1 && p.a <= 0.95).map(p => p.total);
	const bottom = Math.max(Math.min(...inner) - 0.05, top - 1.5);
	const points = (series: readonly IAdaptiveCurvePoint[]) => series
		.filter((p, i) => i % 4 === 0 || i === series.length - 1)
		.filter(p => p.total >= bottom)
		.map(p => [p.a, Number(p.total.toFixed(4))] as const);
	const at = (a: number) => curve.reduce((best, p) => Math.abs(p.a - a) < Math.abs(best.a - a) ? p : best, curve[0]).total;
	return {
		kind: 'graph',
		xLabel: 'a: how much the AI does',
		yLabel: 'J(a)',
		xRange: [0, 1],
		yRange: [Number(bottom.toFixed(3)), Number((top + 0.05).toFixed(3))],
		series: [
			...(previous ? [{ label: 'before', points: points(previous), dashed: true, tone: 'grey' }] : []),
			{ label: 'J(a) now', points: points(curve), tone: 'blue' },
		],
		markers: [
			{ x: aStar, y: Number(at(aStar).toFixed(4)), label: `a* ${f2(aStar)}`, tone: 'orange' },
			...(Math.abs(zpdTarget - aStar) > 0.06 && at(zpdTarget) >= bottom ? [{ x: zpdTarget, y: Number(at(zpdTarget).toFixed(4)), label: 'ZPD', tone: 'leaf' }] : []),
		],
	};
}

function inputsPiece(ticket: IAdaptiveTicket, session: IAdaptiveSession, familiaritySource: string): ILumiBoardPiece {
	const s = session.state;
	return {
		kind: 'table',
		head: ['input', 'value', 'from'],
		rows: [
			['deadline slack', `${f2(s.tDead)} d`, s.urgency === 'p0' ? 'ticket (P0)' : 'ticket'],
			['risk R', f2(s.risk), 'blast · irreversibility · security'],
			['familiarity f', f2(s.familiarity), familiaritySource],
			['skill s', f2(s.skill), ticket.conceptTags.join(', ') || 'concepts'],
			['thrash ψ', f2(s.thrash), 'failed runs and hints'],
			['learning budget', pct(s.budgetRemaining), 'sprint'],
		],
	};
}

/** A sentence that starts with a concept tag still starts with a capital. */
function capitalised(text: string): string {
	return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * The cost of the choice, in the units each side budgets in: days for the delivery, learning hours
 * for the team lead's budget, and practice still owed for the engineer.
 */
function costBeat(ticket: IAdaptiveTicket, session: IAdaptiveSession, policy: ICapabilityPolicy, context: ICoachContext, deferred: boolean): ILumiBoardBeat {
	const { cost, budget, owed } = context;
	const tags = ticket.conceptTags;
	const left = `${hours(budget.leftHours)} of ${hours(budget.totalHours)} left`;
	if (session.decision.band === 'DO') {
		const saved = Math.max(0, cost.aloneDays - cost.aiDays);
		const then = deferred
			? ` ${capitalised(listOf(tags))} ${tags.length === 1 ? 'goes' : 'go'} on your owed list, and nobody is told that you deferred.`
			: policy.verification_gate === 'diff_audit'
				? ' The risk is high, so you explain the fix before it merges.'
				: policy.verification_gate === 'explain_back'
					? ` ${capitalised(listOf(tags))} ${tags.length === 1 ? 'is' : 'are'} new to you, so I walk you through the patch, ask you one question at merge, and put it on your owed list.`
					: '';
		return {
			label: 'What it costs',
			say: `Me writing it saves about ${f1(saved)} days against doing it alone, and spends no learning hours.${then}`,
			pieces: [{
				kind: 'cards', cols: 3, cards: [
					{ t: `${f1(cost.aiDays)} d`, d: 'if Lumi writes it', tone: 'mint' },
					{ t: `${f1(cost.aloneDays)} d`, d: 'if you write it alone', tone: 'sky' },
					{ t: '0 h', d: `learning time · ${left}`, tone: 'butter' },
				],
			}],
		};
	}
	const owedHere = tags.filter(tag => owed[tag] && owed[tag] !== ticket.id);
	const repay = owedHere.length ? ` You owe ${listOf(owedHere)} from ${owed[owedHere[0]]}, where I wrote it, so this is where you practise it.` : '';
	return {
		label: 'What it costs',
		say: `This way takes about ${f1(Math.max(0, cost.chosenDays - cost.aiDays))} days longer than me writing it, and you have ${f1(session.state.tDead)} days of slack. That is ${Math.round(cost.learningHours)} of the team's ${Math.round(budget.leftHours)} learning hours.${repay} To skip the teaching on this ticket, say defer.`,
		pieces: [{
			kind: 'cards', cols: 3, cards: [
				{ t: `${f1(cost.chosenDays)} d`, d: 'this way', tone: 'sky' },
				{ t: `${f1(cost.aiDays)} d`, d: 'if Lumi wrote it', tone: 'mint' },
				{ t: hours(cost.learningHours), d: `learning time · ${left}`, tone: 'butter' },
			],
		}],
	};
}

/** "Why this level": the ladder, the curve, the inputs and what the choice costs. */
export function levelBoard(ticket: IAdaptiveTicket, session: IAdaptiveSession, policy: ICapabilityPolicy, familiaritySource: string, context?: ICoachContext): ILumiBoardScript {
	const d = session.decision;
	const gated = policy.verification_gate === 'diff_audit';
	const name = ADAPTIVE_BAND_STATE_NAMES[d.band];
	return {
		header: { title: `Why ${name}${gated ? ' + Gate' : ''}`, subtitle: `${ticket.id} · ${ticket.title}` },
		beats: [
			{ label: 'The level', say: `${ticket.id} is at ${name}, a star ${f2(d.aStar)}. ${COACH_BAND_PROMISES[d.band]}`, pieces: [ladderPiece(d.aStar, gated)] },
			{ label: 'The trade-off', say: `${d.rationale.split('. ')[0]}. The curve weighs learning against the deadline, risk, the learning budget and thrash, and it peaks at a star.`, pieces: [objectivePiece(d.curve, d.aStar, d.zpdTarget, session.previousCurve)] },
			{ label: 'What it is based on', say: `These are the inputs: ${f2(session.state.tDead)} days of slack, risk ${f2(session.state.risk)}, familiarity ${f2(session.state.familiarity)} and skill ${f2(session.state.skill)}.`, pieces: [inputsPiece(ticket, session, familiaritySource)] },
			...(context ? [costBeat(ticket, session, policy, context, Boolean(session.override))] : []),
		],
	};
}

const CHANGE_LEADS: Partial<Record<AdaptiveEventKind, string>> = {
	fail: 'That failed run moved us to',
	hint: 'You asked for help, so we move to',
	time: 'Time is running out, so we move to',
	pass: 'Tests pass, so we step back to',
	override: 'Teaching deferred. Moving to',
};

/**
 * A change of band, said and shown as the marker moving and the curve shifting. A new ticket, a
 * deferral and conditions changed by hand also say what the choice costs.
 */
export function bandChangeBoard(ticket: IAdaptiveTicket, session: IAdaptiveSession, policy: ICapabilityPolicy, event: AdaptiveEventKind, from?: AdaptiveBand, context?: ICoachContext, changed?: string): ILumiBoardScript {
	const d = session.decision;
	const gated = policy.verification_gate === 'diff_audit';
	const name = ADAPTIVE_BAND_STATE_NAMES[d.band];
	const moved = Boolean(from) && from !== d.band;
	const lead = changed
		? `${changed}, ${ticket.id} ${moved && from ? `moves from ${ADAPTIVE_BAND_STATE_NAMES[from]} to` : 'stays at'} ${name}, a star ${f2(d.aStar)}.`
		: event === 'start' || !from
			? `${ticket.id} starts in ${name}, a star ${f2(d.aStar)}.`
			: `${CHANGE_LEADS[event] ?? 'Moving to'} ${name}, a star ${f2(d.aStar)}.`;
	const withCost = context && (Boolean(changed) || event === 'start' || event === 'override' || !from);
	return {
		header: { title: moved && from ? `${ADAPTIVE_BAND_STATE_NAMES[from]} → ${name}` : `${ticket.id} · ${name}`, subtitle: ticket.title },
		beats: [
			{ label: name, say: `${lead} ${COACH_BAND_PROMISES[d.band]}`, pieces: [ladderPiece(d.aStar, gated)] },
			// Conditions changed by hand are told in two beats: the new level and what it costs
			...(changed ? [] : [{ label: 'Why', say: d.rationale.split('. ')[0] + '.', pieces: [objectivePiece(d.curve, d.aStar, d.zpdTarget, session.previousCurve)] }]),
			...(withCost && context ? [costBeat(ticket, session, policy, context, event === 'override')] : []),
		],
	};
}

/** The lead moved the learning-rate dial. The level in the subtitle is the one the rules already chose. */
export function paceBoard(ticket: IAdaptiveTicket, pace: LearningPace, bandLabel: string): ILumiBoardScript {
	const say = pace === 'fast'
		? `Your lead turned the learning rate up to fast. I'll cover the whole step in one pass. The level stays ${bandLabel}, and the code stays yours.`
		: pace === 'slow'
			? `Your lead turned the learning rate down to slow. One idea at a time from here. The level stays ${bandLabel}, and the code stays yours.`
			: `Your lead set the learning rate back to steady. I'll keep the usual steps. The level stays ${bandLabel}.`;
	return {
		header: { title: `Learning rate · ${pace}`, subtitle: `${ticket.id} · ${bandLabel}` },
		beats: [{
			label: pace === 'fast' ? 'Faster' : pace === 'slow' ? 'Slower' : 'Steady',
			say,
			pieces: [{
				kind: 'scale',
				from: 'one idea',
				to: 'the whole step',
				bands: [{ t: 'Slow', d: 'one idea' }, { t: 'Steady', d: 'usual steps' }, { t: 'Fast', d: 'whole step' }],
				marker: pace === 'slow' ? 0.12 : pace === 'fast' ? 0.88 : 0.5,
				markerLabel: pace,
			}],
		}],
	};
}

/** The Teach answer: the question, where to look, the first hint and at most a three-line sketch. */
export function teachBoard(ticket: IAdaptiveTicket, answer: Extract<AdaptiveBandAnswer, { kind: 'teach' }>, pointers: readonly ICoachCodeSpan[], pace: LearningPace = 'steady'): ILumiBoardScript {
	if (pace === 'slow') {
		return {
			header: { title: 'One idea at a time', subtitle: `${ticket.id} · Teach · slow` },
			beats: [{
				label: 'One idea',
				say: `We'll take this slowly, one idea at a time. ${answer.question}`,
				pieces: [{ kind: 'note', text: answer.question, tone: 'butter' }],
			}],
		};
	}
	if (pace === 'fast') {
		const shown = pointers.slice(0, 2);
		const beats: ILumiBoardBeat[] = [{
			label: 'The point',
			say: `${answer.question} I'll give you the whole step now, and you still write it.`,
			pieces: [{ kind: 'note', text: answer.question, tone: 'butter' }],
		}];
		if (shown.length) {
			beats.push({
				label: 'Where to look',
				say: `Look at ${shown.map(pointer => `${pointer.name} in ${fileName(pointer.path)}`).join(', and ')}.`,
				code: shown[0],
				pieces: [{ kind: 'cards', cards: shown.map(pointer => ({ t: pointer.name, d: fileName(pointer.path), tone: 'sky' as const })) }],
			});
		}
		if (answer.hints.length) {
			const order = ['First', 'Second', 'Third'];
			beats.push({
				label: 'All three hints',
				say: `Here are the hints, all at once. ${answer.hints.map((hint, i) => `${order[i] ?? 'Next'}, ${hint}`).join(' ')}`,
				pieces: [{ kind: 'bullets', style: 'num', items: [...answer.hints] }],
			});
		}
		const sketch = answer.pseudocode.split('\n').filter(line => line.trim()).slice(0, 3);
		if (sketch.length) {
			beats.push({ label: 'The shape of it', say: 'And the shape of it, in three lines. Then it is yours to write.', pieces: [{ kind: 'snippet', lines: sketch, title: 'pseudocode', highlight: [] }] });
		}
		return { header: { title: 'The whole step', subtitle: `${ticket.id} · Teach · fast` }, beats };
	}
	const beats: ILumiBoardBeat[] = [{
		label: 'Think about this',
		say: [answer.spoken, answer.question].filter(Boolean).join(' '),
		pieces: [{ kind: 'note', text: answer.question, tone: 'butter' }],
	}];
	for (const pointer of pointers.slice(0, 2)) {
		const why = ticket.teach.pointers.find(p => p.symbol === pointer.name || pointer.path.endsWith(p.path))?.why;
		beats.push({
			label: `Look at ${pointer.name}`,
			say: `Look at ${pointer.name} in ${fileName(pointer.path)}.${why ? ` ${why}` : ''}`,
			code: pointer,
			pieces: [{ kind: 'cards', cards: [{ t: pointer.name, d: pointer.path, tone: 'sky' }] }],
		});
	}
	if (answer.hints[0]) {
		beats.push({
			label: 'Hint 1',
			say: `First hint: ${answer.hints[0]} When you want the next one, just ask me for a hint.`,
			pieces: [{ kind: 'bullets', style: 'num', items: answer.hints.map((hint, i) => i === 0 ? hint : `Hint ${i + 1}: ask me`) }],
		});
	}
	const sketch = answer.pseudocode.split('\n').filter(line => line.trim()).slice(0, 3);
	if (sketch.length) {
		beats.push({ label: 'The shape of it', say: 'And here is the shape of it, in three lines of pseudocode.', pieces: [{ kind: 'snippet', lines: sketch, title: 'pseudocode', highlight: [] }] });
	}
	return { header: { title: 'Let\'s think it through', subtitle: `${ticket.id} · Teach` }, beats };
}

/** One more hint from the ladder. */
export function hintBoard(ticket: IAdaptiveTicket, hints: readonly string[], index: number): ILumiBoardScript {
	const last = index === hints.length - 1;
	return {
		header: { title: `Hint ${index + 1} of ${hints.length}`, subtitle: ticket.id },
		beats: [{
			label: `Hint ${index + 1}`,
			say: `${hints[index]}${last ? ' That was the last hint: the rest is yours.' : ''}`,
			pieces: [{ kind: 'bullets', style: 'num', items: hints.map((hint, i) => i <= index ? hint : `Hint ${i + 1}: ask me`) }],
		}],
	};
}

/** A Partial answer: what Lumi wrote, then each function that is the engineer's, underlined. */
export function partialBoard(ticket: IAdaptiveTicket, answer: Extract<AdaptiveBandAnswer, { kind: 'partial' }> | undefined, written: readonly string[], stubs: readonly (ICoachCodeSpan & { readonly todo: string; readonly tag: string })[], band: AdaptiveBand): ILumiBoardScript {
	const guarded = stubs.length > 0;
	const beats: ILumiBoardBeat[] = [{
		label: 'What I wrote',
		say: `${answer?.spoken || answer?.summary || `I wrote my part of ${ticket.id}.`}${guarded ? ` The guard kept ${stubs.length === 1 ? 'one function' : `${stubs.length} functions`} for you.` : ''}`,
		pieces: [{ kind: 'bullets', style: 'check', items: written.length ? written : ['nothing yet'], title: 'written by Lumi' }],
	}];
	for (const stub of stubs.slice(0, 3)) {
		beats.push({
			label: `${stub.name} is yours`,
			say: `${stub.name} is yours: ${stub.todo}.`,
			code: stub,
			pieces: [{ kind: 'note', text: `# USER_IMPLEMENT · TODO(learn: ${stub.tag})`, tone: 'peach' }],
		});
	}
	beats.push({
		label: 'Your next step',
		say: answer?.nextStep || `Fill in the stubs, then run the tests: ${ticket.testCommand}.`,
		pieces: [{ kind: 'bullets', style: 'dot', items: [`run ${ticket.testCommand}`, COACH_BAND_PROMISES[band]] }],
	});
	return { header: { title: 'Your turn', subtitle: `${ticket.id} · ${ADAPTIVE_BAND_STATE_NAMES[band]}` }, beats };
}

/** A Do answer: the root cause, the fix (underlined), the regression test, and the gate if any. */
export function doBoard(ticket: IAdaptiveTicket, answer: Extract<AdaptiveBandAnswer, { kind: 'do' }> | undefined, fix: ICoachCodeSpan | undefined, test: ICoachCodeSpan | undefined, gate: AdaptiveVerificationGate): ILumiBoardScript {
	const gated = gate === 'diff_audit';
	const asked = gate === 'explain_back';
	const beats: ILumiBoardBeat[] = [];
	if (answer?.rootCause) {
		beats.push({ label: 'Root cause', say: `The root cause: ${answer.rootCause}`, pieces: [{ kind: 'note', text: answer.rootCause, tone: 'coral' }] });
	}
	beats.push({
		label: 'The fix',
		say: answer?.spoken || answer?.summary || `I patched ${ticket.id}.`,
		code: fix,
		pieces: [{ kind: 'cards', cards: [{ t: fix ? fileName(fix.path) : 'patch', d: answer?.summary ?? ticket.summary, tone: 'mint' }] }],
	});
	if (answer?.regressionTest || test) {
		beats.push({ label: 'Regression test', say: answer?.regressionTest || 'A regression test pins the fix.', code: test, pieces: [{ kind: 'bullets', style: 'check', items: [answer?.regressionTest || test?.path || 'regression test'] }] });
	}
	if (gated) {
		beats.push({ label: 'Before it merges', say: 'The risk is high, so merge is locked behind a 30-second diff audit. Say merge when you are ready.', pieces: [{ kind: 'note', text: 'merge locked until the 30-second diff audit', tone: 'butter' }] });
	} else if (asked) {
		beats.push({ label: 'New to you', say: `That is the idea this patch rests on, and ${listOf(ticket.conceptTags)} is new to you. Nothing is locked, because the risk is low: say merge, and I will ask you one question about it.`, pieces: [{ kind: 'note', text: `new concept: ${listOf(ticket.conceptTags)} · one question at merge · not locked`, tone: 'butter' }] });
	}
	return { header: { title: gated ? 'Patched · merge locked' : asked ? 'Patched · one question at merge' : 'Patched', subtitle: `${ticket.id} · Do${gated ? ' + Gate' : ''}` }, beats };
}

/** The 30-second diff audit, asked out loud. `soft` is the same question when nothing is locked. */
export function auditBoard(ticket: IAdaptiveTicket, question: string, attempt: number, soft = false): ILumiBoardScript {
	return {
		header: { title: soft ? 'Say it back' : '30-second diff audit', subtitle: `${ticket.id}${attempt > 1 ? ' · second try' : soft ? ' · not locked' : ''}` },
		beats: [{
			label: 'One question',
			say: `${attempt > 1 ? 'One more try.' : soft ? 'One question before this merges. It will not hold you up.' : 'Before this merges, one question.'} ${question} Hold Control and Option and tell me. You have 30 seconds.`,
			pieces: [{ kind: 'note', text: question, tone: 'butter' }, { kind: 'bullets', style: 'dot', items: ['hold Control + Option and answer out loud', '30 seconds'] }],
		}],
	};
}

/**
 * The skill-profile update of a merged ticket: what moved and why, what stayed because the AI wrote
 * it, what the ticket cost the team's learning budget, and who gets to see any of it.
 */
export function receiptBeats(receipt: IAdaptiveReceipt): ILumiBoardBeat[] {
	const aiWrote = receipt.band === 'DO';
	const moved = receipt.skills.filter(skill => Math.abs(skill.after - skill.before) >= 0.005);
	const changes = moved.map(skill => `${skill.tag} went from ${f2(skill.before)} to ${f2(skill.after)}`);
	const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;
	let say: string;
	if (aiWrote) {
		const owedNow = receipt.owedAdded.length
			? ` ${capitalised(listOf(receipt.owedAdded))} ${receipt.owedAdded.length === 1 ? 'goes' : 'go'} on your owed list: your next ticket with slack that touches ${receipt.owedAdded.length === 1 ? 'it' : 'them'} is yours to write.`
			: '';
		say = moved.length
			? `You missed the explanation, so ${listOf(changes)}.${owedNow}`
			: `Your skill profile does not move: I wrote this one, so it does not count as your skill.${owedNow}`;
		if (receipt.explained === false && receipt.gate === 'diff_audit') {
			say += ' A teammate goes through this patch with you in the pull request.';
		}
		if (receipt.deferred) {
			say += ' Nobody is told that you deferred.';
		}
	} else {
		const evidence = [
			'you wrote it yourself',
			receipt.failsFixedUnassisted > 0 ? `fixed ${plural(receipt.failsFixedUnassisted, 'failing run')} without my code` : '',
			receipt.hintsUsed > 1 ? `though you needed ${plural(receipt.hintsUsed, 'extra hint')}` : '',
		].filter(Boolean);
		say = moved.length ? `Your skill profile: ${listOf(changes)}, because ${listOf(evidence)}.` : 'Your skill profile stays where it was.';
		if (receipt.owedCleared.length) {
			say += ` ${capitalised(listOf(receipt.owedCleared))} ${receipt.owedCleared.length === 1 ? 'is' : 'are'} off your owed list.`;
		}
	}
	const why = (tag: string) => aiWrote
		? receipt.owedAdded.includes(tag) ? 'Lumi wrote it: owed' : 'Lumi wrote it'
		: receipt.owedCleared.includes(tag) ? 'you wrote it: no longer owed' : 'you wrote it';
	const left = `${Math.round(receipt.budget.leftHours)} of ${Math.round(receipt.budget.totalHours)}`;
	return [
		{
			label: 'Skill profile',
			say,
			pieces: [{ kind: 'table', head: ['concept', 'before', 'after', 'why'], rows: receipt.skills.map(skill => [skill.tag, f2(skill.before), f2(skill.after), why(skill.tag)]) }],
		},
		{
			label: 'Cost, and who sees this',
			say: `${receipt.cost.learningHours > 0 ? `It used about ${Math.round(receipt.cost.learningHours)} learning hours` : 'It used no learning hours'}: the team has ${left} left. This profile stays on your laptop, and your lead sees team totals only.`,
			pieces: [{
				kind: 'cards', cols: 3, cards: [
					{ t: hours(receipt.cost.learningHours), d: 'learning time used', tone: 'butter' },
					{ t: `${left} h`, d: 'team learning budget left', tone: 'mint' },
					{ t: 'private', d: 'your profile stays on your laptop', tone: 'sky' },
				],
			}],
		},
	];
}

/** The audit result, and the skill-profile update when the ticket merged. */
export function auditResultBoard(ticket: IAdaptiveTicket, passed: boolean, feedback: string, merged: string | undefined, receipt: IAdaptiveReceipt | undefined): ILumiBoardScript {
	const beats: ILumiBoardBeat[] = [{
		label: passed ? 'Passed' : 'Not quite',
		say: `${feedback}${merged ? ' It is merged.' : ''}`,
		pieces: [{ kind: 'note', text: merged ? `${feedback} Merged as ${merged}.` : feedback, tone: passed ? 'leaf' : 'coral' }],
	}];
	if (merged && receipt) {
		beats.push(...receiptBeats(receipt));
	}
	return { header: { title: merged ? `${ticket.id} merged` : 'Diff audit', subtitle: ticket.title }, beats };
}

/** The coverage gaps in one or two spoken sentences; the table on the board has all of them. */
function coverageSummary(metrics: IManagerMetrics): string {
	const named = (tags: readonly string[]) => tags.length <= 2 ? tags.join(' and ') : `${tags.slice(0, 2).join(', ')} and ${tags.length - 2} more`;
	const none = metrics.coverage.filter(row => row.high === 0).map(row => row.tag);
	const one = metrics.coverage.filter(row => row.high === 1).map(row => row.tag);
	const parts = [
		none.length ? `Nobody has high mastery in ${named(none)} yet.` : '',
		one.length ? `Only one engineer has high mastery in ${named(one)}.` : '',
	].filter(Boolean);
	return parts.length ? parts.join(' ') : 'Every concept has more than one engineer with high mastery.';
}

/** The Manager view: team aggregates only. */
export function teamBoard(metrics: IManagerMetrics): ILumiBoardScript {
	const lambdaNow = metrics.lambdaTrend[metrics.lambdaTrend.length - 1] ?? 0;
	const days = metrics.budget.burnByDay.map((_, i) => i);
	return {
		header: { title: `${metrics.team} · ${metrics.sprint}`, subtitle: `sample data · team totals for ${metrics.teamSize} engineers, nothing per person` },
		beats: [
			{
				label: 'This sprint',
				say: `This is what the team lead sees, shown here with sample data. ${pct(metrics.budget.remaining)} of the learning budget is left, its shadow price is ${f2(lambdaNow)}, velocity is ${metrics.velocity.pointsPerDay} points a day, and the atrophy risk index is ${f2(metrics.atrophyRiskIndex)}.`,
				pieces: [{
					kind: 'cards', cols: 4, cards: [
						{ t: pct(metrics.budget.remaining), d: 'learning budget left', tone: 'mint' },
						{ t: f2(lambdaNow), d: 'budget shadow price λ', tone: 'butter' },
						{ t: `${metrics.velocity.pointsPerDay}/day`, d: 'velocity', tone: 'sky' },
						{ t: f2(metrics.atrophyRiskIndex), d: 'atrophy risk index', tone: 'coral' },
					],
				}],
			},
			{
				label: 'Budget and its price',
				say: 'As the learning budget burns down, its shadow price rises, so Lumi teaches a little less.',
				pieces: [{
					kind: 'graph', xLabel: 'sprint day', yLabel: 'share', xRange: [0, Math.max(1, days.length - 1)], yRange: [0, 1],
					series: [
						{ label: 'budget left', points: metrics.budget.burnByDay.map((v, i) => [i, v] as const), tone: 'leaf' },
						{ label: 'λ', points: metrics.lambdaTrend.map((v, i) => [i, v] as const), tone: 'coral' },
					],
					markers: [],
				}],
			},
			{
				label: 'Coverage',
				say: coverageSummary(metrics),
				pieces: [
					// Counts are capped and the weaker columns left out, so no number points at one person
					{ kind: 'table', head: ['concept', 'can own it', 'coverage'], rows: metrics.coverage.map(row => [row.tag, row.high >= 3 ? '3+' : String(row.high), row.high === 0 ? 'none' : row.high === 1 ? 'thin' : 'ok']) },
				],
			},
			{
				label: 'What the lead never sees',
				say: 'The lead never sees who asked for hints, who deferred, or anyone\'s level or skill profile, and none of this goes into performance reviews.',
				pieces: [{ kind: 'bullets', style: 'dot', items: ['who asked for hints', 'who deferred a teaching step', 'anyone\'s level, misses or skill profile', 'none of it is available to performance reviews'] }],
			},
		],
	};
}
