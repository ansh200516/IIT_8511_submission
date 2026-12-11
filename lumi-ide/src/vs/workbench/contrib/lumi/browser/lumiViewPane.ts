/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/lumi.css';
import { $, addDisposableListener, append, clearNode } from '../../../../base/browser/dom.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { IContextMenuService } from '../../../../platform/contextview/browser/contextView.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IKeybindingService } from '../../../../platform/keybinding/common/keybinding.js';
import { IOpenerService } from '../../../../platform/opener/common/opener.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { IViewPaneOptions, ViewPane } from '../../../browser/parts/views/viewPane.js';
import { IViewDescriptorService } from '../../../common/views.js';
import { LumiSecretKeyName, ILumiService } from '../common/lumiService.js';
import { LUMI_MODEL_OPTIONS, LumiAssistantMode } from '../common/lumiTypes.js';

export class LumiViewPane extends ViewPane {
	static readonly ID = 'workbench.view.lumi.chat';

	private panelEl!: HTMLElement;
	private statusDotEl!: HTMLElement;
	private stateLabelEl!: HTMLElement;
	private cursorToggleBtn!: HTMLButtonElement;
	private settingsBtn!: HTMLButtonElement;
	private settingsDrawerEl!: HTMLElement;
	private micBtn!: HTMLButtonElement;
	private modeSelectEl: HTMLSelectElement | undefined;
	private modelSelectEl: HTMLSelectElement | undefined;

	private settingsOpen = false;

	constructor(
		options: IViewPaneOptions,
		@ILumiService private readonly lumiService: ILumiService,
		@IKeybindingService keybindingService: IKeybindingService,
		@IContextMenuService contextMenuService: IContextMenuService,
		@IConfigurationService configurationService: IConfigurationService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IViewDescriptorService viewDescriptorService: IViewDescriptorService,
		@IInstantiationService instantiationService: IInstantiationService,
		@IOpenerService openerService: IOpenerService,
		@IThemeService themeService: IThemeService,
		@IHoverService hoverService: IHoverService,
	) {
		super(options, keybindingService, contextMenuService, configurationService, contextKeyService, viewDescriptorService, instantiationService, openerService, themeService, hoverService);
	}

	protected override renderBody(container: HTMLElement): void {
		super.renderBody(container);

		this.panelEl = append(container, $('div.lumi-panel'));
		this.renderLumiHeader();
		this.settingsDrawerEl = append(this.panelEl, $('div.lumi-settings-drawer.hidden'));

		this._register(this.lumiService.onDidChangeVoiceState(() => {
			this.syncVoiceUi();
		}));
		this._register(this.lumiService.onDidChangeSettings(() => {
			this.syncSettingsUi();
		}));

		this.syncVoiceUi();
		this.syncSettingsUi();
	}

	openSettings(): void {
		this.settingsOpen = true;
		this.settingsBtn.classList.toggle('active', true);
		this.settingsDrawerEl.classList.remove('hidden');
		void this.renderSettingsDrawer();
	}

	private renderLumiHeader(): void {
		const header = append(this.panelEl, $('div.lumi-panel-header'));

		const brandRow = append(header, $('div.lumi-brand-row'));
		this.statusDotEl = append(brandRow, $('div.lumi-status-dot'));
		const title = append(brandRow, $('span.lumi-brand-title'));
		title.textContent = 'Lumi';
		this.stateLabelEl = append(brandRow, $('span.lumi-state-label'));
		this.stateLabelEl.textContent = 'Ready · ⌃⌥ Talk';

		const actions = append(header, $('div.lumi-header-actions'));

		this.cursorToggleBtn = append(actions, $('button.lumi-icon-btn')) as HTMLButtonElement;
		this.cursorToggleBtn.title = 'Always Show Lumi Cursor';
		append(this.cursorToggleBtn, $(`span${ThemeIcon.asCSSSelector(Codicon.eye)}`));
		this._register(addDisposableListener(this.cursorToggleBtn, 'click', () => {
			const current = this.lumiService.getSettings().alwaysShowCursor;
			this.lumiService.updateSettings({ alwaysShowCursor: !current });
		}));

		const introBtn = append(actions, $('button.lumi-icon-btn')) as HTMLButtonElement;
		introBtn.title = 'Replay Lumi Intro';
		append(introBtn, $(`span${ThemeIcon.asCSSSelector(Codicon.sparkle)}`));
		this._register(addDisposableListener(introBtn, 'click', () => {
			this.lumiService.replayIntro();
		}));

		this.settingsBtn = append(actions, $('button.lumi-icon-btn')) as HTMLButtonElement;
		this.settingsBtn.title = 'Lumi Settings & API Keys';
		append(this.settingsBtn, $(`span${ThemeIcon.asCSSSelector(Codicon.settingsGear)}`));
		this._register(addDisposableListener(this.settingsBtn, 'click', () => {
			this.settingsOpen = !this.settingsOpen;
			this.settingsBtn.classList.toggle('active', this.settingsOpen);
			this.settingsDrawerEl.classList.toggle('hidden', !this.settingsOpen);
			if (this.settingsOpen) {
				void this.renderSettingsDrawer();
			}
		}));

		this.micBtn = append(actions, $('button.lumi-mic-btn')) as HTMLButtonElement;
		append(this.micBtn, $(`span${ThemeIcon.asCSSSelector(Codicon.mic)}`));
		const micLabel = append(this.micBtn, $('span'));
		micLabel.textContent = 'Talk';
		this.micBtn.title = 'Talk to Lumi (or hold Control+Option)';
		this._register(addDisposableListener(this.micBtn, 'click', () => {
			void this.lumiService.toggleVoiceCapture();
		}));
	}

	private async renderSettingsDrawer(): Promise<void> {
		clearNode(this.settingsDrawerEl);

		const settings = this.lumiService.getSettings();
		const [envStatus, secretStatus] = await Promise.all([
			this.lumiService.getEnvKeyStatus(),
			this.lumiService.getSecretKeyStatus(),
		]);

		const behaviorTitle = append(this.settingsDrawerEl, $('div.lumi-settings-section-title'));
		behaviorTitle.textContent = 'Lumi Companion Behavior';

		const addCheckboxRow = (labelText: string, checked: boolean, onChange: (val: boolean) => void) => {
			const row = append(this.settingsDrawerEl, $('label.lumi-settings-row'));
			const span = append(row, $('span'));
			span.textContent = labelText;
			const input = append(row, $('input')) as HTMLInputElement;
			input.type = 'checkbox';
			input.checked = checked;
			this._register(addDisposableListener(input, 'change', () => onChange(input.checked)));
		};

		addCheckboxRow('Always show blue cursor', settings.alwaysShowCursor, val => this.lumiService.updateSettings({ alwaysShowCursor: val }));
		addCheckboxRow('Speak replies aloud', settings.autoSpeak, val => this.lumiService.updateSettings({ autoSpeak: val }));
		addCheckboxRow('Attach screenshot on voice', settings.attachScreenshotOnVoice, val => this.lumiService.updateSettings({ attachScreenshotOnVoice: val }));

		const modeRow = append(this.settingsDrawerEl, $('div.lumi-settings-row'));
		const modeLabel = append(modeRow, $('span'));
		modeLabel.textContent = 'Mode';
		this.modeSelectEl = append(modeRow, $('select.lumi-select')) as HTMLSelectElement;
		for (const opt of [
			{ value: 'agent', label: 'Agent' },
			{ value: 'ask', label: 'Explain' },
		]) {
			const o = append(this.modeSelectEl, $('option')) as HTMLOptionElement;
			o.value = opt.value;
			o.textContent = opt.label;
			o.selected = settings.mode === opt.value;
		}
		this._register(addDisposableListener(this.modeSelectEl, 'change', () => {
			this.lumiService.updateSettings({ mode: this.modeSelectEl!.value as LumiAssistantMode });
		}));

		const modelRow = append(this.settingsDrawerEl, $('div.lumi-settings-row'));
		const modelLabel = append(modelRow, $('span'));
		modelLabel.textContent = 'Model';
		this.modelSelectEl = append(modelRow, $('select.lumi-select')) as HTMLSelectElement;
		for (const opt of LUMI_MODEL_OPTIONS) {
			const o = append(this.modelSelectEl, $('option')) as HTMLOptionElement;
			o.value = `${opt.provider}::${opt.model}`;
			o.textContent = opt.label;
			o.selected = settings.provider === opt.provider && settings.model === opt.model;
		}
		this._register(addDisposableListener(this.modelSelectEl, 'change', () => {
			const [provider, model] = this.modelSelectEl!.value.split('::');
			const match = LUMI_MODEL_OPTIONS.find(m => m.provider === provider && m.model === model);
			if (match) {
				this.lumiService.updateSettings({ provider: match.provider, model: match.model });
			}
		}));

		const voiceTitle = append(this.settingsDrawerEl, $('div.lumi-settings-section-title'));
		voiceTitle.textContent = 'Voice & Speech';

		const sttRow = append(this.settingsDrawerEl, $('div.lumi-settings-row'));
		const sttLabel = append(sttRow, $('span'));
		sttLabel.textContent = 'Speech-to-Text';
		const sttSelect = append(sttRow, $('select.lumi-select')) as HTMLSelectElement;
		for (const opt of [
			{ value: 'auto', label: 'Auto (Context-Aware Audio -> Fallback)' },
			{ value: 'gemini', label: 'Gemini Transcribe (Context-Aware Audio)' },
			{ value: 'deepgram', label: 'Deepgram Nova-3 (Dynamic Repo Context)' },
			{ value: 'groq', label: 'Groq Whisper Large v3 Turbo (Free)' },
			{ value: 'assemblyai', label: 'AssemblyAI' },
			{ value: 'openai', label: 'OpenAI Whisper' },
		]) {
			const o = append(sttSelect, $('option')) as HTMLOptionElement;
			o.value = opt.value;
			o.textContent = opt.label;
			o.selected = settings.sttProvider === opt.value;
		}
		this._register(addDisposableListener(sttSelect, 'change', () => {
			this.lumiService.updateSettings({ sttProvider: sttSelect.value as typeof settings.sttProvider });
		}));

		const ttsRow = append(this.settingsDrawerEl, $('div.lumi-settings-row'));
		const ttsLabel = append(ttsRow, $('span'));
		ttsLabel.textContent = 'Text-to-Speech';
		const ttsSelect = append(ttsRow, $('select.lumi-select')) as HTMLSelectElement;
		for (const opt of [
			{ value: 'deepgram', label: 'Deepgram Aura (Neural)' },
			{ value: 'system', label: 'System Voice (macOS)' },
			{ value: 'elevenlabs', label: 'ElevenLabs' },
			{ value: 'off', label: 'Off' },
		]) {
			const o = append(ttsSelect, $('option')) as HTMLOptionElement;
			o.value = opt.value;
			o.textContent = opt.label;
			o.selected = settings.ttsProvider === opt.value;
		}
		this._register(addDisposableListener(ttsSelect, 'change', () => {
			this.lumiService.updateSettings({ ttsProvider: ttsSelect.value as typeof settings.ttsProvider });
		}));

		const keysTitle = append(this.settingsDrawerEl, $('div.lumi-settings-section-title'));
		keysTitle.textContent = 'API Keys & Proxy (Stored in Secret Storage)';

		const keyFields: Array<{ key: LumiSecretKeyName; label: string; envReady?: boolean; placeholder: string }> = [
			{ key: 'groqApiKey', label: 'Groq API Key (Free LPU · 30 RPM)', envReady: envStatus.groq, placeholder: 'gsk_...' },
			{ key: 'openrouterApiKey', label: 'OpenRouter API Key (:free pool)', envReady: envStatus.openrouter, placeholder: 'sk-or-v1-...' },
			{ key: 'geminiApiKey', label: 'Gemini API Key (Free Flash-Lite)', envReady: envStatus.gemini, placeholder: 'AIza... / AQ...' },
			{ key: 'cerebrasApiKey', label: 'Cerebras API Key (Free ~1M tok/day)', envReady: envStatus.cerebras, placeholder: 'csk-...' },
			{ key: 'sambanovaApiKey', label: 'SambaNova API Key (Free RDU)', envReady: envStatus.sambanova, placeholder: 'Free API key...' },
			{ key: 'nvidiaApiKey', label: 'NVIDIA NIM API Key (Free Catalog)', envReady: envStatus.nvidia, placeholder: 'nvapi-...' },
			{ key: 'mistralApiKey', label: 'Mistral API Key (Free Experiment)', envReady: envStatus.mistral, placeholder: 'Mistral API key...' },
			{ key: 'huggingfaceApiKey', label: 'Hugging Face Token (Router)', envReady: envStatus.huggingface, placeholder: 'hf_...' },
			{ key: 'cohereApiKey', label: 'Cohere Trial Key (1k/mo free)', envReady: envStatus.cohere, placeholder: 'Cohere key...' },
			{ key: 'cloudflareApiKey', label: 'Cloudflare Workers AI Key', envReady: envStatus.cloudflare, placeholder: 'CF API token...' },
			{ key: 'cloudflareAccountId', label: 'Cloudflare Account ID', envReady: envStatus.cloudflare, placeholder: 'Account ID...' },
			{ key: 'pollinationsApiKey', label: 'Pollinations Key (Keyless fallback active)', envReady: envStatus.pollinations, placeholder: 'Optional API key...' },
			{ key: 'deepgramApiKey', label: 'Deepgram API Key (STT/TTS)', envReady: envStatus.deepgram, placeholder: 'From .env or paste key...' },
			{ key: 'deepgramVoiceModel', label: 'Deepgram Aura Voice', placeholder: 'aura-asteria-en (or aura-2-thalia-en)' },
			{ key: 'anthropicApiKey', label: 'Anthropic API Key', envReady: envStatus.anthropic, placeholder: 'sk-ant-...' },
			{ key: 'openaiApiKey', label: 'OpenAI API Key', envReady: envStatus.openai, placeholder: 'sk-...' },
			{ key: 'assemblyaiApiKey', label: 'AssemblyAI Key', envReady: envStatus.assemblyai, placeholder: 'Optional STT key' },
			{ key: 'elevenlabsApiKey', label: 'ElevenLabs Key', envReady: envStatus.elevenlabs, placeholder: 'Optional TTS key' },
			{ key: 'elevenlabsVoiceId', label: 'ElevenLabs Voice ID', envReady: Boolean(envStatus.elevenLabsVoiceId), placeholder: '21m00Tcm4TlvDq8ikWAM' },
			{ key: 'lumiWorkerUrl', label: 'Lumi Worker Proxy URL', placeholder: 'https://your-worker.workers.dev' },
		];

		for (const field of keyFields) {
			const wrap = append(this.settingsDrawerEl, $('div.lumi-settings-input-row'));
			const label = append(wrap, $('label'));
			const left = append(label, $('span'));
			left.textContent = field.label;
			const status = append(label, $('span'));
			if (secretStatus[field.key]) {
				status.textContent = 'Saved ✓';
				status.style.color = '#34D399';
			} else if (field.envReady) {
				status.textContent = 'Env ready ✓';
				status.style.color = '#60A5FA';
			} else {
				status.textContent = 'Not set';
			}

			const group = append(wrap, $('div.lumi-input-group'));
			const input = append(group, $('input.lumi-text-input')) as HTMLInputElement;
			input.type = field.key === 'lumiWorkerUrl' || field.key === 'elevenlabsVoiceId' || field.key === 'deepgramVoiceModel' || field.key === 'cloudflareAccountId' ? 'text' : 'password';
			input.placeholder = field.placeholder;

			const saveBtn = append(group, $('button.lumi-btn-secondary')) as HTMLButtonElement;
			saveBtn.textContent = 'Save';
			this._register(addDisposableListener(saveBtn, 'click', async () => {
				await this.lumiService.setSecretKey(field.key, input.value);
				input.value = '';
				await this.renderSettingsDrawer();
			}));
		}
	}

	private syncVoiceUi(): void {
		if (!this.statusDotEl || !this.stateLabelEl || !this.micBtn) {
			return;
		}
		const state = this.lumiService.getVoiceState();
		this.statusDotEl.className = `lumi-status-dot ${state}`;
		this.micBtn.classList.toggle('listening', state === 'listening');

		switch (state) {
			case 'listening':
				this.stateLabelEl.textContent = 'Listening...';
				break;
			case 'processing':
				this.stateLabelEl.textContent = 'Thinking...';
				break;
			case 'responding':
				this.stateLabelEl.textContent = 'Speaking...';
				break;
			default:
				this.stateLabelEl.textContent = 'Ready · ⌃⌥ Talk';
				break;
		}
	}

	private syncSettingsUi(): void {
		const s = this.lumiService.getSettings();
		if (this.cursorToggleBtn) {
			this.cursorToggleBtn.classList.toggle('active', s.alwaysShowCursor);
		}
		if (this.modeSelectEl) {
			this.modeSelectEl.value = s.mode;
		}
		if (this.modelSelectEl) {
			this.modelSelectEl.value = `${s.provider}::${s.model}`;
		}
	}

	protected override layoutBody(height: number, width: number): void {
		super.layoutBody(height, width);
		if (this.panelEl) {
			this.panelEl.style.height = `${height}px`;
			this.panelEl.style.width = `${width}px`;
		}
	}
}
