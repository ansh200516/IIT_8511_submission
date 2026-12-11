/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Reading what a request wants, as far as the whiteboard is concerned.
 *
 * Explaining is done on the whiteboard by default: nobody should have to say "visually". A
 * request that only asks to understand something goes straight there. A request that also asks
 * for something to be written or changed goes to the agent, which does that work first and then
 * explains the result.
 */

const EXPLAINS = /\b(?:explain\w*|walk (?:me |us )?through|break (?:it |this |that |[\w.-]+ )?down|teach (?:me|us)|help (?:me|us) (?:to )?understand|make (?:me|us) understand|visuali[sz]e\w*|visual(?:ly|s)?|diagram\w*|whiteboard|illustrat\w*|sketch|on the board|draw (?:it|this|that|me|out|a|an|the|on|how)|show (?:me|us) how)\b/i;

/** "how does merge sort work", "how the optimizer works": not "how do I get this to work". */
const HOW_IT_WORKS = /\bhow (?:does|do|did)\s+(?!i\b|we\b|you\b)[^?.!]{1,80}?\bwork(?:s|ed)?\b|\bhow\s+(?!to\b|do\b|does\b|did\b|can\b|could\b|should\b|would\b|i\b|we\b|you\b)[^?.!]{1,60}?\bworks\b/i;

const WORK_VERB = '(?:write|create|implement|build|generate|code|add|fix|refactor|rewrite|change|update|edit|rename|delete|remove|install|run|convert|optimi[sz]e|port|make(?! (?:me|us|it clear|sense)\\b))';
const LEAD_IN = '(?:(?:hey |hi |ok(?:ay)?,? )?lumi[,.!]?\\s+)?(?:(?:please|kindly|can you|could you|would you|will you|i want you to|i need you to|i\'d like you to|let\'?s|go ahead and|now)\\s+)*';
/** An instruction to make or change something: at the start, or chained on with "and" / "then". */
const WORK_AT_START = new RegExp(`^\\s*${LEAD_IN}${WORK_VERB}\\b`, 'i');
const WORK_CHAINED = new RegExp(`\\b(?:and|then|also|first|after that)[, ]+(?:please |then |also )?${WORK_VERB}\\b`, 'i');

const NO_BOARD = /\b(?:without (?:the |a |any )?(?:whiteboard|board|drawings?|visuals?|diagrams?|pictures?)|no (?:whiteboard|board|drawings?|visuals?|diagrams?|pictures?)|don'?t (?:draw|use the (?:white)?board)|just (?:tell|say)|in (?:plain )?(?:text|words)|in (?:one|a|two) (?:lines?|sentences?|words?)|brief(?:ly)?|quickly|real quick|quick (?:answer|explanation|summary|question|one|version)|short (?:answer|explanation|summary|version)|keep it short|tl;?dr|one[- ]liner)\b/i;

const A_PROBLEM = /\b(?:errors?|diagnostics?|exceptions?|stack ?trace|traceback|failing|fails?|failed|failure|crash\w*|bugs?|warnings?|broken|not working|doesn'?t work|isn'?t working|won'?t (?:work|run|compile|build))\b/i;

/** The user wants to understand something. */
export function asksForExplanation(prompt: string): boolean {
	return EXPLAINS.test(prompt) || HOW_IT_WORKS.test(prompt);
}

/** The user wants something made or changed (possibly as well as explained). */
export function asksForWork(prompt: string): boolean {
	return WORK_AT_START.test(prompt) || WORK_CHAINED.test(prompt);
}

/** The user asked for a quick answer in words, or said outright that they want no drawing. */
export function declinesWhiteboard(prompt: string): boolean {
	return NO_BOARD.test(prompt);
}

/** The request is about something going wrong, which takes looking into before it can be explained. */
export function isAboutAProblem(prompt: string): boolean {
	return A_PROBLEM.test(prompt);
}

/**
 * A request that only asks to understand something is told on the whiteboard straight away.
 * Anything that also needs work done, or investigating, is the agent's to sort out first.
 */
export function goesStraightToWhiteboard(prompt: string): boolean {
	return asksForExplanation(prompt) && !asksForWork(prompt) && !declinesWhiteboard(prompt) && !isAboutAProblem(prompt);
}

/** After the agent made or changed files: whether the user also wanted the result explained. */
export function wantsResultExplained(prompt: string): boolean {
	return asksForExplanation(prompt) && !declinesWhiteboard(prompt);
}
