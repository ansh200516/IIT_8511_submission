/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/lumi.css';
import { $, addDisposableListener, append } from '../../../../base/browser/dom.js';
import { mainWindow } from '../../../../base/browser/window.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { basename } from '../../../../base/common/resources.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { ICodeEditorService } from '../../../../editor/browser/services/codeEditorService.js';
import { ILumiService } from '../common/lumiService.js';

export class LumiInlinePromptController extends Disposable {

	private readonly rootEl: HTMLElement;
	private readonly contextLabelEl: HTMLElement;
	private readonly inputEl: HTMLInputElement;
	private isOpen = false;
	private capturedContext = '';

	constructor(
		@ILumiService private readonly lumiService: ILumiService,
		@ICodeEditorService private readonly codeEditorService: ICodeEditorService,
	) {
		super();

		this.rootEl = $('div.lumi-inline-widget.hidden');
		const header = append(this.rootEl, $('div.lumi-inline-header'));
		this.contextLabelEl = append(header, $('span'));
		this.contextLabelEl.textContent = 'Lumi Quick Ask (⌘K)';

		const closeBtn = append(header, $('button.lumi-icon-btn')) as HTMLButtonElement;
		closeBtn.title = 'Close (Esc)';
		append(closeBtn, $(`span${ThemeIcon.asCSSSelector(Codicon.close)}`));
		this._register(addDisposableListener(closeBtn, 'click', () => this.hide()));

		const row = append(this.rootEl, $('div.lumi-inline-input-row'));
		this.inputEl = append(row, $('input.lumi-text-input')) as HTMLInputElement;
		this.inputEl.placeholder = 'Tell Lumi what to explain, edit, or point at…';

		const micBtn = append(row, $('button.lumi-mic-btn')) as HTMLButtonElement;
		append(micBtn, $(`span${ThemeIcon.asCSSSelector(Codicon.mic)}`));
		this._register(addDisposableListener(micBtn, 'click', () => {
			this.hide();
			void this.lumiService.toggleVoiceCapture();
		}));

		const submitBtn = append(row, $('button.lumi-btn-primary')) as HTMLButtonElement;
		submitBtn.textContent = 'Run';
		this._register(addDisposableListener(submitBtn, 'click', () => this.submit()));

		this._register(addDisposableListener(this.inputEl, 'keydown', (e: KeyboardEvent) => {
			if (e.key === 'Escape') {
				e.preventDefault();
				this.hide();
			} else if (e.key === 'Enter') {
				e.preventDefault();
				this.submit();
			}
		}));

		mainWindow.document.body.appendChild(this.rootEl);
	}

	open(): void {
		const editor = this.codeEditorService.getActiveCodeEditor() ?? this.codeEditorService.getFocusedCodeEditor();
		const model = editor?.getModel();
		const selection = editor?.getSelection();

		if (model) {
			const name = basename(model.uri);
			if (selection && !selection.isEmpty()) {
				const selected = model.getValueInRange(selection);
				this.contextLabelEl.textContent = `Lumi Inline · ${name} L${selection.startLineNumber}-${selection.endLineNumber}`;
				this.capturedContext = `Target file: ${model.uri.fsPath}\nLines ${selection.startLineNumber}-${selection.endLineNumber}:\n\`\`\`\n${selected.slice(0, 6000)}\n\`\`\``;
			} else {
				const pos = editor?.getPosition();
				this.contextLabelEl.textContent = `Lumi Inline · ${name}:${pos?.lineNumber ?? 1}`;
				this.capturedContext = `Target file: ${model.uri.fsPath} around line ${pos?.lineNumber ?? 1}`;
			}
		} else {
			this.contextLabelEl.textContent = 'Lumi Inline (⌘K)';
			this.capturedContext = '';
		}

		this.isOpen = true;
		this.rootEl.classList.remove('hidden');
		this.inputEl.value = '';
		setTimeout(() => this.inputEl.focus(), 10);
	}

	hide(): void {
		if (!this.isOpen) {
			return;
		}
		this.isOpen = false;
		this.rootEl.classList.add('hidden');
	}

	private submit(): void {
		const prompt = this.inputEl.value.trim();
		if (!prompt) {
			return;
		}
		const extraContext = this.capturedContext;
		this.hide();
		void this.lumiService.sendMessage(prompt, { extraContext });
	}

	override dispose(): void {
		this.rootEl.remove();
		super.dispose();
	}
}
