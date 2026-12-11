/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/lumi.css';
import { $, addDisposableListener, append, clearNode } from '../../../../base/browser/dom.js';
import { mainWindow } from '../../../../base/browser/window.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { basename } from '../../../../base/common/resources.js';
import { ICodeEditor } from '../../../../editor/browser/editorBrowser.js';
import { ICodeEditorService } from '../../../../editor/browser/services/codeEditorService.js';
import { ScrollType } from '../../../../editor/common/editorCommon.js';
import { IModelDeltaDecoration } from '../../../../editor/common/model.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { ILumiService } from '../common/lumiService.js';
import { LumiVoiceState, ILumiPointTarget } from '../common/lumiTypes.js';

const LUMI_ONBOARDED_KEY = 'lumi.hasCompletedOnboarding.v1';

const UI_TARGET_SELECTORS: Record<string, string> = {
	'explorer': '.activitybar .action-item a[aria-label*="Explorer"], #workbench\\.parts\\.sidebar',
	'search': '.activitybar .action-item a[aria-label*="Search"]',
	'source-control': '.activitybar .action-item a[aria-label*="Source Control"]',
	'debug': '.activitybar .action-item a[aria-label*="Run and Debug"]',
	'extensions': '.activitybar .action-item a[aria-label*="Extensions"]',
	'terminal': '#workbench\\.parts\\.panel',
	'lumi-panel': '#workbench\\.parts\\.auxiliarybar',
	'editor': '#workbench\\.parts\\.editor',
	'status-bar': '#workbench\\.parts\\.statusbar',
	'settings': '.activitybar .action-item a[aria-label*="Manage"]',
};

type NavigationMode = 'following' | 'navigating' | 'pointing';

export class LumiCursorOverlayController extends Disposable {

	private readonly rootEl: HTMLElement;
	private readonly anchorEl: HTMLElement;
	private readonly triangleWrapEl: HTMLElement;
	private readonly waveformWrapEl: HTMLElement;
	private readonly waveformBars: HTMLElement[] = [];
	private readonly spinnerWrapEl: HTMLElement;
	private readonly navBubbleEl: HTMLElement;
	private readonly responseBubbleEl: HTMLElement;
	private readonly targetRingEl: HTMLElement;

	private mouseX = 240;
	private mouseY = 180;
	private currentX = 275;
	private currentY = 205;
	private rotationDeg = -35;
	private flightScale = 1.0;

	private alwaysShowCursor: boolean;
	private voiceState: LumiVoiceState = 'idle';
	private audioPowerLevel = 0;
	private navMode: NavigationMode = 'following';
	private isReturningToCursor = false;
	private keepHighlight = false;
	private cursorAtFlightStart = { x: 240, y: 180 };

	private rafId: number | undefined;
	private flightTimer: number | undefined;
	private transientHideTimer: number | undefined;
	private bubbleStreamTimer: number | undefined;
	private responseStreamTimer: number | undefined;
	private holdTimer: number | undefined;
	private activeHighlightEditor: ICodeEditor | undefined;
	private activeHighlightIds: string[] = [];
	private highlightClearTimer: number | undefined;

	constructor(
		@ILumiService private readonly lumiService: ILumiService,
		@ICodeEditorService private readonly codeEditorService: ICodeEditorService,
		@IStorageService private readonly storageService: IStorageService,
	) {
		super();

		this.alwaysShowCursor = this.lumiService.getSettings().alwaysShowCursor;

		this.rootEl = $('div.lumi-overlay-root');
		this.anchorEl = append(this.rootEl, $('div.lumi-buddy-anchor'));

		this.triangleWrapEl = append(this.anchorEl, $('div.lumi-triangle-wrap'));
		const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
		svg.setAttribute('viewBox', '0 0 16 16');
		svg.setAttribute('class', 'lumi-triangle-svg');
		const polygon = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
		polygon.setAttribute('points', '8,2 14,13 2,13');
		svg.appendChild(polygon);
		this.triangleWrapEl.appendChild(svg);

		this.waveformWrapEl = append(this.anchorEl, $('div.lumi-waveform-wrap'));
		for (let i = 0; i < 5; i++) {
			this.waveformBars.push(append(this.waveformWrapEl, $('div.lumi-waveform-bar')));
		}

		this.spinnerWrapEl = append(this.anchorEl, $('div.lumi-spinner-wrap'));
		append(this.spinnerWrapEl, $('div.lumi-spinner-ring'));

		this.navBubbleEl = append(this.anchorEl, $('div.lumi-nav-bubble'));
		// Mount responseBubble directly inside rootEl (viewport-fixed) so it never shrinks to anchor width=0
		this.responseBubbleEl = append(this.rootEl, $('div.lumi-response-bubble'));
		this.targetRingEl = append(this.rootEl, $('div.lumi-target-ring'));

		mainWindow.document.body.appendChild(this.rootEl);

		this.mouseX = Math.round(mainWindow.innerWidth * 0.55);
		this.mouseY = Math.round(mainWindow.innerHeight * 0.45);
		this.currentX = this.mouseX + 35;
		this.currentY = this.mouseY + 25;

		this._register(addDisposableListener(mainWindow, 'mousemove', (e: MouseEvent) => {
			this.mouseX = e.clientX;
			this.mouseY = e.clientY;

			if (this.navMode === 'navigating' && this.isReturningToCursor) {
				const dist = Math.hypot(this.mouseX - this.cursorAtFlightStart.x, this.mouseY - this.cursorAtFlightStart.y);
				if (dist > 100) {
					this.finishNavigation();
				}
			}
		}));

		this._register(this.lumiService.onDidChangeVoiceState(state => {
			const prevState = this.voiceState;
			this.voiceState = state;
			this.syncVisualState();

			// When speech/walkthrough finishes and returns to idle, smoothly fly back if held
			if (prevState === 'responding' && state === 'idle' && this.keepHighlight) {
				this.keepHighlight = false;
				this.navBubbleEl.classList.remove('visible');
				this.clearCodeLineHighlight();
				this.hideTargetRing();
				this.flyBackToCursor();
			}
		}));

		this._register(this.lumiService.onDidChangeAudioLevel(level => {
			this.audioPowerLevel = level;
		}));

		this._register(this.lumiService.onDidChangeSettings(settings => {
			this.alwaysShowCursor = settings.alwaysShowCursor;
			this.syncVisibility();
		}));

		this._register(this.lumiService.onDidChangeResponseBubble(text => {
			if (text) {
				this.showResponseBubble(text);
			} else {
				this.hideResponseBubble();
			}
		}));

		this._register(this.lumiService.onDidRequestPoint(target => {
			void this.flyToTarget(target);
		}));

		this._register(this.lumiService.onDidRequestReplayIntro(() => {
			this.playOnboardingSequence();
		}));

		this.syncVisualState();
		this.syncVisibility();
		this.startRenderLoop();

		const hasOnboarded = this.storageService.getBoolean(LUMI_ONBOARDED_KEY, StorageScope.APPLICATION, false);
		if (!hasOnboarded) {
			this.storageService.store(LUMI_ONBOARDED_KEY, true, StorageScope.APPLICATION, StorageTarget.USER);
			setTimeout(() => this.playOnboardingSequence(), 1200);
		}
	}

	private startRenderLoop(): void {
		const tick = () => {
			if (this._store.isDisposed) {
				return;
			}

			if (this.navMode === 'following') {
				const targetX = this.mouseX + 35;
				const targetY = this.mouseY + 25;
				this.currentX += (targetX - this.currentX) * 0.28;
				this.currentY += (targetY - this.currentY) * 0.28;
			}

			this.anchorEl.style.transform = `translate3d(${this.currentX.toFixed(1)}px, ${this.currentY.toFixed(1)}px, 0)`;
			this.triangleWrapEl.style.transform = `rotate(${this.rotationDeg.toFixed(1)}deg) scale(${this.flightScale.toFixed(3)})`;

			if (this.responseBubbleEl.classList.contains('visible')) {
				this.repositionResponseBubble();
			}

			if (this.voiceState === 'listening') {
				this.updateWaveformBars();
			}

			this.rafId = mainWindow.requestAnimationFrame(tick);
		};
		this.rafId = mainWindow.requestAnimationFrame(tick);
	}

	private updateWaveformBars(): void {
		const profiles = [0.4, 0.7, 1.0, 0.7, 0.4];
		const now = performance.now() / 1000;
		const normalized = Math.max(this.audioPowerLevel - 0.008, 0);
		const eased = Math.pow(Math.min(normalized * 2.85, 1), 0.76);
		for (let i = 0; i < this.waveformBars.length; i++) {
			const phase = now * 3.6 + i * 0.35;
			const idlePulse = ((Math.sin(phase) + 1) / 2) * 1.5;
			const height = 3 + eased * 11 * profiles[i] + idlePulse;
			this.waveformBars[i].style.height = `${height.toFixed(1)}px`;
		}
	}

	private syncVisualState(): void {
		const showTriangle = this.voiceState === 'idle' || this.voiceState === 'responding' || this.navMode !== 'following';
		this.triangleWrapEl.style.opacity = showTriangle ? '1' : '0';
		this.waveformWrapEl.classList.toggle('visible', this.voiceState === 'listening' && this.navMode === 'following');
		this.spinnerWrapEl.classList.toggle('visible', this.voiceState === 'processing' && this.navMode === 'following');
		this.syncVisibility();
	}

	private syncVisibility(): void {
		if (this.transientHideTimer !== undefined) {
			mainWindow.clearTimeout(this.transientHideTimer);
			this.transientHideTimer = undefined;
		}

		const activeInteraction =
			this.voiceState !== 'idle' ||
			this.navMode !== 'following' ||
			this.navBubbleEl.classList.contains('visible') ||
			this.responseBubbleEl.classList.contains('visible');

		if (this.alwaysShowCursor || activeInteraction) {
			this.rootEl.classList.remove('hidden');
		} else {
			this.transientHideTimer = mainWindow.setTimeout(() => {
				if (!this.alwaysShowCursor && this.voiceState === 'idle' && this.navMode === 'following') {
					this.rootEl.classList.add('hidden');
				}
			}, 1100);
		}
	}

	private showResponseBubble(text: string): void {
		if (this.responseStreamTimer !== undefined) {
			mainWindow.clearTimeout(this.responseStreamTimer);
			this.responseStreamTimer = undefined;
		}
		const trimmed = text.trim();
		const maxChars = 300;
		let display = trimmed;
		if (display.length > maxChars) {
			const cut = display.lastIndexOf(' ', maxChars - 1);
			display = `${display.slice(0, cut > 120 ? cut : maxChars - 1).trim()}...`;
		}
		if (!display) {
			this.hideResponseBubble();
			return;
		}

		const prevText = this.responseBubbleEl.textContent ?? '';
		this.responseBubbleEl.classList.add('visible');
		this.syncVisibility();

		// If incremental SSE delta extends existing bubble text, append immediately without resetting
		if (prevText && display.startsWith(prevText) && display.length - prevText.length < 40) {
			this.responseBubbleEl.textContent = display;
			this.repositionResponseBubble();
			return;
		}

		// Otherwise stream word-by-word dynamically like live subtitles instead of a static dump
		const tokens = display.split(/(\s+)/);
		if (tokens.length <= 4) {
			this.responseBubbleEl.textContent = display;
			this.repositionResponseBubble();
			return;
		}

		this.responseBubbleEl.textContent = '';
		this.repositionResponseBubble();
		let idx = 0;
		const pump = () => {
			if (idx >= tokens.length) {
				this.responseStreamTimer = undefined;
				return;
			}
			// Append word + following whitespace together cleanly
			let chunk = tokens[idx++] ?? '';
			if (idx < tokens.length && /^\s+$/.test(tokens[idx])) {
				chunk += tokens[idx++];
			}
			this.responseBubbleEl.textContent = (this.responseBubbleEl.textContent ?? '') + chunk;
			this.repositionResponseBubble();
			this.responseStreamTimer = mainWindow.setTimeout(pump, 28);
		};
		pump();
	}

	private repositionResponseBubble(): void {
		const w = this.responseBubbleEl.offsetWidth || 260;
		const h = this.responseBubbleEl.offsetHeight || 56;
		const pad = 12;

		let left = this.currentX + 20;
		let top = this.currentY + 22;

		if (left + w > mainWindow.innerWidth - pad) {
			left = this.currentX - w - 18;
		}
		if (top + h > mainWindow.innerHeight - pad) {
			top = this.navBubbleEl.classList.contains('visible')
				? this.currentY - h - 42
				: this.currentY - h - 18;
		}
		if (top < pad) {
			top = this.currentY + 26;
		}

		left = Math.max(pad, Math.min(left, mainWindow.innerWidth - w - pad));
		top = Math.max(pad, Math.min(top, mainWindow.innerHeight - h - pad));

		this.responseBubbleEl.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0)`;
	}

	private hideResponseBubble(): void {
		if (this.responseStreamTimer !== undefined) {
			mainWindow.clearTimeout(this.responseStreamTimer);
			this.responseStreamTimer = undefined;
		}
		this.responseBubbleEl.classList.remove('visible');
		this.responseBubbleEl.textContent = '';
		this.syncVisibility();
	}

	private playOnboardingSequence(): void {
		this.rootEl.classList.remove('hidden');
		this.streamNavBubble("hey! i'm lumi", () => {
			this.holdTimer = mainWindow.setTimeout(() => {
				this.navBubbleEl.classList.remove('visible');
				this.holdTimer = mainWindow.setTimeout(() => {
					this.streamNavBubble('hold ctrl+option to talk, or cmd+l to chat', () => {
						this.holdTimer = mainWindow.setTimeout(() => {
							this.navBubbleEl.classList.remove('visible');
							this.syncVisibility();
						}, 4500);
					});
				}, 450);
			}, 2200);
		});
	}

	private streamNavBubble(phrase: string, onDone?: () => void): void {
		if (this.bubbleStreamTimer !== undefined) {
			mainWindow.clearTimeout(this.bubbleStreamTimer);
			this.bubbleStreamTimer = undefined;
		}
		this.navBubbleEl.textContent = '';
		this.navBubbleEl.classList.add('visible');

		let idx = 0;
		const step = () => {
			if (idx >= phrase.length) {
				onDone?.();
				return;
			}
			this.navBubbleEl.textContent = (this.navBubbleEl.textContent ?? '') + phrase[idx];
			idx++;
			const delay = 22 + Math.random() * 24;
			this.bubbleStreamTimer = mainWindow.setTimeout(step, delay);
		};
		step();
	}

	// =========================================================================
	// Target Resolution + Smooth Scroll + Blue Underlines + Bezier Flight
	// =========================================================================

	private async flyToTarget(target: ILumiPointTarget): Promise<void> {
		if (target.returnToCursor) {
			this.keepHighlight = false;
			this.navBubbleEl.classList.remove('visible');
			this.clearCodeLineHighlight();
			this.hideTargetRing();
			this.flyBackToCursor();
			return;
		}
		if (target.underlineOnly) {
			// The whiteboard is being drawn on: the lines it is about are shown, the cursor stays with the pen
			if (target.kind === 'code' && target.path) {
				await this.resolveTargetPosition(target);
			} else {
				this.clearCodeLineHighlight();
			}
			return;
		}
		const resolved = await this.resolveTargetPosition(target);
		if (!resolved) {
			return;
		}

		if (target.glide && this.navMode !== 'following') {
			// The pen moving on within one drawing: fly there, keep the label it already shows
			const glideX = Math.max(20, Math.min(resolved.x, mainWindow.innerWidth - 24));
			const glideY = Math.max(20, Math.min(resolved.y, mainWindow.innerHeight - 24));
			this.navMode = 'navigating';
			this.isReturningToCursor = false;
			this.keepHighlight = Boolean(target.keepHighlight);
			this.triangleWrapEl.classList.add('flying');
			this.animateBezierFlight(glideX, glideY, () => {
				if (this.navMode !== 'navigating') {
					return;
				}
				this.navMode = 'pointing';
				this.rotationDeg = -35;
				this.flightScale = 1.0;
				this.triangleWrapEl.classList.remove('flying');
			});
			return;
		}

		this.cancelNavigationTimers();
		this.rootEl.classList.remove('hidden');

		this.cursorAtFlightStart = { x: this.mouseX, y: this.mouseY };
		this.navMode = 'navigating';
		this.isReturningToCursor = false;
		this.keepHighlight = Boolean(target.keepHighlight);
		this.triangleWrapEl.classList.add('flying');
		this.syncVisualState();

		const destX = Math.max(20, Math.min(resolved.x, mainWindow.innerWidth - 24));
		const destY = Math.max(20, Math.min(resolved.y, mainWindow.innerHeight - 24));

		this.animateBezierFlight(destX, destY, () => {
			if (this.navMode !== 'navigating') {
				return;
			}
			this.navMode = 'pointing';
			this.rotationDeg = -35;
			this.flightScale = 1.0;
			this.triangleWrapEl.classList.remove('flying');

			if (resolved.rect && target.kind !== 'code' && target.kind !== 'graphic') {
				this.showTargetRing(resolved.rect);
			} else {
				this.hideTargetRing();
			}

			if (target.noBubble) {
				this.navBubbleEl.classList.remove('visible');
				return;
			}
			const bubbleText = target.bubbleText || target.label || 'right here!';
			this.streamNavBubble(bubbleText, () => {
				if (this.keepHighlight) {
					return;
				}
				this.holdTimer = mainWindow.setTimeout(() => {
					if (this.navMode !== 'pointing') {
						return;
					}
					this.navBubbleEl.classList.remove('visible');
					this.hideTargetRing();
					this.holdTimer = mainWindow.setTimeout(() => {
						this.flyBackToCursor();
					}, 350);
				}, 4000);
			});
		});
	}

	private flyBackToCursor(): void {
		this.navMode = 'navigating';
		this.isReturningToCursor = true;
		this.keepHighlight = false;
		this.triangleWrapEl.classList.add('flying');

		const returnX = this.mouseX + 35;
		const returnY = this.mouseY + 25;
		this.animateBezierFlight(returnX, returnY, () => {
			this.finishNavigation();
		});
	}

	private animateBezierFlight(destX: number, destY: number, onComplete: () => void): void {
		if (this.flightTimer !== undefined) {
			mainWindow.cancelAnimationFrame(this.flightTimer);
			this.flightTimer = undefined;
		}

		const startX = this.currentX;
		const startY = this.currentY;
		const dx = destX - startX;
		const dy = destY - startY;
		const distance = Math.hypot(dx, dy);

		const durationMs = Math.min(Math.max((distance / 900) * 1000, 400), 950);
		const midX = (startX + destX) / 2;
		const midY = (startY + destY) / 2;
		const arcHeight = Math.min(distance * 0.2, 75);
		const controlX = midX;
		const controlY = midY - arcHeight;

		const startedAt = performance.now();

		const frame = () => {
			const elapsed = performance.now() - startedAt;
			const linearProgress = Math.min(1, elapsed / durationMs);

			if (linearProgress >= 1) {
				this.currentX = destX;
				this.currentY = destY;
				this.flightScale = 1.0;
				this.flightTimer = undefined;
				onComplete();
				return;
			}

			const t = linearProgress * linearProgress * (3 - 2 * linearProgress);
			const oneMinusT = 1 - t;

			this.currentX = oneMinusT * oneMinusT * startX + 2 * oneMinusT * t * controlX + t * t * destX;
			this.currentY = oneMinusT * oneMinusT * startY + 2 * oneMinusT * t * controlY + t * t * destY;

			const tangentX = 2 * oneMinusT * (controlX - startX) + 2 * t * (destX - controlX);
			const tangentY = 2 * oneMinusT * (controlY - startY) + 2 * t * (destY - controlY);
			this.rotationDeg = Math.atan2(tangentY, tangentX) * (180 / Math.PI) + 90;

			this.flightScale = 1.0 + Math.sin(linearProgress * Math.PI) * 0.28;

			this.flightTimer = mainWindow.requestAnimationFrame(frame);
		};

		this.flightTimer = mainWindow.requestAnimationFrame(frame);
	}

	private async resolveTargetPosition(target: ILumiPointTarget): Promise<{ x: number; y: number; rect?: DOMRect } | undefined> {
		if (target.kind === 'code' && target.path) {
			const startLine = Math.max(1, target.line ?? 1);
			const endLine = Math.max(startLine, target.endLine ?? startLine);

			await this.lumiService.openFile(target.path, startLine, target.column ?? 1);
			await new Promise(resolve => mainWindow.setTimeout(resolve, 40));

			const editor = this.findMatchingCodeEditor(target.path) ?? this.codeEditorService.getActiveCodeEditor();
			if (editor) {
				// A focused block (a function or loop) is underlined in full. A long document section stays on its lead lines.
				const span = endLine - startLine + 1;
				const focusEndLine = span <= 24 ? endLine : Math.min(endLine, startLine + 6);
				const highlightEndLine = span <= 40 ? endLine : Math.min(endLine, startLine + 10);
				editor.revealLinesInCenter(startLine, focusEndLine, ScrollType.Smooth);
				this.highlightCodeRange(editor, startLine, highlightEndLine, Boolean(target.keepHighlight));

				await new Promise(resolve => mainWindow.setTimeout(resolve, 260));

				const visiblePos = editor.getScrolledVisiblePosition({ lineNumber: startLine, column: target.column ?? 1 });
				const editorNode = editor.getDomNode();
				if (visiblePos && editorNode) {
					const bounds = editorNode.getBoundingClientRect();
					return {
						x: bounds.left + Math.max(48, visiblePos.left + 12),
						y: bounds.top + visiblePos.top + visiblePos.height / 2,
					};
				}
			}
		}

		if (target.kind === 'ui' && target.uiTarget) {
			const selector = UI_TARGET_SELECTORS[target.uiTarget.toLowerCase()];
			let el: Element | null = selector ? mainWindow.document.querySelector(selector) : null;
			if (!el) {
				const safeLabel = target.uiTarget.replace(/"/g, '');
				el = mainWindow.document.querySelector(`[aria-label*="${safeLabel}" i]`);
			}
			if (el) {
				const rect = el.getBoundingClientRect();
				if (rect.width > 0 && rect.height > 0) {
					return {
						x: rect.left + Math.min(rect.width * 0.5, 42),
						y: rect.top + Math.min(rect.height * 0.5, 28),
						rect,
					};
				}
			}
		}

		if (target.kind === 'graphic') {
			const stageEl = mainWindow.document.querySelector('.lumi-gfx-stage') as HTMLElement | null;
			if (!stageEl) {
				return undefined;
			}
			const stageRect = stageEl.getBoundingClientRect();
			if (stageRect.width <= 0 || stageRect.height <= 0) {
				return undefined;
			}
			if (target.graphicBeatIndex !== undefined) {
				const anchorEl = stageEl.querySelector(`.lumi-gfx-beat-anchor[data-beat-index="${target.graphicBeatIndex}"]`);
				if (anchorEl) {
					const aRect = anchorEl.getBoundingClientRect();
					if (aRect.left > 0 && aRect.top > 0) {
						const x = aRect.left + aRect.width * 0.5;
						const y = aRect.top + aRect.height * 0.5;
						return { x, y, rect: new DOMRect(x - 16, y - 12, 32, 24) };
					}
				}
			}
			const svgEl = stageEl.querySelector('svg.lumi-gfx-svg') as SVGSVGElement | null;
			const vbW = svgEl?.viewBox?.baseVal?.width || target.screenshotWidth || 640;
			const vbH = svgEl?.viewBox?.baseVal?.height || target.screenshotHeight || 460;
			const gx = Math.max(0, Math.min(vbW, target.graphicX ?? vbW * 0.5));
			const gy = Math.max(0, Math.min(vbH, target.graphicY ?? vbH * 0.5));
			const x = stageRect.left + (gx / vbW) * stageRect.width;
			const y = stageRect.top + (gy / vbH) * stageRect.height;
			return {
				x,
				y,
				rect: new DOMRect(x - 16, y - 12, 32, 24),
			};
		}

		if (target.kind === 'screen' && target.x !== undefined && target.y !== undefined) {
			const scaleX = target.screenshotWidth ? mainWindow.innerWidth / target.screenshotWidth : 1 / mainWindow.devicePixelRatio;
			const scaleY = target.screenshotHeight ? mainWindow.innerHeight / target.screenshotHeight : 1 / mainWindow.devicePixelRatio;
			const x = target.x * scaleX;
			const y = target.y * scaleY;
			return {
				x,
				y,
				rect: new DOMRect(x - 18, y - 14, 36, 28),
			};
		}

		return undefined;
	}

	private findMatchingCodeEditor(pathStr: string): ICodeEditor | undefined {
		const normalized = pathStr.replace(/^\/+/, '');
		for (const editor of this.codeEditorService.listCodeEditors()) {
			const uri = editor.getModel()?.uri;
			if (uri && (uri.path.endsWith(normalized) || basename(uri) === normalized)) {
				return editor;
			}
		}
		return undefined;
	}

	private highlightCodeRange(editor: ICodeEditor, startLine: number, endLine: number, persistent: boolean): void {
		this.clearCodeLineHighlight();
		const model = editor.getModel();
		if (!model) {
			return;
		}

		const clampedEnd = Math.min(model.getLineCount(), Math.max(startLine, endLine));
		const decorations: IModelDeltaDecoration[] = [];

		for (let lineNum = startLine; lineNum <= clampedEnd; lineNum++) {
			const content = model.getLineContent(lineNum);
			const firstNonWs = content.search(/\S/);
			const maxCol = model.getLineMaxColumn(lineNum);

			decorations.push({
				range: { startLineNumber: lineNum, startColumn: 1, endLineNumber: lineNum, endColumn: 1 },
				options: {
					description: 'lumi-pointed-line',
					isWholeLine: true,
					className: 'lumi-pointed-line',
				},
			});

			if (firstNonWs !== -1 && maxCol > firstNonWs + 1) {
				decorations.push({
					range: {
						startLineNumber: lineNum,
						startColumn: firstNonWs + 1,
						endLineNumber: lineNum,
						endColumn: maxCol,
					},
					options: {
						description: 'lumi-pointed-underline',
						inlineClassName: 'lumi-pointed-underline',
					},
				});
			}
		}

		this.activeHighlightEditor = editor;
		this.activeHighlightIds = editor.deltaDecorations([], decorations);

		if (!persistent) {
			this.highlightClearTimer = mainWindow.setTimeout(() => {
				this.clearCodeLineHighlight();
			}, 6000);
		}
	}

	private clearCodeLineHighlight(): void {
		if (this.highlightClearTimer !== undefined) {
			mainWindow.clearTimeout(this.highlightClearTimer);
			this.highlightClearTimer = undefined;
		}
		if (this.activeHighlightEditor && this.activeHighlightIds.length > 0) {
			try {
				this.activeHighlightEditor.deltaDecorations(this.activeHighlightIds, []);
			} catch {
				// ignore if editor disposed
			}
		}
		this.activeHighlightEditor = undefined;
		this.activeHighlightIds = [];
	}

	private showTargetRing(rect: DOMRect): void {
		this.targetRingEl.style.left = `${Math.max(2, rect.left - 3)}px`;
		this.targetRingEl.style.top = `${Math.max(2, rect.top - 3)}px`;
		this.targetRingEl.style.width = `${Math.max(16, rect.width + 6)}px`;
		this.targetRingEl.style.height = `${Math.max(16, rect.height + 6)}px`;
		this.targetRingEl.classList.add('visible');
	}

	private hideTargetRing(): void {
		this.targetRingEl.classList.remove('visible');
	}

	private cancelNavigationTimers(): void {
		if (this.flightTimer !== undefined) {
			mainWindow.cancelAnimationFrame(this.flightTimer);
			this.flightTimer = undefined;
		}
		if (this.bubbleStreamTimer !== undefined) {
			mainWindow.clearTimeout(this.bubbleStreamTimer);
			this.bubbleStreamTimer = undefined;
		}
		if (this.holdTimer !== undefined) {
			mainWindow.clearTimeout(this.holdTimer);
			this.holdTimer = undefined;
		}
	}

	private finishNavigation(): void {
		this.cancelNavigationTimers();
		this.navMode = 'following';
		this.isReturningToCursor = false;
		this.keepHighlight = false;
		this.rotationDeg = -35;
		this.flightScale = 1.0;
		this.triangleWrapEl.classList.remove('flying');
		this.navBubbleEl.classList.remove('visible');
		this.hideTargetRing();
		this.syncVisualState();
	}

	override dispose(): void {
		if (this.rafId !== undefined) {
			mainWindow.cancelAnimationFrame(this.rafId);
			this.rafId = undefined;
		}
		this.cancelNavigationTimers();
		this.clearCodeLineHighlight();
		if (this.transientHideTimer !== undefined) {
			mainWindow.clearTimeout(this.transientHideTimer);
		}
		clearNode(this.rootEl);
		this.rootEl.remove();
		super.dispose();
	}
}
