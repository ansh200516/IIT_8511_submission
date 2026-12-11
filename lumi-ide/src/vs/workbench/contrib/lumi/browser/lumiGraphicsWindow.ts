/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, addDisposableListener } from '../../../../base/browser/dom.js';
import { mainWindow } from '../../../../base/browser/window.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { IWorkbenchLayoutService } from '../../../services/layout/browser/layoutService.js';
import { ILumiBoardRect, getLumiMarkBounds } from '../common/lumiBoardComposer.js';
import { naturalMarkTiming } from '../common/lumiBoardPacer.js';
import { ILumiService } from '../common/lumiService.js';
import { ILumiGraphicBeat, ILumiGraphicCommand, ILumiGraphicMark, ILumiGraphicScene } from '../common/lumiTypes.js';
import { LumiGraphicsCanvasRenderer, LumiGraphicsSfx } from './lumiGraphicsEngine.js';

/**
 * Floating warm-paper macOS-style whiteboard window for Lumi Real-Time Graphics.
 *
 * The service decides what is drawn and when (it paces the pen to the voice); this window
 * paints each mark the moment it is released, keeps the part being drawn in view, moves
 * Lumi's cursor along with the pen and plays the quiet sound of drawing.
 */
export class LumiGraphicsWindowController extends Disposable {

	private readonly windowEl: HTMLElement;
	private readonly titleBarEl: HTMLElement;
	private readonly titleLabelEl: HTMLElement;
	private readonly stepBadgeEl: HTMLElement;
	private readonly sfxBtn: HTMLButtonElement;
	private readonly zoomLabelEl: HTMLElement;
	private readonly boardEl: HTMLElement;
	private readonly viewportEl: HTMLElement;
	private readonly stageEl: HTMLElement;
	private readonly thinkingEl: HTMLElement;
	private readonly thinkingTextEl: HTMLElement;
	private readonly captionBarEl: HTMLElement;
	private readonly captionTextEl: HTMLElement;

	private readonly sfx = this._register(new LumiGraphicsSfx());
	private readonly pointTimers = this._register(new DisposableStore());

	private renderer: LumiGraphicsCanvasRenderer | undefined;
	private currentScene: ILumiGraphicScene | undefined;
	/** The beats told so far, so the board can be replayed before the explanation has finished. */
	private toldBeats: ILumiGraphicBeat[] = [];
	private currentBeat: ILumiGraphicBeat | undefined;
	private pointedThisBeat = false;
	private lastPenPoint: readonly [number, number] | undefined;
	private currentZoom = 1;
	private mounted = false;
	private draggedManually = false;

	constructor(
		@ILumiService private readonly lumiService: ILumiService,
		@IWorkbenchLayoutService private readonly layoutService: IWorkbenchLayoutService,
	) {
		super();

		this.windowEl = $('div.lumi-gfx-window.hidden');
		this.windowEl.setAttribute('role', 'dialog');
		this.windowEl.setAttribute('aria-label', 'Lumi Visual Whiteboard');

		// macOS-inspired blue-tinted warm title bar
		this.titleBarEl = $('div.lumi-gfx-titlebar');
		const dotsRow = $('div.lumi-gfx-dots');
		const closeDot = $('button.lumi-gfx-dot.red') as HTMLButtonElement;
		closeDot.title = 'Close whiteboard';
		closeDot.setAttribute('aria-label', 'Close whiteboard');
		const minDot = $('span.lumi-gfx-dot.amber');
		const maxDot = $('span.lumi-gfx-dot.green');
		dotsRow.append(closeDot, minDot, maxDot);

		const titleGroup = $('div.lumi-gfx-title-group');
		this.titleLabelEl = $('span.lumi-gfx-title');
		this.titleLabelEl.textContent = 'Lumi Visual Board';
		this.stepBadgeEl = $('span.lumi-gfx-step-badge');
		this.stepBadgeEl.textContent = 'Ready';
		titleGroup.append(this.titleLabelEl, this.stepBadgeEl);

		const toolbar = $('div.lumi-gfx-toolbar');
		this.sfxBtn = $('button.lumi-gfx-tool-btn') as HTMLButtonElement;
		this.sfxBtn.textContent = 'SFX On';
		this.sfxBtn.title = 'Toggle drawing sound effects';

		const zoomOutBtn = $('button.lumi-gfx-tool-btn') as HTMLButtonElement;
		zoomOutBtn.textContent = '−';
		zoomOutBtn.title = 'Zoom out';

		this.zoomLabelEl = $('span.lumi-gfx-zoom-label');
		this.zoomLabelEl.textContent = '100%';

		const zoomInBtn = $('button.lumi-gfx-tool-btn') as HTMLButtonElement;
		zoomInBtn.textContent = '+';
		zoomInBtn.title = 'Zoom in';

		const replayBtn = $('button.lumi-gfx-tool-btn') as HTMLButtonElement;
		replayBtn.textContent = 'Replay';
		replayBtn.title = 'Tell and draw it again from the start';

		const closeBtn = $('button.lumi-gfx-tool-btn.close') as HTMLButtonElement;
		closeBtn.textContent = '×';
		closeBtn.title = 'Close';

		toolbar.append(this.sfxBtn, zoomOutBtn, this.zoomLabelEl, zoomInBtn, replayBtn, closeBtn);
		this.titleBarEl.append(dotsRow, titleGroup, toolbar);

		// Warm paper canvas
		this.boardEl = $('div.lumi-gfx-board.board-grid');
		this.viewportEl = $('div.lumi-gfx-viewport');
		this.stageEl = $('div.lumi-gfx-stage');
		this.viewportEl.appendChild(this.stageEl);
		this.boardEl.appendChild(this.viewportEl);

		// Shown while Lumi is reading or the next part is still on its way
		this.thinkingEl = $('div.lumi-gfx-thinking.hidden');
		const dots = $('span.lumi-gfx-thinking-dots');
		dots.append($('i'), $('i'), $('i'));
		this.thinkingTextEl = $('span.lumi-gfx-thinking-text');
		this.thinkingEl.append(dots, this.thinkingTextEl);

		// Live speech / caption strip
		this.captionBarEl = $('div.lumi-gfx-caption.hidden');
		const captionTag = $('span.lumi-gfx-caption-tag');
		captionTag.textContent = 'Lumi';
		this.captionTextEl = $('span.lumi-gfx-caption-text');
		this.captionBarEl.append(captionTag, this.captionTextEl);

		this.windowEl.append(this.titleBarEl, this.boardEl, this.thinkingEl, this.captionBarEl);

		this._register(addDisposableListener(closeDot, 'click', () => this.closeByUser()));
		this._register(addDisposableListener(closeBtn, 'click', () => this.closeByUser()));
		this._register(addDisposableListener(this.sfxBtn, 'click', () => {
			this.sfx.muted = !this.sfx.muted;
			this.sfxBtn.textContent = this.sfx.muted ? 'Muted' : 'SFX On';
			this.sfxBtn.classList.toggle('muted', this.sfx.muted);
		}));
		this._register(addDisposableListener(zoomOutBtn, 'click', () => this.setZoom(this.currentZoom - 0.1)));
		this._register(addDisposableListener(zoomInBtn, 'click', () => this.setZoom(this.currentZoom + 0.1)));
		this._register(addDisposableListener(replayBtn, 'click', () => {
			if (this.currentScene && this.toldBeats.length > 0) {
				this.lumiService.openGraphicScene({ ...this.currentScene, beats: [...this.toldBeats] });
			}
		}));

		this.setupDragging();

		this._register(this.lumiService.onDidGraphicCommand(cmd => this.handleCommand(cmd)));
	}

	private ensureMounted(): void {
		if (this.mounted) {
			return;
		}
		this.layoutService.mainContainer.appendChild(this.windowEl);
		this.mounted = true;
	}

	private setupDragging(): void {
		let dragging = false;
		let startX = 0;
		let startY = 0;
		let baseLeft = 0;
		let baseTop = 0;

		this._register(addDisposableListener(this.titleBarEl, 'mousedown', (e: MouseEvent) => {
			const target = e.target as HTMLElement | null;
			if (target && target.closest('button')) {
				return;
			}
			dragging = true;
			this.draggedManually = true;
			const rect = this.windowEl.getBoundingClientRect();
			startX = e.clientX;
			startY = e.clientY;
			baseLeft = rect.left;
			baseTop = rect.top;
			this.windowEl.classList.add('dragging');
			e.preventDefault();
		}));

		this._register(addDisposableListener(mainWindow, 'mousemove', (e: MouseEvent) => {
			if (!dragging) {
				return;
			}
			const rect = this.windowEl.getBoundingClientRect();
			const maxLeft = Math.max(12, mainWindow.innerWidth - rect.width - 12);
			const maxTop = Math.max(36, mainWindow.innerHeight - rect.height - 24);
			const nextLeft = Math.max(12, Math.min(maxLeft, baseLeft + (e.clientX - startX)));
			const nextTop = Math.max(36, Math.min(maxTop, baseTop + (e.clientY - startY)));
			this.windowEl.style.left = `${Math.round(nextLeft)}px`;
			this.windowEl.style.top = `${Math.round(nextTop)}px`;
		}));

		this._register(addDisposableListener(mainWindow, 'mouseup', () => {
			if (dragging) {
				dragging = false;
				this.windowEl.classList.remove('dragging');
			}
		}));
	}

	private handleCommand(cmd: ILumiGraphicCommand): void {
		switch (cmd.type) {
			case 'open_scene':
				this.openScene(cmd.scene);
				break;
			case 'begin_beat':
				if (this.isCurrent(cmd.sceneId)) {
					this.beginBeat(cmd.beatIndex, cmd.totalBeats, cmd.beat);
				}
				break;
			case 'draw_marks':
				if (this.isCurrent(cmd.sceneId)) {
					this.drawMarks(cmd.beatIndex, cmd.markIndex, cmd.marks, cmd.pace, cmd.follow);
				}
				break;
			case 'thinking':
				if (this.isCurrent(cmd.sceneId)) {
					this.setThinking(cmd.active, cmd.text);
				}
				break;
			case 'set_title':
				if (this.isCurrent(cmd.sceneId)) {
					this.titleLabelEl.textContent = cmd.title;
				}
				break;
			case 'finish_scene':
				if (this.isCurrent(cmd.sceneId)) {
					this.currentScene = cmd.scene;
					this.toldBeats = [...cmd.scene.beats];
					this.setThinking(false);
					this.stepBadgeEl.textContent = cmd.scene.beats.length > 0 ? `${cmd.scene.beats.length} steps` : 'Done';
				}
				break;
			case 'draw_beat':
				this.drawLegacyBeat(cmd.sceneId, cmd.beatIndex, cmd.beat);
				break;
			case 'highlight_part':
				if (!this.currentScene || this.currentScene.id === cmd.sceneId) {
					this.renderer?.highlightPart(cmd.partId, cmd.tone);
				}
				break;
			case 'set_explode':
				if (!this.currentScene || this.currentScene.id === cmd.sceneId) {
					this.renderer?.setAll3DExplode(cmd.explode);
					const sliders = this.stageEl.querySelectorAll('.lumi-3d-slider');
					sliders.forEach(s => {
						(s as HTMLInputElement).value = String(Math.round(Math.max(0, Math.min(1, cmd.explode)) * 100));
					});
				}
				break;
			case 'close_scene':
				if (!cmd.sceneId || this.currentScene?.id === cmd.sceneId) {
					this.hide();
				}
				break;
		}
	}

	private isCurrent(sceneId: string): boolean {
		return Boolean(this.renderer) && this.currentScene?.id === sceneId;
	}

	private openScene(scene: ILumiGraphicScene): void {
		this.ensureMounted();
		this.pointTimers.clear();
		this.disposeRenderer();

		this.currentScene = scene;
		this.toldBeats = [];
		this.currentBeat = undefined;
		this.lastPenPoint = undefined;
		this.titleLabelEl.textContent = scene.title || 'Lumi Visual Board';
		this.stepBadgeEl.textContent = 'Ready';
		this.setCaption(undefined);
		this.setThinking(false);

		this.boardEl.classList.remove('board-grid', 'board-dots', 'board-plain');
		const boardStyle = scene.board ?? 'grid';
		this.boardEl.classList.add(
			boardStyle === 'dots' ? 'board-dots' : boardStyle === 'plain' ? 'board-plain' : 'board-grid',
		);

		this.renderer = new LumiGraphicsCanvasRenderer(this.stageEl, scene);
		const fitZoom = Math.min(1, Math.max(0.7, (mainWindow.innerWidth - 460) / (this.renderer.width + 32)));
		this.setZoom(Number.isFinite(fitZoom) ? fitZoom : 1);

		// The board keeps one size while the drawing grows inside it and scrolls
		const boardHeight = Math.max(300, Math.min(660, mainWindow.innerHeight - 190));
		this.boardEl.style.height = `${boardHeight}px`;
		this.boardEl.scrollTop = 0;

		this.windowEl.classList.remove('hidden');
		this.positionWindowIfNeeded(boardHeight);
	}

	private beginBeat(beatIndex: number, totalBeats: number | undefined, beat: ILumiGraphicBeat): void {
		this.windowEl.classList.remove('hidden');
		this.currentBeat = beat;
		this.pointedThisBeat = false;
		this.toldBeats[beatIndex] = beat;
		this.setThinking(false);
		this.sfx.playBeatPop(beatIndex);
		this.stepBadgeEl.textContent = totalBeats ? `Step ${beatIndex + 1} / ${totalBeats}` : `Step ${beatIndex + 1}`;
		this.setCaption(beat.say || beat.label);
		if (beat.top !== undefined) {
			this.keepInView({ x: 0, y: beat.top - 8, w: 1, h: Math.max(60, (beat.bottom ?? beat.top) - beat.top + 16) }, true);
		}
	}

	private drawMarks(beatIndex: number, markIndex: number, marks: readonly ILumiGraphicMark[], pace: number, follow: boolean): void {
		if (!this.renderer || marks.length === 0) {
			return;
		}
		this.windowEl.classList.remove('hidden');
		this.renderer.paintMarks(marks, `b${beatIndex}m${markIndex}`, pace);
		this.setZoom(this.currentZoom);

		for (const mark of marks) {
			this.playMarkSound(mark, pace);
		}

		const boxes = marks.map(getLumiMarkBounds);
		const x = Math.min(...boxes.map(b => b.x));
		const y = Math.min(...boxes.map(b => b.y));
		const bounds = { x, y, w: Math.max(...boxes.map(b => b.x + b.w)) - x, h: Math.max(...boxes.map(b => b.y + b.h)) - y };
		const scrolled = this.keepInView(bounds, false);
		if (follow) {
			this.movePen(bounds, scrolled ? 300 : 0);
		}
	}

	private playMarkSound(mark: ILumiGraphicMark, pace: number): void {
		const seconds = naturalMarkTiming(mark).duration * Math.max(0.4, Math.min(1.4, pace));
		switch (mark.kind) {
			case 'sticky':
				this.sfx.playPaper();
				break;
			case 'highlight':
				this.sfx.playStroke(seconds, 'marker');
				break;
			case 'text':
				this.sfx.playStroke(seconds, 'write');
				break;
			case 'pill':
			case 'dot':
			case 'figure3d':
				break;
			default:
				this.sfx.playStroke(seconds, 'pen');
		}
	}

	/** Lumi's cursor is the pen: it flies to what is being drawn. */
	private movePen(bounds: ILumiBoardRect, delayMs: number): void {
		if (!this.renderer) {
			return;
		}
		// Beside the mark's lower right, so the cursor never sits on the words being written
		const px = Math.min(this.renderer.width - 14, bounds.x + bounds.w + 8);
		const py = bounds.y + Math.min(bounds.h, 70) * 0.72;
		const first = !this.pointedThisBeat;
		if (!first && this.lastPenPoint && Math.hypot(px - this.lastPenPoint[0], py - this.lastPenPoint[1]) < 70) {
			return;
		}
		this.pointedThisBeat = true;
		this.lastPenPoint = [px, py];
		const label = this.currentBeat?.label || this.currentScene?.title || '';
		const renderer = this.renderer;
		const point = () => this.lumiService.pointAt({
			kind: 'graphic',
			label,
			graphicX: px,
			graphicY: py,
			screenshotWidth: renderer.width,
			screenshotHeight: renderer.height,
			keepHighlight: true,
			glide: !first,
			noBubble: true,
		});
		if (delayMs <= 0) {
			point();
			return;
		}
		const timer = mainWindow.setTimeout(point, delayMs);
		this.pointTimers.add({ dispose: () => mainWindow.clearTimeout(timer) });
	}

	/** Scrolls the board so a part of the stage is visible. Returns whether it had to move. */
	private keepInView(rect: ILumiBoardRect, alignTop: boolean): boolean {
		const viewHeight = this.boardEl.clientHeight;
		if (viewHeight <= 0) {
			return false;
		}
		const top = rect.y * this.currentZoom;
		const bottom = (rect.y + rect.h) * this.currentZoom;
		const viewTop = this.boardEl.scrollTop;
		const fits = top >= viewTop + 6 && bottom <= viewTop + viewHeight - 28;
		if (fits) {
			return false;
		}
		// A part taller than the board shows its top; otherwise it sits in the upper part of the view
		const target = alignTop || bottom - top > viewHeight - 60
			? top - 18
			: Math.min(top - 18, bottom - viewHeight * 0.62);
		const next = Math.max(0, Math.round(target));
		if (Math.abs(next - viewTop) < 4) {
			return false;
		}
		this.boardEl.scrollTo({ top: next, behavior: 'smooth' });
		return true;
	}

	private drawLegacyBeat(sceneId: string, beatIndex: number, beat: ILumiGraphicBeat): void {
		if (!this.renderer || !this.currentScene || this.currentScene.id !== sceneId) {
			return;
		}
		this.windowEl.classList.remove('hidden');
		const outcome = this.renderer.drawBeat(beat, beatIndex);
		this.setZoom(this.currentZoom);
		this.keepInView({ x: 0, y: outcome.focusY - 80, w: 1, h: 160 }, false);
		this.sfx.playBeatPop(beatIndex);
		this.toldBeats[beatIndex] = beat;
		const total = Math.max(beatIndex + 1, this.currentScene.beats.length);
		this.stepBadgeEl.textContent = `Step ${beatIndex + 1} / ${total}`;
		this.setCaption(beat.say || beat.label);
	}

	private setThinking(active: boolean, text?: string): void {
		this.thinkingEl.classList.toggle('hidden', !active);
		if (active) {
			this.thinkingTextEl.textContent = text ?? 'Lumi is thinking…';
		}
	}

	private setZoom(nextZoom: number): void {
		this.currentZoom = Math.max(0.65, Math.min(1.35, Math.round(nextZoom * 20) / 20));
		this.zoomLabelEl.textContent = `${Math.round(this.currentZoom * 100)}%`;

		if (!this.renderer) {
			return;
		}
		const scaledW = Math.round(this.renderer.width * this.currentZoom);
		const scaledH = Math.round(this.renderer.height * this.currentZoom);
		this.viewportEl.style.width = `${scaledW}px`;
		this.viewportEl.style.height = `${scaledH}px`;
		this.stageEl.style.width = `${this.renderer.width}px`;
		this.stageEl.style.height = `${this.renderer.height}px`;
		this.stageEl.style.transform = `scale(${this.currentZoom})`;
		this.stageEl.style.transformOrigin = 'top left';
		this.captionBarEl.style.maxWidth = `${scaledW + 28}px`;
	}

	private setCaption(text: string | undefined): void {
		const cleaned = text?.trim();
		if (!cleaned) {
			this.captionBarEl.classList.add('hidden');
			this.captionTextEl.textContent = '';
			return;
		}
		this.captionTextEl.textContent = cleaned;
		this.captionBarEl.classList.remove('hidden');
	}

	private positionWindowIfNeeded(boardHeight: number): void {
		if (this.draggedManually || !this.renderer) {
			return;
		}
		const panelW = Math.round(this.renderer.width * this.currentZoom) + 44;
		const panelH = boardHeight + 110;
		// Against the right edge, so the start of each line being underlined in the editor stays in sight
		const left = Math.max(24, mainWindow.innerWidth - panelW - 18);
		const top = Math.max(48, Math.round((mainWindow.innerHeight - panelH) / 2));
		this.windowEl.style.left = `${left}px`;
		this.windowEl.style.top = `${Math.min(top, Math.max(48, mainWindow.innerHeight - panelH - 36))}px`;
	}

	private disposeRenderer(): void {
		if (this.renderer) {
			this.renderer.dispose();
			this.renderer = undefined;
		}
		while (this.stageEl.firstChild) {
			this.stageEl.firstChild.remove();
		}
	}

	/** The user closed the board: the telling stops with it. */
	private closeByUser(): void {
		this.hide();
		void this.lumiService.stopGeneration();
	}

	hide(): void {
		this.pointTimers.clear();
		this.windowEl.classList.add('hidden');
	}

	override dispose(): void {
		this.disposeRenderer();
		this.windowEl.remove();
		super.dispose();
	}
}
