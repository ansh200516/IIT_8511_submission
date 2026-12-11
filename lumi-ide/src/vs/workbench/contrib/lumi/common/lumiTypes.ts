/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { URI } from '../../../../base/common/uri.js';
import {
	LumiProviderId,
	LumiSttProviderId,
	LumiTtsProviderId,
} from '../../../../platform/lumi/common/lumi.js';

export type LumiVoiceState = 'idle' | 'listening' | 'processing' | 'responding';

export type LumiAssistantMode = 'agent' | 'ask';

export interface ILumiPointTarget {
	readonly kind: 'screen' | 'code' | 'ui' | 'graphic';
	readonly x?: number;
	readonly y?: number;
	readonly graphicX?: number;
	readonly graphicY?: number;
	readonly graphicBeatIndex?: number;
	readonly screenshotWidth?: number;
	readonly screenshotHeight?: number;
	readonly path?: string;
	readonly line?: number;
	readonly endLine?: number;
	readonly column?: number;
	readonly uiTarget?: string;
	readonly label: string;
	readonly bubbleText?: string;
	readonly keepHighlight?: boolean;
	readonly returnToCursor?: boolean;
	/** Move to the target without restarting the label bubble (the pen following a drawing). */
	readonly glide?: boolean;
	/** For code: reveal and underline the lines, but leave the cursor where it is. */
	readonly underlineOnly?: boolean;
	/** Point without the label bubble (what is pointed at already names itself). */
	readonly noBubble?: boolean;
}

// ============================================================================
// Real-Time Declarative Graphics Engine Contracts
// ============================================================================

export type LumiGraphicTone =
	| 'ink'
	| 'blue'
	| 'sky'
	| 'butter'
	| 'sun'
	| 'orange'
	| 'peach'
	| 'coral'
	| 'red'
	| 'pink'
	| 'lilac'
	| 'violet'
	| 'mint'
	| 'leaf'
	| 'cream'
	| 'grey'
	| 'white';

export type ILumiGraphicMark =
	| {
		readonly kind: 'box';
		readonly id?: string;
		readonly x: number;
		readonly y: number;
		readonly w: number;
		readonly h: number;
		readonly label?: string;
		readonly sublabel?: string;
		readonly tone?: string;
		readonly fill?: string;
		readonly fillAlpha?: number;
		readonly dashed?: boolean;
		readonly badge?: string;
		readonly radius?: number;
		readonly labelSize?: number;
		readonly sublabelSize?: number;
	}
	| {
		readonly kind: 'pill';
		readonly id?: string;
		readonly x: number;
		readonly y: number;
		readonly w?: number;
		readonly h?: number;
		readonly label: string;
		readonly tone?: string;
		readonly size?: number;
	}
	| {
		readonly kind: 'sticky';
		readonly id?: string;
		readonly x: number;
		readonly y: number;
		readonly w?: number;
		readonly h?: number;
		readonly text: string;
		readonly tone?: string;
		readonly tiltDeg?: number;
	}
	| {
		readonly kind: 'circle';
		readonly id?: string;
		readonly cx: number;
		readonly cy: number;
		readonly r: number;
		/** Set both for an ellipse (a ring drawn around something wider than tall). */
		readonly rx?: number;
		readonly ry?: number;
		readonly label?: string;
		readonly sublabel?: string;
		readonly tone?: string;
		readonly fill?: string;
		readonly fillAlpha?: number;
		readonly dashed?: boolean;
	}
	| {
		readonly kind: 'arrow' | 'line';
		readonly id?: string;
		readonly points: ReadonlyArray<readonly [number, number]>;
		readonly label?: string;
		readonly tone?: string;
		readonly size?: number;
		readonly dashed?: boolean;
		readonly curved?: boolean;
		readonly bend?: number;
		readonly bidirectional?: boolean;
	}
	| {
		readonly kind: 'highlight';
		readonly id?: string;
		readonly x: number;
		readonly y: number;
		readonly w: number;
		readonly h: number;
		readonly tone?: string;
	}
	| {
		readonly kind: 'text';
		readonly id?: string;
		readonly x: number;
		readonly y: number;
		readonly text: string;
		readonly size?: number;
		readonly tone?: string;
		readonly style?: 'title' | 'body' | 'mono' | 'hand';
		readonly anchor?: 'start' | 'middle' | 'end';
		readonly weight?: number;
		/** Wrap to this width. Without it the text is written as one line at x, y (its baseline). */
		readonly w?: number;
	}
	| {
		readonly kind: 'dot';
		readonly id?: string;
		readonly x: number;
		readonly y: number;
		readonly r?: number;
		readonly tone?: string;
	}
	| {
		/** Marks that belong together (a table row, a bullet and its words) and are drawn as one. */
		readonly kind: 'group';
		readonly id?: string;
		readonly marks: readonly ILumiGraphicMark[];
	}
	| {
		readonly kind: 'array_row';
		readonly id?: string;
		readonly x: number;
		readonly y: number;
		readonly title?: string;
		readonly cellW?: number;
		readonly cellH?: number;
		readonly cells: ReadonlyArray<{
			readonly value: string;
			readonly index?: string;
			readonly highlight?: boolean;
			readonly tone?: string;
		}>;
	}
	| {
		readonly kind: 'graph';
		readonly id?: string;
		readonly x: number;
		readonly y: number;
		readonly w: number;
		readonly h: number;
		readonly xRange: readonly [number, number];
		readonly yRange: readonly [number, number];
		readonly xLabel?: string;
		readonly yLabel?: string;
		readonly grid?: boolean;
		/** false: only the series and markers are drawn, onto a frame an earlier mark already drew. */
		readonly frame?: boolean;
		readonly series: ReadonlyArray<{
			readonly label?: string;
			readonly tone?: string;
			readonly fnExpr?: string;
			readonly points?: ReadonlyArray<readonly [number, number]>;
			readonly dashed?: boolean;
			readonly shiftDx?: number;
			readonly shiftDy?: number;
		}>;
		readonly markers?: ReadonlyArray<{
			readonly x: number;
			readonly y: number;
			readonly label?: string;
			readonly tone?: string;
			readonly guides?: boolean;
		}>;
	}
	| {
		readonly kind: 'timeline';
		readonly id?: string;
		readonly x: number;
		readonly y: number;
		readonly w: number;
		readonly events: ReadonlyArray<{
			readonly label: string;
			readonly caption?: string;
			readonly tone?: string;
		}>;
	}
	| {
		readonly kind: 'figure3d';
		readonly id?: string;
		readonly x: number;
		readonly y: number;
		readonly w: number;
		readonly h: number;
		readonly title?: string;
		readonly autoRotate?: boolean;
		readonly explode?: number;
		readonly camera?: { readonly yaw?: number; readonly pitch?: number; readonly zoom?: number };
		readonly parts: ReadonlyArray<{
			readonly name?: string;
			readonly shape: 'cylinder' | 'cone' | 'sphere' | 'box' | 'torus' | 'blade' | 'ring';
			readonly pos: readonly [number, number, number];
			readonly rot?: readonly [number, number, number];
			readonly size: readonly [number, number, number];
			readonly color?: string;
			readonly opacity?: number;
			readonly metalness?: number;
			readonly label?: string;
		}>;
		readonly arrows3d?: ReadonlyArray<{
			readonly from: readonly [number, number, number];
			readonly to: readonly [number, number, number];
			readonly color?: string;
			readonly label?: string;
		}>;
	}
	| {
		readonly kind: 'check' | 'cross';
		readonly id?: string;
		readonly x: number;
		readonly y: number;
		readonly size?: number;
		readonly tone?: string;
	};

export interface ILumiGraphicCodeAnchor {
	readonly path: string;
	readonly startLine: number;
	readonly endLine: number;
}

export interface ILumiGraphicBeat {
	readonly say?: string;
	readonly pointAt?: readonly [number, number];
	readonly label?: string;
	/** When set, this beat underlines these source lines while the board explains them. */
	readonly code?: ILumiGraphicCodeAnchor;
	readonly marks: readonly ILumiGraphicMark[];
	/** The marks already carry their final place on the board (the composer laid them out). */
	readonly laidOut?: boolean;
	/** The band of the board this beat occupies, for scrolling it into view. */
	readonly top?: number;
	readonly bottom?: number;
}

export interface ILumiGraphicScene {
	readonly id: string;
	readonly title: string;
	readonly heading?: string;
	readonly subtitle?: string;
	readonly board?: 'grid' | 'dots' | 'plain';
	readonly width?: number;
	readonly height?: number;
	readonly beats: readonly ILumiGraphicBeat[];
	/** The title block as marks, when the composer wrote it (then heading and subtitle are not drawn again). */
	readonly headerMarks?: readonly ILumiGraphicMark[];
}

export type ILumiGraphicCommand =
	| { readonly type: 'open_scene'; readonly scene: ILumiGraphicScene }
	| { readonly type: 'draw_beat'; readonly sceneId: string; readonly beatIndex: number; readonly beat: ILumiGraphicBeat }
	/** A beat starts being told: its caption, its step and the band of the board it will fill. */
	| { readonly type: 'begin_beat'; readonly sceneId: string; readonly beatIndex: number; readonly totalBeats?: number; readonly beat: ILumiGraphicBeat }
	/** Marks released by the pacer, drawn now at this pace (1 is the pen's natural speed). */
	| { readonly type: 'draw_marks'; readonly sceneId: string; readonly beatIndex: number; readonly markIndex: number; readonly marks: readonly ILumiGraphicMark[]; readonly pace: number; readonly follow: boolean }
	/** The board is waiting for the model (or for the next beat's voice). */
	| { readonly type: 'thinking'; readonly sceneId: string; readonly active: boolean; readonly text?: string }
	| { readonly type: 'set_title'; readonly sceneId: string; readonly title: string }
	| { readonly type: 'finish_scene'; readonly sceneId: string; readonly scene: ILumiGraphicScene }
	| { readonly type: 'highlight_part'; readonly sceneId: string; readonly partId: string; readonly tone?: string }
	| { readonly type: 'set_explode'; readonly sceneId: string; readonly explode: number }
	| { readonly type: 'close_scene'; readonly sceneId?: string };

export interface ILumiToolExecution {
	readonly id: string;
	readonly name: string;
	readonly summary: string;
	readonly status: 'running' | 'done' | 'error';
	readonly filePath?: string;
	readonly line?: number;
	readonly editId?: string;
}

export interface ILumiFileEditRecord {
	readonly id: string;
	readonly path: string;
	readonly uri: URI;
	readonly originalUri: URI;
	readonly originalContent: string;
	readonly newContent: string;
	readonly existedBefore: boolean;
	readonly addedLines: number;
	readonly removedLines: number;
	readonly explanation: string;
	reverted: boolean;
}

export interface ILumiUiMessage {
	readonly id: string;
	readonly role: 'user' | 'assistant';
	text: string;
	readonly fromVoice?: boolean;
	readonly hasScreenshot?: boolean;
	readonly tools: ILumiToolExecution[];
	readonly edits: ILumiFileEditRecord[];
	pointTarget?: ILumiPointTarget;
	graphicScene?: ILumiGraphicScene;
	providerLabel?: string;
	isStreaming?: boolean;
	error?: string;
	readonly timestamp: number;
}

export interface ILumiSettings {
	provider: LumiProviderId;
	model: string;
	mode: LumiAssistantMode;
	sttProvider: LumiSttProviderId;
	ttsProvider: LumiTtsProviderId;
	alwaysShowCursor: boolean;
	autoSpeak: boolean;
	attachScreenshotOnVoice: boolean;
}

export interface ILumiModelOption {
	readonly provider: LumiProviderId;
	readonly model: string;
	readonly label: string;
}

export const LUMI_MODEL_OPTIONS: readonly ILumiModelOption[] = [
	{ provider: 'auto', model: 'auto-round-robin', label: 'Auto (Free Round-Robin Pool)' },
	{ provider: 'groq', model: 'openai/gpt-oss-120b', label: 'Groq · GPT-OSS 120B (Instant)' },
	{ provider: 'groq', model: 'openai/gpt-oss-20b', label: 'Groq · GPT-OSS 20B (Fast)' },
	{ provider: 'openrouter', model: 'openrouter/free', label: 'OpenRouter · Free Smart Router' },
	{ provider: 'openrouter', model: 'nvidia/nemotron-3.5-lightning:free', label: 'OpenRouter · Nemotron 3.5 Lightning (Free)' },
	{ provider: 'openrouter', model: 'nvidia/nemotron-3.5-super-vl:free', label: 'OpenRouter · Nemotron 3.5 Super VL (Free)' },
	{ provider: 'gemini', model: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite (Fast)' },
	{ provider: 'gemini', model: 'gemini-3.1-flash-lite', label: 'Gemini 3.1 Flash Lite (Fast)' },
	{ provider: 'gemini', model: 'gemini-3.5-flash', label: 'Gemini 3.5 Flash' },
	{ provider: 'cerebras', model: 'gpt-oss-120b', label: 'Cerebras · GPT-OSS 120B' },
	{ provider: 'sambanova', model: 'gpt-oss-120b', label: 'SambaNova · GPT-OSS 120B' },
	{ provider: 'nvidia', model: 'nvidia/llama-3.3-nemotron-super-49b-v1.5', label: 'NVIDIA NIM · Nemotron Super 49B' },
	{ provider: 'mistral', model: 'mistral-small-latest', label: 'Mistral Small (Free Tier)' },
	{ provider: 'huggingface', model: 'Qwen/Qwen2.5-Coder-32B-Instruct', label: 'HuggingFace · Qwen 2.5 Coder 32B' },
	{ provider: 'cohere', model: 'command-a-03-2025', label: 'Cohere · Command A (Trial)' },
	{ provider: 'cloudflare', model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', label: 'Cloudflare · Llama 3.3 70B' },
	{ provider: 'pollinations', model: 'openai-fast', label: 'Pollinations · OpenAI Fast (Keyless)' },
	{ provider: 'anthropic', model: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
	{ provider: 'anthropic', model: 'claude-opus-4-6', label: 'Claude Opus 4.6' },
	{ provider: 'openai', model: 'gpt-4o', label: 'GPT-4o' },
];
