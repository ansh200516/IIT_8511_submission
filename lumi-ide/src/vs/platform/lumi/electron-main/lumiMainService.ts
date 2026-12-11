/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ChildProcess, spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { Emitter, Event } from '../../../base/common/event.js';
import { Disposable } from '../../../base/common/lifecycle.js';
import { generateUuid } from '../../../base/common/uuid.js';
import { ILogService } from '../../log/common/log.js';
import {
	LumiProviderId,
	ILumiApiCredentials,
	ILumiChatMessage,
	ILumiChatStreamRequest,
	ILumiCommandRequest,
	ILumiCommandResult,
	ILumiEnvKeyStatus,
	ILumiMainService,
	ILumiStreamEvent,
	ILumiSynthesizeRequest,
	ILumiSynthesizeResult,
	ILumiToolCallPayload,
	ILumiToolDefinition,
	ILumiTranscribeRequest,
} from '../common/lumi.js';

const DEFAULT_ELEVENLABS_VOICE_ID = '21m00Tcm4TlvDq8ikWAM';
const DEFAULT_DEEPGRAM_VOICE_MODEL = 'aura-asteria-en';
const ATTEMPT_IDLE_TIMEOUT_MS = 14000;

interface IPoolTarget {
	readonly id: string;
	readonly provider: LumiProviderId;
	readonly model: string;
	readonly label: string;
	readonly apiKey?: string;
	readonly endpoint?: string;
	readonly supportsVision: boolean;
	readonly isOpenRouter?: boolean;
	readonly isKeylessFallback?: boolean;
	readonly extraHeaders?: Record<string, string>;
}

const OPENAI_COMPAT_ENDPOINTS: Readonly<Partial<Record<LumiProviderId, string>>> = {
	groq: 'https://api.groq.com/openai/v1/chat/completions',
	openrouter: 'https://openrouter.ai/api/v1/chat/completions',
	cerebras: 'https://api.cerebras.ai/v1/chat/completions',
	sambanova: 'https://api.sambanova.ai/v1/chat/completions',
	nvidia: 'https://integrate.api.nvidia.com/v1/chat/completions',
	mistral: 'https://api.mistral.ai/v1/chat/completions',
	huggingface: 'https://router.huggingface.co/v1/chat/completions',
	cohere: 'https://api.cohere.ai/compatibility/v1/chat/completions',
	pollinations: 'https://gen.pollinations.ai/v1/chat/completions',
	openai: 'https://api.openai.com/v1/chat/completions',
};

export class LumiMainService extends Disposable implements ILumiMainService {
	declare readonly _serviceBrand: undefined;

	private readonly _onDidStreamEvent = this._register(new Emitter<ILumiStreamEvent>());
	readonly onDidStreamEvent: Event<ILumiStreamEvent> = this._onDidStreamEvent.event;

	private readonly activeStreams = new Map<string, AbortController>();
	private readonly targetCooldowns = new Map<string, number>();
	private roundRobinCursor = 0;
	private activeSpeechProcess: ChildProcess | undefined;

	constructor(
		@ILogService private readonly logService: ILogService,
	) {
		super();
		this.loadDotEnvFiles();
	}

	private loadDotEnvFiles(): void {
		const candidatePaths = [
			path.resolve(process.cwd(), '.env'),
			path.resolve(process.cwd(), '..', '.env'),
			path.resolve(import.meta.dirname, '../../../../..', '.env'),
			path.resolve(import.meta.dirname, '../../../../../..', '.env'),
		];
		for (const envPath of candidatePaths) {
			try {
				if (!fs.existsSync(envPath)) {
					continue;
				}
				const raw = fs.readFileSync(envPath, 'utf8');
				for (const line of raw.split(/\r?\n/)) {
					const trimmed = line.trim();
					if (!trimmed || trimmed.startsWith('#')) {
						continue;
					}
					const eqIdx = trimmed.indexOf('=');
					if (eqIdx <= 0) {
						continue;
					}
					const key = trimmed.slice(0, eqIdx).trim().replace(/^export\s+/, '');
					const val = this.normalizeEnvValue(trimmed.slice(eqIdx + 1));
					const existing = process.env[key];
					if (key && (!existing?.trim() || /\s+#/.test(existing))) {
						process.env[key] = val;
					}
				}
			} catch {
				// Ignore unreadable .env candidates
			}
		}
	}

	private normalizeEnvValue(raw: string): string {
		let val = raw.trim();
		if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith('\'') && val.endsWith('\''))) {
			return val.slice(1, -1).trim();
		}
		// Strip unquoted inline `# comment` (common in .env files with usage notes)
		const inlineCommentIdx = val.search(/\s+#/);
		if (inlineCommentIdx !== -1) {
			val = val.slice(0, inlineCommentIdx).trim();
		}
		return val;
	}

	async getEnvKeyStatus(): Promise<ILumiEnvKeyStatus> {
		this.loadDotEnvFiles();
		return {
			gemini: this.resolveKeyList(undefined, 'GEMINI_API_KEY').length > 0,
			groq: this.resolveKeyList(undefined, 'GROQ_API_KEY').length > 0,
			openrouter: this.resolveKeyList(undefined, 'OPENROUTER_API_KEY').length > 0,
			cerebras: this.resolveKeyList(undefined, 'CEREBRAS_API_KEY').length > 0,
			sambanova: this.resolveKeyList(undefined, 'SAMBANOVA_API_KEY').length > 0,
			nvidia: (this.resolveKeyList(undefined, 'NVIDIA_API_KEY').length + this.resolveKeyList(undefined, 'NVIDIA_NIM_API_KEY').length) > 0,
			mistral: this.resolveKeyList(undefined, 'MISTRAL_API_KEY').length > 0,
			huggingface: (this.resolveKeyList(undefined, 'HF_TOKEN').length + this.resolveKeyList(undefined, 'HUGGINGFACE_API_KEY').length) > 0,
			cohere: this.resolveKeyList(undefined, 'COHERE_API_KEY').length > 0,
			cloudflare: this.resolveKeyList(undefined, 'CLOUDFLARE_API_KEY').length > 0 && this.resolveKeyList(undefined, 'CLOUDFLARE_ACCOUNT_ID').length > 0,
			pollinations: this.resolveKeyList(undefined, 'POLLINATIONS_API_KEY').length > 0,
			anthropic: this.resolveKeyList(undefined, 'ANTHROPIC_API_KEY').length > 0,
			openai: this.resolveKeyList(undefined, 'OPENAI_API_KEY').length > 0,
			deepgram: this.resolveKeyList(undefined, 'DEEPGRAM_API_KEY').length > 0,
			assemblyai: this.resolveKeyList(undefined, 'ASSEMBLYAI_API_KEY').length > 0,
			elevenlabs: this.resolveKeyList(undefined, 'ELEVENLABS_API_KEY').length > 0,
			elevenLabsVoiceId: this.resolveKey(undefined, 'ELEVENLABS_VOICE_ID'),
		};
	}

	async cancelChatStream(requestId: string): Promise<void> {
		const controller = this.activeStreams.get(requestId);
		if (controller) {
			controller.abort();
			this.activeStreams.delete(requestId);
		}
	}

	async startChatStream(request: ILumiChatStreamRequest): Promise<void> {
		const existing = this.activeStreams.get(request.requestId);
		if (existing) {
			existing.abort();
		}

		this.loadDotEnvFiles();
		const abortController = new AbortController();
		this.activeStreams.set(request.requestId, abortController);

		try {
			const candidates = this.buildCandidateSequence(request);
			if (candidates.length === 0) {
				throw new Error('No AI provider API keys configured. Set GEMINI_API_KEY, GROQ_API_KEY, or OPENROUTER_API_KEY in .env or Lumi Settings.');
			}

			const hasImages = request.messages.some(m => m.parts.some(p => p.type === 'image'));
			let lastError: unknown;
			let priorEmittedDelta = false;

			for (let idx = 0; idx < candidates.length; idx++) {
				if (abortController.signal.aborted) {
					return;
				}
				const candidate = candidates[idx];
				const allowImages = candidate.supportsVision && hasImages;

				if (priorEmittedDelta) {
					this._onDidStreamEvent.fire({
						requestId: request.requestId,
						type: 'retry_reset',
						providerLabel: candidate.label,
					});
					priorEmittedDelta = false;
				}

				try {
					const emittedDuringAttempt = await this.executeCandidate(request, candidate, allowImages, abortController.signal);
					priorEmittedDelta = emittedDuringAttempt;
					return;
				} catch (err) {
					if (abortController.signal.aborted) {
						return;
					}
					lastError = err;
					const msg = err instanceof Error ? err.message : String(err);
					const cooldownMs = this.classifyCooldownMs(msg);
					this.targetCooldowns.set(candidate.id, Date.now() + cooldownMs);
					this.logService.warn(`[LumiMainService] Provider ${candidate.label} failed (${cooldownMs}ms cooldown), rotating to next:`, msg);
					// Force priorEmittedDelta check from executeCandidate? If executeCandidate threw, track if text was fired before throw via caught flag below.
					if ((err as { emittedText?: boolean })?.emittedText) {
						priorEmittedDelta = true;
					}
				}
			}

			throw lastError instanceof Error ? lastError : new Error(String(lastError || 'All AI providers in the round-robin pool failed.'));
		} catch (error) {
			if (!abortController.signal.aborted) {
				const message = error instanceof Error ? error.message : String(error);
				this.logService.error('[LumiMainService] Chat stream failed across all candidates:', error);
				this._onDidStreamEvent.fire({ requestId: request.requestId, type: 'error', message });
			}
		} finally {
			if (this.activeStreams.get(request.requestId) === abortController) {
				this.activeStreams.delete(request.requestId);
			}
		}
	}

	private classifyCooldownMs(errorMessage: string): number {
		if (/FREE_LIMIT|every 45 seconds/i.test(errorMessage)) {
			return 48_000;
		}
		// A daily quota that is spent stays spent: trying that model again every minute only delays every answer
		const retryHours = /retry in (?<hours>\d+)h/i.exec(errorMessage)?.groups?.['hours'];
		if (retryHours || /per day|PerDay|daily (?:limit|quota)/i.test(errorMessage)) {
			return Math.min(6, Math.max(1, Number(retryHours ?? 1))) * 60 * 60_000;
		}
		if (/\(401\)|\(403\)|\(404\)|Invalid API Key|no longer available/i.test(errorMessage)) {
			return 15 * 60_000;
		}
		if (/\(402\)|insufficient|quota exceeded for quota metric|credit/i.test(errorMessage)) {
			return 5 * 60_000;
		}
		if (/\(429\)|RESOURCE_EXHAUSTED|rate[- ]?limit|Too Many Requests/i.test(errorMessage)) {
			return 60_000;
		}
		return 30_000;
	}

	private buildCandidateSequence(request: ILumiChatStreamRequest): IPoolTarget[] {
		const buckets = this.buildProviderBuckets(request.credentials);
		// Interleave buckets row-by-row so consecutive turns always hit DIFFERENT providers
		const interleaved: IPoolTarget[] = [];
		const maxLen = Math.max(0, ...buckets.map(b => b.length));
		for (let row = 0; row < maxLen; row++) {
			for (const bucket of buckets) {
				if (row < bucket.length) {
					interleaved.push(bucket[row]);
				}
			}
		}

		// Always keep emergency keyless fallback outside primary paid/free-key rotation
		const keylessFallback: IPoolTarget = {
			id: 'pollinations::anonymous-openai-fast',
			provider: 'pollinations',
			model: 'openai-fast',
			label: 'Pollinations · OpenAI Fast (Keyless)',
			endpoint: 'https://text.pollinations.ai/openai',
			supportsVision: true,
			isKeylessFallback: true,
		};

		const now = Date.now();
		let ordered: IPoolTarget[];

		if (request.provider === 'auto' && interleaved.length > 0) {
			const startIdx = this.roundRobinCursor++ % interleaved.length;
			ordered = [...interleaved.slice(startIdx), ...interleaved.slice(0, startIdx)];
		} else {
			const explicit = this.buildExplicitTarget(request);
			const rest = interleaved.filter(t => t.provider !== explicit?.provider || t.model !== explicit?.model);
			ordered = explicit ? [explicit, ...rest] : interleaved;
		}

		const hasImages = request.messages.some(m => m.parts.some(p => p.type === 'image'));
		const approxPayloadChars = request.systemPrompt.length
			+ JSON.stringify(request.tools).length
			+ request.messages.reduce((sum, m) => sum + m.parts.reduce((ps, p) => ps + (p.type === 'text' ? p.text.length : p.type === 'tool_result' ? p.result.length : 128), 0), 0);
		const isLargeContextPrompt = approxPayloadChars > 22000;
		const isHealthy = (t: IPoolTarget) => (this.targetCooldowns.get(t.id) ?? 0) <= now;
		const prefersLargeCtxFirst = (a: IPoolTarget, b: IPoolTarget): number => {
			if (!isLargeContextPrompt) {
				return 0;
			}
			// Groq free tier enforces 8k TPM (~24k chars); prefer high-context providers (Gemini/OpenRouter) first on large files/PRDs
			const aSmallQuota = a.provider === 'groq' ? 1 : 0;
			const bSmallQuota = b.provider === 'groq' ? 1 : 0;
			return aSmallQuota - bSmallQuota;
		};

		if (hasImages) {
			const healthyVision = ordered.filter(t => isHealthy(t) && t.supportsVision).sort(prefersLargeCtxFirst);
			const healthyTextOnly = ordered.filter(t => isHealthy(t) && !t.supportsVision).sort(prefersLargeCtxFirst);
			const cooledVision = ordered.filter(t => !isHealthy(t) && t.supportsVision)
				.sort((a, b) => (this.targetCooldowns.get(a.id) ?? 0) - (this.targetCooldowns.get(b.id) ?? 0));
			const fallbackArr = isHealthy(keylessFallback) ? [keylessFallback] : [];
			return [...healthyVision, ...healthyTextOnly, ...fallbackArr, ...cooledVision];
		}

		// Narrated live (a whiteboard explanation): within the free pool, good writers that start soonest go first
		const byPreference = (a: IPoolTarget, b: IPoolTarget): number =>
			prefersLargeCtxFirst(a, b) || (request.forLiveNarration && request.provider === 'auto' ? this.liveNarrationRank(a) - this.liveNarrationRank(b) : 0);
		const healthy = ordered.filter(isHealthy).sort(byPreference);
		const fallbackArr = isHealthy(keylessFallback) ? [keylessFallback] : [];
		const cooled = ordered.filter(t => !isHealthy(t))
			.sort((a, b) => (this.targetCooldowns.get(a.id) ?? 0) - (this.targetCooldowns.get(b.id) ?? 0));
		return [...healthy, ...fallbackArr, ...cooled];
	}

	/**
	 * Lower is better: how well a pool model writes a structured explanation and how soon its
	 * first words arrive. Gemini Flash Lite starts in under two seconds; the GPT-OSS models
	 * reason for several seconds before their first word (and Groq's free tier allows only about
	 * one such request a minute), so they come after it.
	 */
	private liveNarrationRank(target: IPoolTarget): number {
		const model = target.model.toLowerCase();
		if (target.provider === 'anthropic' || target.provider === 'openai') {
			return 0;
		}
		if (target.provider === 'gemini') {
			return model.includes('lite') ? 1 : 0;
		}
		if (model.includes('gpt-oss-120b')) {
			return 2;
		}
		if (target.provider === 'openrouter' || target.provider === 'pollinations') {
			return 5;
		}
		return model.includes('gpt-oss-20b') ? 4 : 3;
	}

	private buildExplicitTarget(request: ILumiChatStreamRequest): IPoolTarget | undefined {
		const creds = request.credentials;
		const model = request.model;
		if (request.provider === 'gemini') {
			const apiKey = this.resolveKey(creds?.geminiApiKey, 'GEMINI_API_KEY');
			if (!apiKey) { return undefined; }
			return { id: `gemini::${model}`, provider: 'gemini', model, label: `Gemini · ${model}`, apiKey, supportsVision: true };
		}
		if (request.provider === 'anthropic') {
			const workerUrl = creds?.lumiWorkerUrl?.trim().replace(/\/+$/, '');
			const apiKey = this.resolveKey(creds?.anthropicApiKey, 'ANTHROPIC_API_KEY');
			if (!apiKey && !workerUrl) { return undefined; }
			return { id: `anthropic::${model}`, provider: 'anthropic', model, label: `Anthropic · ${model}`, apiKey, endpoint: workerUrl, supportsVision: true };
		}
		if (request.provider === 'pollinations') {
			const apiKey = this.resolveKey(creds?.pollinationsApiKey, 'POLLINATIONS_API_KEY');
			return {
				id: `pollinations::${model}`,
				provider: 'pollinations',
				model: model || 'openai-fast',
				label: `Pollinations · ${model || 'openai-fast'}`,
				apiKey,
				endpoint: apiKey ? 'https://gen.pollinations.ai/v1/chat/completions' : 'https://text.pollinations.ai/openai',
				supportsVision: true,
			};
		}
		if (request.provider === 'cloudflare') {
			const apiKey = this.resolveKey(creds?.cloudflareApiKey, 'CLOUDFLARE_API_KEY');
			const accountId = this.resolveKey(creds?.cloudflareAccountId, 'CLOUDFLARE_ACCOUNT_ID');
			if (!apiKey || !accountId) { return undefined; }
			return {
				id: `cloudflare::${model}`,
				provider: 'cloudflare',
				model,
				label: `Cloudflare · ${model}`,
				apiKey,
				endpoint: `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/v1/chat/completions`,
				supportsVision: false,
			};
		}

		const envMap: Partial<Record<LumiProviderId, [string | undefined, string, string?]>> = {
			groq: [creds?.groqApiKey, 'GROQ_API_KEY'],
			openrouter: [creds?.openrouterApiKey, 'OPENROUTER_API_KEY'],
			cerebras: [creds?.cerebrasApiKey, 'CEREBRAS_API_KEY'],
			sambanova: [creds?.sambanovaApiKey, 'SAMBANOVA_API_KEY'],
			nvidia: [creds?.nvidiaApiKey, 'NVIDIA_API_KEY', 'NVIDIA_NIM_API_KEY'],
			mistral: [creds?.mistralApiKey, 'MISTRAL_API_KEY'],
			huggingface: [creds?.huggingfaceApiKey, 'HF_TOKEN', 'HUGGINGFACE_API_KEY'],
			cohere: [creds?.cohereApiKey, 'COHERE_API_KEY'],
			openai: [creds?.openaiApiKey, 'OPENAI_API_KEY'],
		};
		const spec = envMap[request.provider];
		const endpoint = OPENAI_COMPAT_ENDPOINTS[request.provider];
		if (!spec || !endpoint) {
			return undefined;
		}
		const apiKey = this.resolveKey(spec[0], spec[1]) ?? (spec[2] ? this.resolveKey(undefined, spec[2]) : undefined);
		if (!apiKey) {
			return undefined;
		}
		return {
			id: `${request.provider}::${model}`,
			provider: request.provider,
			model,
			label: `${request.provider} · ${model}`,
			apiKey,
			endpoint,
			supportsVision: request.provider === 'openai' || (request.provider === 'openrouter' && /vl|free|gemma/i.test(model)),
			isOpenRouter: request.provider === 'openrouter',
			extraHeaders: request.provider === 'openrouter' ? { 'HTTP-Referer': 'https://lumi-ide.local', 'X-Title': 'Lumi IDE' } : undefined,
		};
	}

	private buildProviderBuckets(creds?: ILumiApiCredentials): IPoolTarget[][] {
		const buckets: IPoolTarget[][] = [];

		// 1. Groq LPU (~300-1000 tok/s, 30 RPM / 1,000 RPD per model)
		const groqKeys = this.resolveKeyList(creds?.groqApiKey, 'GROQ_API_KEY');
		if (groqKeys.length > 0) {
			const groqModels = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b'];
			const bucket: IPoolTarget[] = [];
			for (const model of groqModels) {
				groqKeys.forEach((apiKey, kIdx) => {
					bucket.push({
						id: `groq#${kIdx}::${model}`,
						provider: 'groq',
						model,
						label: `Groq · ${model.replace('openai/', '')}`,
						apiKey,
						endpoint: OPENAI_COMPAT_ENDPOINTS.groq,
						supportsVision: false,
					});
				});
			}
			buckets.push(bucket);
		}

		// 2. OpenRouter Free Pool (20 RPM / 50-1000 RPD)
		const openrouterKeys = this.resolveKeyList(creds?.openrouterApiKey, 'OPENROUTER_API_KEY');
		if (openrouterKeys.length > 0) {
			const orSpecs: Array<[string, string, boolean]> = [
				['nvidia/nemotron-3.5-lightning:free', 'OpenRouter · Nemotron 3.5 Lightning', false],
				['openrouter/free', 'OpenRouter · Free Router', true],
				['nvidia/nemotron-3.5-super-vl:free', 'OpenRouter · Nemotron 3.5 Super VL', true],
				['nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free', 'OpenRouter · Nemotron 3 Nano', false],
				['baidu/ernie-5.5-flash-preview:free', 'OpenRouter · ERNIE 5.5 Flash', false],
				['google/gemma-4-31b-it:free', 'OpenRouter · Gemma 4 31B', true],
			];
			const bucket: IPoolTarget[] = [];
			for (const [model, label, supportsVision] of orSpecs) {
				openrouterKeys.forEach((apiKey, kIdx) => {
					bucket.push({
						id: `openrouter#${kIdx}::${model}`,
						provider: 'openrouter',
						model,
						label,
						apiKey,
						endpoint: OPENAI_COMPAT_ENDPOINTS.openrouter,
						supportsVision,
						isOpenRouter: true,
						extraHeaders: { 'HTTP-Referer': 'https://lumi-ide.local', 'X-Title': 'Lumi IDE' },
					});
				});
			}
			buckets.push(bucket);
		}

		// 3. Google Gemini API (per-model isolated quota buckets + full vision/tools)
		const geminiKeys = this.resolveKeyList(creds?.geminiApiKey, 'GEMINI_API_KEY');
		if (geminiKeys.length > 0) {
			const gemModels = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.5-flash', 'gemini-3.6-flash'];
			const bucket: IPoolTarget[] = [];
			for (const model of gemModels) {
				geminiKeys.forEach((apiKey, kIdx) => {
					bucket.push({
						id: `gemini#${kIdx}::${model}`,
						provider: 'gemini',
						model,
						label: `Gemini · ${model}`,
						apiKey,
						supportsVision: true,
					});
				});
			}
			buckets.push(bucket);
		}

		// 4. Cerebras Inference (~1M tokens/day free, ultra-fast WSE)
		const cerebrasKeys = this.resolveKeyList(creds?.cerebrasApiKey, 'CEREBRAS_API_KEY');
		if (cerebrasKeys.length > 0) {
			const bucket: IPoolTarget[] = [];
			for (const model of ['gpt-oss-120b', 'qwen-3.8-27b']) {
				cerebrasKeys.forEach((apiKey, kIdx) => {
					bucket.push({
						id: `cerebras#${kIdx}::${model}`,
						provider: 'cerebras',
						model,
						label: `Cerebras · ${model}`,
						apiKey,
						endpoint: OPENAI_COMPAT_ENDPOINTS.cerebras,
						supportsVision: false,
					});
				});
			}
			buckets.push(bucket);
		}

		// 5. SambaNova Cloud Free RDU tier
		const sambaKeys = this.resolveKeyList(creds?.sambanovaApiKey, 'SAMBANOVA_API_KEY');
		if (sambaKeys.length > 0) {
			const bucket: IPoolTarget[] = [];
			for (const model of ['gpt-oss-120b', 'DeepSeek-V3-0324']) {
				sambaKeys.forEach((apiKey, kIdx) => {
					bucket.push({
						id: `sambanova#${kIdx}::${model}`,
						provider: 'sambanova',
						model,
						label: `SambaNova · ${model}`,
						apiKey,
						endpoint: OPENAI_COMPAT_ENDPOINTS.sambanova,
						supportsVision: false,
					});
				});
			}
			buckets.push(bucket);
		}

		// 6. NVIDIA NIM Catalog
		const nvidiaKeys = [...this.resolveKeyList(creds?.nvidiaApiKey, 'NVIDIA_API_KEY'), ...this.resolveKeyList(undefined, 'NVIDIA_NIM_API_KEY')];
		if (nvidiaKeys.length > 0) {
			const bucket: IPoolTarget[] = [];
			for (const model of ['nvidia/llama-3.3-nemotron-super-49b-v1.5', 'qwen/qwen2.5-coder-32b-instruct']) {
				nvidiaKeys.forEach((apiKey, kIdx) => {
					bucket.push({
						id: `nvidia#${kIdx}::${model}`,
						provider: 'nvidia',
						model,
						label: `NVIDIA NIM · ${model.split('/').pop()}`,
						apiKey,
						endpoint: OPENAI_COMPAT_ENDPOINTS.nvidia,
						supportsVision: false,
					});
				});
			}
			buckets.push(bucket);
		}

		// 7. Mistral Studio Free Tier
		const mistralKeys = this.resolveKeyList(creds?.mistralApiKey, 'MISTRAL_API_KEY');
		if (mistralKeys.length > 0) {
			buckets.push(mistralKeys.map((apiKey, kIdx) => ({
				id: `mistral#${kIdx}::mistral-small-latest`,
				provider: 'mistral',
				model: 'mistral-small-latest',
				label: 'Mistral · small-latest',
				apiKey,
				endpoint: OPENAI_COMPAT_ENDPOINTS.mistral,
				supportsVision: false,
			})));
		}

		// 8. Hugging Face Inference Router
		const hfKeys = [...this.resolveKeyList(creds?.huggingfaceApiKey, 'HF_TOKEN'), ...this.resolveKeyList(undefined, 'HUGGINGFACE_API_KEY')];
		if (hfKeys.length > 0) {
			buckets.push(hfKeys.map((apiKey, kIdx) => ({
				id: `huggingface#${kIdx}::Qwen2.5-Coder-32B-Instruct`,
				provider: 'huggingface',
				model: 'Qwen/Qwen2.5-Coder-32B-Instruct',
				label: 'HuggingFace · Qwen2.5-Coder',
				apiKey,
				endpoint: OPENAI_COMPAT_ENDPOINTS.huggingface,
				supportsVision: false,
			})));
		}

		// 9. Cohere Trial (20 RPM, 1k/mo)
		const cohereKeys = this.resolveKeyList(creds?.cohereApiKey, 'COHERE_API_KEY');
		if (cohereKeys.length > 0) {
			buckets.push(cohereKeys.map((apiKey, kIdx) => ({
				id: `cohere#${kIdx}::command-a-03-2025`,
				provider: 'cohere',
				model: 'command-a-03-2025',
				label: 'Cohere · Command A',
				apiKey,
				endpoint: OPENAI_COMPAT_ENDPOINTS.cohere,
				supportsVision: false,
			})));
		}

		// 10. Cloudflare Workers AI (10k free Neurons/day)
		const cfKey = this.resolveKey(creds?.cloudflareApiKey, 'CLOUDFLARE_API_KEY');
		const cfAcc = this.resolveKey(creds?.cloudflareAccountId, 'CLOUDFLARE_ACCOUNT_ID');
		if (cfKey && cfAcc) {
			buckets.push([{
				id: 'cloudflare::llama-3.3-70b',
				provider: 'cloudflare',
				model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
				label: 'Cloudflare · Llama 3.3 70B',
				apiKey: cfKey,
				endpoint: `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfAcc)}/ai/v1/chat/completions`,
				supportsVision: false,
			}]);
		}

		// 11. Pollinations (keyed)
		const polKey = this.resolveKey(creds?.pollinationsApiKey, 'POLLINATIONS_API_KEY');
		if (polKey) {
			buckets.push([{
				id: 'pollinations::openai',
				provider: 'pollinations',
				model: 'openai',
				label: 'Pollinations · OpenAI',
				apiKey: polKey,
				endpoint: OPENAI_COMPAT_ENDPOINTS.pollinations,
				supportsVision: true,
			}]);
		}

		// 12. Optional Anthropic / OpenAI if explicitly configured
		const antKey = this.resolveKey(creds?.anthropicApiKey, 'ANTHROPIC_API_KEY');
		if (antKey || creds?.lumiWorkerUrl?.trim()) {
			buckets.push([{
				id: 'anthropic::claude-sonnet-4-6',
				provider: 'anthropic',
				model: 'claude-sonnet-4-6',
				label: 'Anthropic · Claude Sonnet 4.6',
				apiKey: antKey,
				endpoint: creds?.lumiWorkerUrl?.trim().replace(/\/+$/, ''),
				supportsVision: true,
			}]);
		}
		const oaiKey = this.resolveKey(creds?.openaiApiKey, 'OPENAI_API_KEY');
		if (oaiKey) {
			buckets.push([{
				id: 'openai::gpt-4o',
				provider: 'openai',
				model: 'gpt-4o',
				label: 'OpenAI · GPT-4o',
				apiKey: oaiKey,
				endpoint: OPENAI_COMPAT_ENDPOINTS.openai,
				supportsVision: true,
			}]);
		}

		return buckets;
	}

	private async executeCandidate(
		request: ILumiChatStreamRequest,
		candidate: IPoolTarget,
		allowImages: boolean,
		outerSignal: AbortSignal,
	): Promise<boolean> {
		if (candidate.provider === 'gemini') {
			return this.streamGeminiTarget(request, candidate, allowImages, outerSignal);
		}
		if (candidate.provider === 'anthropic') {
			return this.streamAnthropicTarget(request, candidate, allowImages, outerSignal);
		}
		return this.streamOpenAICompatTarget(request, candidate, allowImages, outerSignal);
	}

	// =========================================================================
	// Gemini Provider
	// =========================================================================

	private resolveKey(overrideKey: string | undefined, envVarName: string): string | undefined {
		return this.resolveKeyList(overrideKey, envVarName)[0];
	}

	private resolveKeyList(overrideKey: string | undefined, envVarName: string): string[] {
		const raw = overrideKey?.trim() || process.env[envVarName]?.trim() || '';
		if (!raw) {
			return [];
		}
		const cleaned = this.normalizeEnvValue(raw);
		if (!cleaned) {
			return [];
		}
		const seen = new Set<string>();
		const keys: string[] = [];
		for (const part of cleaned.split(/[\s,;]+/)) {
			const trimmed = part.trim();
			if (trimmed && !seen.has(trimmed)) {
				seen.add(trimmed);
				keys.push(trimmed);
			}
		}
		return keys;
	}

	private createAttemptSignal(outerSignal: AbortSignal): { signal: AbortSignal; touchActivity: () => void; cleanup: () => void } {
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;

		const resetTimer = () => {
			if (timer) {
				clearTimeout(timer);
			}
			timer = setTimeout(() => {
				controller.abort(new Error(`Provider timed out after ${ATTEMPT_IDLE_TIMEOUT_MS}ms with no stream data`));
			}, ATTEMPT_IDLE_TIMEOUT_MS);
		};

		const onOuterAbort = () => controller.abort(outerSignal.reason);
		if (outerSignal.aborted) {
			controller.abort(outerSignal.reason);
		} else {
			outerSignal.addEventListener('abort', onOuterAbort, { once: true });
			resetTimer();
		}

		return {
			signal: controller.signal,
			touchActivity: resetTimer,
			cleanup: () => {
				if (timer) {
					clearTimeout(timer);
				}
				outerSignal.removeEventListener('abort', onOuterAbort);
			},
		};
	}

	private async streamGeminiTarget(
		request: ILumiChatStreamRequest,
		target: IPoolTarget,
		allowImages: boolean,
		outerSignal: AbortSignal,
	): Promise<boolean> {
		const apiKey = target.apiKey;
		if (!apiKey) {
			throw new Error('Gemini API key is missing. Set GEMINI_API_KEY or configure it in Lumi Settings.');
		}

		const model = target.model || 'gemini-3.5-flash-lite';
		const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(apiKey)}`;

		const generationConfig: Record<string, unknown> = {
			maxOutputTokens: request.maxTokens ?? 4096,
			temperature: 0.3,
		};
		// Thinking-enabled Flash models stall 10-20s before emitting the first visible token.
		if (model === 'gemini-3.5-flash' || model === 'gemini-3.6-flash') {
			generationConfig['thinkingConfig'] = { thinkingBudget: 0 };
		}

		const body: Record<string, unknown> = {
			systemInstruction: {
				parts: [{ text: request.systemPrompt }],
			},
			contents: this.toGeminiContents(request.messages, allowImages),
			generationConfig,
		};

		if (request.tools.length > 0) {
			body.tools = [{
				functionDeclarations: request.tools.map(tool => ({
					name: tool.name,
					description: tool.description,
					parameters: tool.parameters,
				})),
			}];
		}

		const { signal, touchActivity, cleanup } = this.createAttemptSignal(outerSignal);
		let emittedText = false;

		try {
			const response = await fetch(url, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(body),
				signal,
			});
			touchActivity();

			if (!response.ok || !response.body) {
				const errorText = await response.text().catch(() => `HTTP ${response.status}`);
				throw new Error(`Gemini API error (${response.status}): ${errorText}`);
			}

			let fullText = '';
			const toolCalls: ILumiToolCallPayload[] = [];

			await this.readSSEStream(response.body, signal, (dataLine) => {
				touchActivity();
				if (dataLine === '[DONE]') {
					return;
				}
				let parsed: Record<string, unknown>;
				try {
					parsed = JSON.parse(dataLine) as Record<string, unknown>;
				} catch {
					return;
				}
				if (parsed['error']) {
					const err = new Error(`Gemini stream error: ${JSON.stringify(parsed['error'])}`) as Error & { emittedText?: boolean };
					err.emittedText = emittedText;
					throw err;
				}

				const candidates = parsed['candidates'] as Array<Record<string, unknown>> | undefined;
				const content = candidates?.[0]?.['content'] as Record<string, unknown> | undefined;
				const parts = content?.['parts'] as Array<Record<string, unknown>> | undefined;
				if (!parts) {
					return;
				}

				for (const part of parts) {
					if (typeof part['text'] === 'string' && !part['thought']) {
						const chunk = part['text'];
						if (chunk) {
							emittedText = true;
							fullText += chunk;
							this._onDidStreamEvent.fire({
								requestId: request.requestId,
								type: 'text_delta',
								delta: chunk,
							});
						}
					}
					const fnCall = part['functionCall'] as Record<string, unknown> | undefined;
					if (fnCall && typeof fnCall['name'] === 'string') {
						toolCalls.push({
							id: `call_${generateUuid()}`,
							name: fnCall['name'],
							args: (fnCall['args'] as Record<string, unknown>) ?? {},
							thoughtSignature: typeof part['thoughtSignature'] === 'string' ? part['thoughtSignature'] : undefined,
						});
					}
				}
			});

			if (outerSignal.aborted) {
				return emittedText;
			}

			if (!fullText && toolCalls.length === 0) {
				throw new Error('Gemini returned an empty stream without text or tool calls.');
			}

			if (toolCalls.length > 0) {
				this._onDidStreamEvent.fire({
					requestId: request.requestId,
					type: 'tool_calls',
					toolCalls,
				});
			}

			this._onDidStreamEvent.fire({
				requestId: request.requestId,
				type: 'done',
				fullText,
				providerLabel: target.label,
			});
			return emittedText;
		} catch (error) {
			if (signal.aborted && !outerSignal.aborted && signal.reason instanceof Error) {
				const err = signal.reason as Error & { emittedText?: boolean };
				err.emittedText = emittedText;
				throw err;
			}
			if (error instanceof Error) {
				(error as Error & { emittedText?: boolean }).emittedText = emittedText;
			}
			throw error;
		} finally {
			cleanup();
		}
	}

	private toGeminiContents(messages: readonly ILumiChatMessage[], allowImages: boolean): Array<Record<string, unknown>> {
		const contents: Array<Record<string, unknown>> = [];

		for (const msg of messages) {
			const parts: Array<Record<string, unknown>> = [];
			for (const part of msg.parts) {
				if (part.type === 'text') {
					parts.push({ text: part.text });
				} else if (part.type === 'image') {
					if (allowImages) {
						parts.push({
							inlineData: {
								mimeType: part.mimeType,
								data: part.base64Data,
							},
						});
					}
					if (part.label) {
						parts.push({ text: allowImages ? part.label : `[Screenshot omitted: ${part.label}]` });
					}
				} else if (part.type === 'tool_call') {
					const fnPart: Record<string, unknown> = {
						functionCall: {
							name: part.name,
							args: part.args,
						},
					};
					if (part.thoughtSignature) {
						fnPart['thoughtSignature'] = part.thoughtSignature;
					}
					parts.push(fnPart);
				} else if (part.type === 'tool_result') {
					parts.push({
						functionResponse: {
							name: part.name,
							response: {
								output: part.result,
								isError: Boolean(part.isError),
							},
						},
					});
				}
			}

			if (parts.length > 0) {
				contents.push({
					role: msg.role === 'assistant' ? 'model' : 'user',
					parts,
				});
			}
		}

		return contents;
	}

	// =========================================================================
	// Anthropic Claude Provider (direct API or Lumi Cloudflare Worker proxy)
	// =========================================================================

	private async streamAnthropicTarget(
		request: ILumiChatStreamRequest,
		target: IPoolTarget,
		allowImages: boolean,
		outerSignal: AbortSignal,
	): Promise<boolean> {
		const workerUrl = target.endpoint?.trim().replace(/\/+$/, '');
		const apiKey = target.apiKey;
		if (!apiKey && !workerUrl) {
			throw new Error('Anthropic API key (or Lumi Worker URL) is missing. Configure it in Lumi Settings.');
		}

		const endpoint = workerUrl ? `${workerUrl}/chat` : 'https://api.anthropic.com/v1/messages';
		const headers: Record<string, string> = {
			'Content-Type': 'application/json',
		};
		if (apiKey) {
			headers['x-api-key'] = apiKey;
			headers['anthropic-version'] = '2023-06-01';
		}

		const body: Record<string, unknown> = {
			model: target.model || 'claude-sonnet-4-6',
			max_tokens: request.maxTokens ?? 4096,
			stream: true,
			system: request.systemPrompt,
			messages: this.toAnthropicMessages(request.messages, allowImages),
		};

		if (request.tools.length > 0) {
			body.tools = request.tools.map((tool: ILumiToolDefinition) => ({
				name: tool.name,
				description: tool.description,
				input_schema: tool.parameters,
			}));
		}

		const { signal, touchActivity, cleanup } = this.createAttemptSignal(outerSignal);
		let emittedText = false;

		try {
			const response = await fetch(endpoint, {
				method: 'POST',
				headers,
				body: JSON.stringify(body),
				signal,
			});
			touchActivity();

			if (!response.ok || !response.body) {
				const errorText = await response.text().catch(() => `HTTP ${response.status}`);
				throw new Error(`Anthropic API error (${response.status}): ${errorText}`);
			}

			let fullText = '';
			const activeToolBlocks = new Map<number, { id: string; name: string; jsonAccumulator: string }>();
			const completedTools: ILumiToolCallPayload[] = [];

			await this.readSSEStream(response.body, signal, (dataLine) => {
				touchActivity();
				if (dataLine === '[DONE]') {
					return;
				}
				let event: Record<string, unknown>;
				try {
					event = JSON.parse(dataLine) as Record<string, unknown>;
				} catch {
					return;
				}
				if (event['type'] === 'error') {
					const err = new Error(`Anthropic stream error: ${JSON.stringify(event)}`) as Error & { emittedText?: boolean };
					err.emittedText = emittedText;
					throw err;
				}

				const type = event['type'];
				if (type === 'content_block_start') {
					const index = event['index'] as number;
					const block = event['content_block'] as Record<string, unknown> | undefined;
					if (block?.['type'] === 'tool_use') {
						activeToolBlocks.set(index, {
							id: String(block['id'] ?? generateUuid()),
							name: String(block['name'] ?? ''),
							jsonAccumulator: '',
						});
					}
				} else if (type === 'content_block_delta') {
					const index = event['index'] as number;
					const delta = event['delta'] as Record<string, unknown> | undefined;
					if (delta?.['type'] === 'text_delta' && typeof delta['text'] === 'string') {
						const chunk = delta['text'];
						if (chunk) {
							emittedText = true;
							fullText += chunk;
							this._onDidStreamEvent.fire({
								requestId: request.requestId,
								type: 'text_delta',
								delta: chunk,
							});
						}
					} else if (delta?.['type'] === 'input_json_delta' && typeof delta['partial_json'] === 'string') {
						const block = activeToolBlocks.get(index);
						if (block) {
							block.jsonAccumulator += delta['partial_json'];
						}
					}
				} else if (type === 'content_block_stop') {
					const index = event['index'] as number;
					const block = activeToolBlocks.get(index);
					if (block) {
						activeToolBlocks.delete(index);
						let parsedArgs: Record<string, unknown> = {};
						if (block.jsonAccumulator.trim()) {
							try {
								parsedArgs = JSON.parse(block.jsonAccumulator) as Record<string, unknown>;
							} catch {
								parsedArgs = {};
							}
						}
						completedTools.push({
							id: block.id,
							name: block.name,
							args: parsedArgs,
						});
					}
				}
			});

			if (outerSignal.aborted) {
				return emittedText;
			}

			if (!fullText && completedTools.length === 0) {
				throw new Error('Anthropic returned an empty stream without text or tool calls.');
			}

			if (completedTools.length > 0) {
				this._onDidStreamEvent.fire({
					requestId: request.requestId,
					type: 'tool_calls',
					toolCalls: completedTools,
				});
			}

			this._onDidStreamEvent.fire({
				requestId: request.requestId,
				type: 'done',
				fullText,
				providerLabel: target.label,
			});
			return emittedText;
		} catch (error) {
			if (signal.aborted && !outerSignal.aborted && signal.reason instanceof Error) {
				const err = signal.reason as Error & { emittedText?: boolean };
				err.emittedText = emittedText;
				throw err;
			}
			if (error instanceof Error) {
				(error as Error & { emittedText?: boolean }).emittedText = emittedText;
			}
			throw error;
		} finally {
			cleanup();
		}
	}

	private toAnthropicMessages(messages: readonly ILumiChatMessage[], allowImages: boolean): Array<Record<string, unknown>> {
		const out: Array<Record<string, unknown>> = [];
		for (const msg of messages) {
			const blocks: Array<Record<string, unknown>> = [];
			for (const part of msg.parts) {
				if (part.type === 'text') {
					blocks.push({ type: 'text', text: part.text });
				} else if (part.type === 'image') {
					if (allowImages) {
						blocks.push({
							type: 'image',
							source: {
								type: 'base64',
								media_type: part.mimeType,
								data: part.base64Data,
							},
						});
					}
					if (part.label) {
						blocks.push({ type: 'text', text: allowImages ? part.label : `[Screenshot omitted: ${part.label}]` });
					}
				} else if (part.type === 'tool_call') {
					blocks.push({
						type: 'tool_use',
						id: part.id,
						name: part.name,
						input: part.args,
					});
				} else if (part.type === 'tool_result') {
					blocks.push({
						type: 'tool_result',
						tool_use_id: part.id,
						content: part.result,
						is_error: Boolean(part.isError),
					});
				}
			}
			if (blocks.length > 0) {
				out.push({
					role: msg.role === 'assistant' ? 'assistant' : 'user',
					content: blocks,
				});
			}
		}
		return out;
	}

	// =========================================================================
	// Unified OpenAI-Compatible Provider (Groq / OpenRouter / Cerebras /
	// SambaNova / NVIDIA NIM / Mistral / HF / Cohere / Cloudflare / Pollinations / OpenAI)
	// =========================================================================

	private async streamOpenAICompatTarget(
		request: ILumiChatStreamRequest,
		target: IPoolTarget,
		allowImages: boolean,
		outerSignal: AbortSignal,
	): Promise<boolean> {
		const endpoint = target.endpoint;
		if (!endpoint) {
			throw new Error(`No API endpoint configured for ${target.provider}`);
		}
		if (!target.apiKey && !target.isKeylessFallback) {
			throw new Error(`${target.label} API key is missing. Configure it in .env or Lumi Settings.`);
		}

		const headers: Record<string, string> = {
			'Content-Type': 'application/json',
			...(target.extraHeaders ?? {}),
		};
		if (target.apiKey) {
			headers['Authorization'] = `Bearer ${target.apiKey}`;
		}

		const body: Record<string, unknown> = {
			model: target.model,
			stream: true,
			max_tokens: request.maxTokens ?? 4096,
			messages: this.toOpenAIMessages(request.systemPrompt, request.messages, allowImages),
		};

		if (target.isOpenRouter) {
			body['reasoning'] = { effort: 'low', exclude: true };
		}
		// A narrated answer has to start at once. Left to themselves the GPT-OSS models reason for
		// four to five seconds before their first word; with low effort it comes in about one.
		if (request.forLiveNarration && target.provider === 'groq' && /gpt-oss/i.test(target.model)) {
			body['reasoning_effort'] = 'low';
		}

		if (request.tools.length > 0) {
			body.tools = request.tools.map(tool => ({
				type: 'function',
				function: {
					name: tool.name,
					description: tool.description,
					parameters: tool.parameters,
				},
			}));
		}

		const { signal, touchActivity, cleanup } = this.createAttemptSignal(outerSignal);
		let emittedText = false;

		try {
			const response = await fetch(endpoint, {
				method: 'POST',
				headers,
				body: JSON.stringify(body),
				signal,
			});
			touchActivity();

			if (!response.ok || !response.body) {
				const errorText = await response.text().catch(() => `HTTP ${response.status}`);
				throw new Error(`${target.label} API error (${response.status}): ${errorText}`);
			}

			let fullText = '';
			const toolAccumulators = new Map<number, { id: string; name: string; argsJson: string }>();

			await this.readSSEStream(response.body, signal, (dataLine) => {
				touchActivity();
				if (dataLine === '[DONE]') {
					return;
				}
				let event: Record<string, unknown>;
				try {
					event = JSON.parse(dataLine) as Record<string, unknown>;
				} catch {
					return;
				}

				if (event['error']) {
					const errObj = event['error'] as Record<string, unknown>;
					const code = errObj['code'] ?? '';
					const message = errObj['message'] ?? JSON.stringify(errObj);
					const err = new Error(`${target.label} API error (${code}): ${message}`) as Error & { emittedText?: boolean };
					err.emittedText = emittedText;
					throw err;
				}

				const choices = event['choices'] as Array<Record<string, unknown>> | undefined;
				const delta = choices?.[0]?.['delta'] as Record<string, unknown> | undefined;
				if (!delta) {
					return;
				}

				if (typeof delta['content'] === 'string' && delta['content']) {
					const chunk = delta['content'];
					emittedText = true;
					fullText += chunk;
					this._onDidStreamEvent.fire({
						requestId: request.requestId,
						type: 'text_delta',
						delta: chunk,
					});
				}

				const tcDeltas = delta['tool_calls'] as Array<Record<string, unknown>> | undefined;
				if (tcDeltas) {
					for (const tc of tcDeltas) {
						const idx = (tc['index'] as number) ?? 0;
						let acc = toolAccumulators.get(idx);
						if (!acc) {
							acc = { id: `call_${generateUuid()}`, name: '', argsJson: '' };
							toolAccumulators.set(idx, acc);
						}
						if (typeof tc['id'] === 'string' && tc['id']) {
							acc.id = tc['id'];
						}
						const fn = tc['function'] as Record<string, unknown> | undefined;
						if (fn) {
							if (typeof fn['name'] === 'string') {
								acc.name += fn['name'];
							}
							if (typeof fn['arguments'] === 'string') {
								acc.argsJson += fn['arguments'];
							}
						}
					}
				}
			});

			if (outerSignal.aborted) {
				return emittedText;
			}

			if (!fullText && toolAccumulators.size === 0) {
				throw new Error(`${target.label} returned an empty stream without text or tool calls.`);
			}

			if (toolAccumulators.size > 0) {
				const sortedEntries = [...toolAccumulators.entries()].sort((a, b) => a[0] - b[0]);
				const toolCalls: ILumiToolCallPayload[] = [];
				for (const [, acc] of sortedEntries) {
					let args: Record<string, unknown> = {};
					if (acc.argsJson.trim()) {
						try {
							args = JSON.parse(acc.argsJson) as Record<string, unknown>;
						} catch {
							args = {};
						}
					}
					if (acc.name) {
						toolCalls.push({ id: acc.id, name: acc.name, args });
					}
				}
				if (toolCalls.length > 0) {
					this._onDidStreamEvent.fire({
						requestId: request.requestId,
						type: 'tool_calls',
						toolCalls,
					});
				}
			}

			this._onDidStreamEvent.fire({
				requestId: request.requestId,
				type: 'done',
				fullText,
				providerLabel: target.label,
			});
			return emittedText;
		} catch (error) {
			if (signal.aborted && !outerSignal.aborted && signal.reason instanceof Error) {
				const err = signal.reason as Error & { emittedText?: boolean };
				err.emittedText = emittedText;
				throw err;
			}
			if (error instanceof Error) {
				(error as Error & { emittedText?: boolean }).emittedText = emittedText;
			}
			throw error;
		} finally {
			cleanup();
		}
	}

	private toOpenAIMessages(systemPrompt: string, messages: readonly ILumiChatMessage[], allowImages: boolean): Array<Record<string, unknown>> {
		const out: Array<Record<string, unknown>> = [{ role: 'system', content: systemPrompt }];

		for (const msg of messages) {
			if (msg.role === 'tool') {
				for (const part of msg.parts) {
					if (part.type === 'tool_result') {
						out.push({
							role: 'tool',
							tool_call_id: part.id,
							content: part.result,
						});
					}
				}
				continue;
			}

			if (msg.role === 'assistant') {
				let text = '';
				const toolCalls: Array<Record<string, unknown>> = [];
				for (const part of msg.parts) {
					if (part.type === 'text') {
						text += part.text;
					} else if (part.type === 'tool_call') {
						toolCalls.push({
							id: part.id,
							type: 'function',
							function: {
								name: part.name,
								arguments: JSON.stringify(part.args),
							},
						});
					}
				}
				const assistantMsg: Record<string, unknown> = {
					role: 'assistant',
					content: text || null,
				};
				if (toolCalls.length > 0) {
					assistantMsg['tool_calls'] = toolCalls;
				}
				out.push(assistantMsg);
				continue;
			}

			const hasVisualPart = allowImages && msg.parts.some(p => p.type === 'image');
			if (!hasVisualPart) {
				const textChunks: string[] = [];
				for (const part of msg.parts) {
					if (part.type === 'text') {
						textChunks.push(part.text);
					} else if (part.type === 'image' && part.label) {
						textChunks.push(`[Screenshot omitted on text model: ${part.label}]`);
					}
				}
				const combined = textChunks.join('\n').trim();
				if (combined) {
					out.push({ role: 'user', content: combined });
				}
				continue;
			}

			const contentBlocks: Array<Record<string, unknown>> = [];
			for (const part of msg.parts) {
				if (part.type === 'text') {
					contentBlocks.push({ type: 'text', text: part.text });
				} else if (part.type === 'image') {
					contentBlocks.push({
						type: 'image_url',
						image_url: { url: `data:${part.mimeType};base64,${part.base64Data}` },
					});
					if (part.label) {
						contentBlocks.push({ type: 'text', text: part.label });
					}
				}
			}
			if (contentBlocks.length > 0) {
				out.push({ role: 'user', content: contentBlocks });
			}
		}

		return out;
	}

	private async readSSEStream(body: ReadableStream<Uint8Array>, signal: AbortSignal, onDataLine: (line: string) => void): Promise<void> {
		const reader = body.getReader();
		const decoder = new TextDecoder();
		let buffer = '';

		try {
			while (!signal.aborted) {
				const { done, value } = await reader.read();
				if (done) {
					break;
				}
				buffer += decoder.decode(value, { stream: true });
				let newlineIdx: number;
				while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
					const rawLine = buffer.slice(0, newlineIdx).replace(/\r$/, '');
					buffer = buffer.slice(newlineIdx + 1);
					if (rawLine.startsWith('data:')) {
						const data = rawLine.slice(5).trim();
						if (data) {
							onDataLine(data);
						}
					}
				}
			}
		} finally {
			reader.releaseLock();
		}
	}

	// =========================================================================
	// Speech-to-Text (Auto: Context-Aware Multimodal Gemini Transcribe ->
	// Deepgram Nova-3 w/ Live IDE Hints -> Groq Whisper -> OpenAI -> AssemblyAI)
	// =========================================================================

	async transcribeAudio(request: ILumiTranscribeRequest): Promise<string> {
		this.loadDotEnvFiles();

		const dgKey = this.resolveKey(request.credentials?.deepgramApiKey, 'DEEPGRAM_API_KEY');
		const groqKey = this.resolveKey(request.credentials?.groqApiKey, 'GROQ_API_KEY');
		const geminiKeys = this.resolveKeyList(request.credentials?.geminiApiKey, 'GEMINI_API_KEY');
		const openaiKey = this.resolveKey(request.credentials?.openaiApiKey, 'OPENAI_API_KEY');
		const assemblyKey = this.resolveKey(request.credentials?.assemblyaiApiKey, 'ASSEMBLYAI_API_KEY');
		const dynamicKeyterms = (request.keyterms ?? []).filter(Boolean).slice(0, 25);
		const dynamicContext = request.contextSummary?.trim() || undefined;

		const providersById: Record<string, () => Promise<string>> = {};
		if (geminiKeys.length > 0) {
			providersById['gemini'] = async () => {
				let lastGemErr: unknown;
				for (const gKey of geminiKeys) {
					try {
						return await this.transcribeWithGemini(request.audioBase64, request.mimeType, gKey, dynamicContext);
					} catch (e) {
						lastGemErr = e;
					}
				}
				throw lastGemErr instanceof Error ? lastGemErr : new Error('Gemini transcription failed');
			};
		}
		if (dgKey) {
			providersById['deepgram'] = () => this.transcribeWithDeepgram(request.audioBase64, request.mimeType, dgKey, dynamicKeyterms);
		}
		if (groqKey) {
			providersById['groq'] = () => this.transcribeWithWhisperEndpoint('https://api.groq.com/openai/v1/audio/transcriptions', 'whisper-large-v3-turbo', request.audioBase64, request.mimeType, groqKey, dynamicContext);
		}
		if (openaiKey) {
			providersById['openai'] = () => this.transcribeWithWhisperEndpoint('https://api.openai.com/v1/audio/transcriptions', 'whisper-1', request.audioBase64, request.mimeType, openaiKey, dynamicContext);
		}
		if (assemblyKey) {
			providersById['assemblyai'] = () => this.transcribeWithAssemblyAI(request.audioBase64, assemblyKey);
		}

		// Default priority for 'auto': multimodal semantic STT first (handles arbitrary technical/product terms with no static dictionary), then dynamic-hinted Deepgram/Whisper
		const defaultPriority = ['gemini', 'deepgram', 'groq', 'openai', 'assemblyai'];
		const orderedIds = request.provider === 'auto'
			? defaultPriority.filter(id => Boolean(providersById[id]))
			: [request.provider, ...defaultPriority.filter(id => id !== request.provider)].filter(id => Boolean(providersById[id]));

		if (orderedIds.length === 0) {
			throw new Error('No speech transcription API key configured (Gemini, Deepgram, Groq, AssemblyAI, or OpenAI).');
		}

		let lastError: unknown;
		for (const id of orderedIds) {
			try {
				const transcript = await providersById[id]();
				if (transcript.trim()) {
					return transcript;
				}
			} catch (err) {
				lastError = err;
				this.logService.warn(`[LumiMainService] STT ${id} failed, trying fallback:`, err);
			}
		}

		throw lastError instanceof Error ? lastError : new Error(String(lastError || 'Speech transcription failed.'));
	}

	private async transcribeWithDeepgram(audioBase64: string, mimeType: string, apiKey: string, dynamicKeyterms: readonly string[] = []): Promise<string> {
		const bytes = Buffer.from(audioBase64, 'base64');
		const contentType = (mimeType || 'audio/webm').split(';')[0];
		const keytermParams = dynamicKeyterms
			.map(term => term.trim())
			.filter(term => term.length >= 2 && term.length <= 48)
			.slice(0, 25)
			.map(term => `keyterm=${encodeURIComponent(term)}`)
			.join('&');
		const nova3Url = `https://api.deepgram.com/v1/listen?model=nova-3&smart_format=true&punctuate=true${keytermParams ? `&${keytermParams}` : ''}`;
		const endpoints = [
			nova3Url,
			'https://api.deepgram.com/v1/listen?model=nova-2&smart_format=true&punctuate=true',
		];

		let lastError: unknown;
		for (const url of endpoints) {
			const response = await fetch(url, {
				method: 'POST',
				headers: {
					'Authorization': `Token ${apiKey}`,
					'Content-Type': contentType,
				},
				body: bytes,
			});

			if (response.ok) {
				const data = await response.json() as {
					results?: { channels?: Array<{ alternatives?: Array<{ transcript?: string }> }> };
				};
				return (data.results?.channels?.[0]?.alternatives?.[0]?.transcript ?? '').trim();
			}
			const errText = await response.text().catch(() => `HTTP ${response.status}`);
			lastError = new Error(`Deepgram STT error (${response.status}): ${errText}`);
		}

		throw lastError instanceof Error ? lastError : new Error('Deepgram STT failed');
	}

	private async transcribeWithGemini(audioBase64: string, mimeType: string, apiKey: string, dynamicContext?: string): Promise<string> {
		const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-transcribe:generateContent?key=${encodeURIComponent(apiKey)}`;
		const cleanMime = (mimeType || 'audio/webm').split(';')[0].trim() || 'audio/webm';
		const contextClause = dynamicContext
			? ` Use these current workspace/file identifiers only when the spoken words clearly match them:\n${dynamicContext}`
			: '';
		const prompt = `Transcribe the spoken software developer request accurately verbatim across any programming language, algorithm, framework, architecture, or product domain.${contextClause} Output ONLY the transcript text with no quotes or commentary.`;

		const response = await fetch(url, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				contents: [{
					role: 'user',
					parts: [
						{ inlineData: { mimeType: cleanMime, data: audioBase64 } },
						{ text: prompt },
					],
				}],
				generationConfig: { temperature: 0 },
			}),
		});

		if (!response.ok) {
			const errText = await response.text().catch(() => `HTTP ${response.status}`);
			throw new Error(`Gemini transcription error (${response.status}): ${errText}`);
		}

		const data = await response.json() as Record<string, unknown>;
		const candidates = data['candidates'] as Array<Record<string, unknown>> | undefined;
		const content = candidates?.[0]?.['content'] as Record<string, unknown> | undefined;
		const parts = content?.['parts'] as Array<Record<string, unknown>> | undefined;
		return (parts ?? []).map(p => typeof p['text'] === 'string' ? p['text'] : '').join('').trim();
	}

	private async transcribeWithWhisperEndpoint(endpoint: string, model: string, audioBase64: string, mimeType: string, apiKey: string, dynamicContext?: string): Promise<string> {
		const bytes = Buffer.from(audioBase64, 'base64');
		const ext = mimeType.includes('wav') ? 'wav' : (mimeType.includes('mp3') || mimeType.includes('mpeg')) ? 'mp3' : 'webm';
		const formData = new FormData();
		formData.append('file', new Blob([bytes], { type: mimeType || 'audio/webm' }), `speech.${ext}`);
		formData.append('model', model);
		formData.append('prompt', dynamicContext
			? `Software developer speaking to an IDE coding companion. Live context: ${dynamicContext.slice(0, 400)}`
			: 'Software developer speaking to an IDE coding companion.');

		const response = await fetch(endpoint, {
			method: 'POST',
			headers: { 'Authorization': `Bearer ${apiKey}` },
			body: formData,
		});

		if (!response.ok) {
			const errText = await response.text().catch(() => `HTTP ${response.status}`);
			throw new Error(`Whisper (${model}) error (${response.status}): ${errText}`);
		}

		const data = await response.json() as Record<string, unknown>;
		return typeof data['text'] === 'string' ? data['text'].trim() : '';
	}

	private async transcribeWithAssemblyAI(audioBase64: string, apiKey: string): Promise<string> {
		const bytes = Buffer.from(audioBase64, 'base64');
		const uploadRes = await fetch('https://api.assemblyai.com/v2/upload', {
			method: 'POST',
			headers: {
				'Authorization': apiKey,
				'Content-Type': 'application/octet-stream',
			},
			body: bytes,
		});
		if (!uploadRes.ok) {
			throw new Error(`AssemblyAI upload failed (${uploadRes.status})`);
		}
		const uploadData = await uploadRes.json() as { upload_url: string };

		const transcriptRes = await fetch('https://api.assemblyai.com/v2/transcript', {
			method: 'POST',
			headers: {
				'Authorization': apiKey,
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({ audio_url: uploadData.upload_url }),
		});
		if (!transcriptRes.ok) {
			throw new Error(`AssemblyAI transcript request failed (${transcriptRes.status})`);
		}
		const { id } = await transcriptRes.json() as { id: string };

		for (let i = 0; i < 60; i++) {
			await new Promise(resolve => setTimeout(resolve, 400));
			const pollRes = await fetch(`https://api.assemblyai.com/v2/transcript/${id}`, {
				headers: { 'Authorization': apiKey },
			});
			const pollData = await pollRes.json() as { status: string; text?: string; error?: string };
			if (pollData.status === 'completed') {
				return (pollData.text ?? '').trim();
			}
			if (pollData.status === 'error') {
				throw new Error(pollData.error || 'AssemblyAI transcription failed');
			}
		}
		throw new Error('AssemblyAI transcription timed out');
	}

	// =========================================================================
	// Text-to-Speech (Deepgram Aura / ElevenLabs / macOS Native `say` Fallback)
	// =========================================================================

	async synthesizeSpeech(request: ILumiSynthesizeRequest): Promise<ILumiSynthesizeResult> {
		if (!request.prefetch) {
			await this.stopSpeech();
		}
		this.loadDotEnvFiles();

		const cleanText = request.text.trim();
		if (!cleanText || request.provider === 'off') {
			return {};
		}

		if (request.provider === 'deepgram') {
			const dgKey = this.resolveKey(request.credentials?.deepgramApiKey, 'DEEPGRAM_API_KEY');
			if (dgKey) {
				const voiceModel = request.credentials?.deepgramVoiceModel?.trim() || DEFAULT_DEEPGRAM_VOICE_MODEL;
				const response = await fetch(`https://api.deepgram.com/v1/speak?model=${encodeURIComponent(voiceModel)}`, {
					method: 'POST',
					headers: {
						'Authorization': `Token ${dgKey}`,
						'Content-Type': 'application/json',
					},
					body: JSON.stringify({ text: cleanText }),
				});
				if (response.ok) {
					const arrayBuffer = await response.arrayBuffer();
					return {
						audioBase64: Buffer.from(arrayBuffer).toString('base64'),
						mimeType: response.headers.get('content-type') || 'audio/mpeg',
					};
				}
				this.logService.warn('[LumiMainService] Deepgram Aura TTS failed, falling back to system speech:', response.status);
			}
		}

		const workerUrl = request.credentials?.lumiWorkerUrl?.trim().replace(/\/+$/, '');
		const elevenKey = this.resolveKey(request.credentials?.elevenlabsApiKey, 'ELEVENLABS_API_KEY');
		const voiceId = request.credentials?.elevenlabsVoiceId?.trim() || process.env['ELEVENLABS_VOICE_ID']?.trim() || DEFAULT_ELEVENLABS_VOICE_ID;

		if (request.provider === 'elevenlabs' && (elevenKey || workerUrl)) {
			const endpoint = workerUrl ? `${workerUrl}/tts` : `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}`;
			const headers: Record<string, string> = {
				'Content-Type': 'application/json',
				'Accept': 'audio/mpeg',
			};
			if (elevenKey) {
				headers['xi-api-key'] = elevenKey;
			}

			const response = await fetch(endpoint, {
				method: 'POST',
				headers,
				body: JSON.stringify({
					text: cleanText,
					model_id: 'eleven_flash_v2_5',
					voice_settings: { stability: 0.5, similarity_boost: 0.75 },
				}),
			});

			if (response.ok) {
				const arrayBuffer = await response.arrayBuffer();
				return {
					audioBase64: Buffer.from(arrayBuffer).toString('base64'),
					mimeType: 'audio/mpeg',
				};
			}
			this.logService.warn('[LumiMainService] ElevenLabs TTS failed, falling back to system speech:', response.status);
		}

		if (request.prefetch) {
			return {};
		}

		if (process.platform === 'darwin') {
			await this.speakWithMacOSSay(cleanText);
			return { spokenBySystem: true };
		}

		return {};
	}

	private speakWithMacOSSay(text: string): Promise<void> {
		return new Promise((resolve) => {
			try {
				const proc = spawn('/usr/bin/say', ['-r', '210', text], { stdio: 'ignore' });
				this.activeSpeechProcess = proc;
				proc.on('close', () => {
					if (this.activeSpeechProcess === proc) {
						this.activeSpeechProcess = undefined;
					}
					resolve();
				});
				proc.on('error', () => {
					if (this.activeSpeechProcess === proc) {
						this.activeSpeechProcess = undefined;
					}
					resolve();
				});
			} catch {
				resolve();
			}
		});
	}

	async stopSpeech(): Promise<void> {
		if (this.activeSpeechProcess) {
			try {
				this.activeSpeechProcess.kill('SIGTERM');
			} catch {
				// ignore
			}
			this.activeSpeechProcess = undefined;
		}
	}

	// =========================================================================
	// Safe Shell Execution for IDE Agent
	// =========================================================================

	async runCommand(request: ILumiCommandRequest): Promise<ILumiCommandResult> {
		const timeoutMs = Math.min(Math.max(request.timeoutMs ?? 20000, 1000), 60000);
		return new Promise((resolve) => {
			const shell = process.platform === 'win32' ? 'cmd.exe' : '/bin/zsh';
			const args = process.platform === 'win32' ? ['/c', request.command] : ['-lc', request.command];
			const child = spawn(shell, args, {
				cwd: request.cwd,
				env: process.env,
				stdio: ['ignore', 'pipe', 'pipe'],
			});

			let stdout = '';
			let stderr = '';
			let timedOut = false;
			const maxBytes = 64 * 1024;

			const timer = setTimeout(() => {
				timedOut = true;
				try {
					child.kill('SIGTERM');
				} catch {
					// ignore
				}
			}, timeoutMs);

			child.stdout.on('data', (chunk: Buffer) => {
				if (stdout.length < maxBytes) {
					stdout += chunk.toString('utf8');
				}
			});
			child.stderr.on('data', (chunk: Buffer) => {
				if (stderr.length < maxBytes) {
					stderr += chunk.toString('utf8');
				}
			});

			child.on('close', (code) => {
				clearTimeout(timer);
				resolve({
					exitCode: code ?? (timedOut ? 124 : 1),
					stdout: stdout.slice(0, maxBytes),
					stderr: stderr.slice(0, maxBytes),
					timedOut,
				});
			});

			child.on('error', (err) => {
				clearTimeout(timer);
				resolve({
					exitCode: 1,
					stdout,
					stderr: err.message,
					timedOut: false,
				});
			});
		});
	}

	override dispose(): void {
		for (const controller of this.activeStreams.values()) {
			controller.abort();
		}
		this.activeStreams.clear();
		void this.stopSpeech();
		super.dispose();
	}
}
