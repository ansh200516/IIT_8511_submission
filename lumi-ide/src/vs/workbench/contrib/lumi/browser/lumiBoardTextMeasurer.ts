/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { mainWindow } from '../../../../base/browser/window.js';
import { LumiBoardTextStyle, EstimatingBoardTextMeasurer, ILumiBoardTextMeasurer, boardFontFamily, boardFontWeight } from '../common/lumiBoardText.js';

/**
 * Measures board text with the fonts the board is really written in, so the composer sizes a
 * box around its label exactly as wide as the renderer will write it.
 */
export class LumiCanvasTextMeasurer implements ILumiBoardTextMeasurer {
	private readonly context: CanvasRenderingContext2D | null;
	private readonly fallback = new EstimatingBoardTextMeasurer();
	private readonly cache = new Map<string, number>();

	constructor() {
		this.context = mainWindow.document.createElement('canvas').getContext('2d');
	}

	measure(text: string, size: number, style: LumiBoardTextStyle, weight?: number): number {
		if (!text) {
			return 0;
		}
		if (!this.context) {
			return this.fallback.measure(text, size, style, weight);
		}
		const font = `${boardFontWeight(style, weight)} ${size}px ${boardFontFamily(style)}`;
		const key = `${font}|${text}`;
		const known = this.cache.get(key);
		if (known !== undefined) {
			return known;
		}
		this.context.font = font;
		const width = this.context.measureText(text).width;
		if (this.cache.size > 4000) {
			this.cache.clear();
		}
		this.cache.set(key, width);
		return width;
	}
}
