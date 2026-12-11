/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { Node, Parser } from '@vscode/tree-sitter-wasm';
import { Disposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { ITreeSitterLibraryService } from '../../../../editor/common/services/treeSitter/treeSitterLibraryService.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { IPythonFunctionSpan, IPythonOutlineProvider, outlinePython } from '../common/lumiAdaptivePython.js';

/**
 * The AST guard's view of a Python file, from tree-sitter (the grammar VS Code ships). If the
 * grammar cannot be loaded it falls back to the pure outline reader, which gives the same spans.
 * A file tree-sitter cannot parse cleanly has no outline, so the guard fails closed on it.
 */
export class LumiPythonOutlineProvider extends Disposable implements IPythonOutlineProvider {

	private parser: Promise<Parser | undefined> | undefined;
	private _engine: 'tree-sitter' | 'outline' = 'tree-sitter';

	/** Which reader produced the last outline. */
	get engine(): 'tree-sitter' | 'outline' {
		return this._engine;
	}

	constructor(
		@ITreeSitterLibraryService private readonly treeSitterLibraryService: ITreeSitterLibraryService,
		@ILogService private readonly logService: ILogService,
	) {
		super();
	}

	private getParser(): Promise<Parser | undefined> {
		this.parser ??= (async () => {
			try {
				const language = await this.treeSitterLibraryService.getLanguagePromise('python');
				if (!language) {
					return undefined;
				}
				const ParserCtor = await this.treeSitterLibraryService.getParserClass();
				const parser = new ParserCtor();
				parser.setLanguage(language);
				this._register(toDisposable(() => parser.delete()));
				return parser;
			} catch (error) {
				this.logService.warn('[LumiAdaptive] Python grammar unavailable, using the outline reader:', error);
				return undefined;
			}
		})();
		return this.parser;
	}

	async outline(source: string): Promise<readonly IPythonFunctionSpan[] | undefined> {
		const parser = await this.getParser();
		if (!parser) {
			this._engine = 'outline';
			return outlinePython(source);
		}
		const tree = parser.parse(source);
		if (!tree) {
			this._engine = 'outline';
			return outlinePython(source);
		}
		try {
			this._engine = 'tree-sitter';
			if (tree.rootNode.hasError) {
				return undefined;
			}
			const spans: IPythonFunctionSpan[] = [];
			collectFunctions(tree.rootNode, spans);
			return spans.sort((a, b) => a.defLine - b.defLine);
		} finally {
			tree.delete();
		}
	}
}

const children = (node: Node) => node.children.filter((child): child is Node => child !== null);
const named = (node: Node) => node.namedChildren.filter((child): child is Node => child !== null);

/** The last row a node really occupies (an end at column 0 belongs to the line before). */
function lastRow(node: Node): number {
	const end = node.endPosition;
	return end.column === 0 && end.row > node.startPosition.row ? end.row - 1 : end.row;
}

function isDocstring(statement: Node): boolean {
	if (statement.type !== 'expression_statement') {
		return false;
	}
	const parts = named(statement);
	return parts.length === 1 && (parts[0].type === 'string' || parts[0].type === 'concatenated_string');
}

function isStubStatement(statement: Node): boolean {
	switch (statement.type) {
		case 'pass_statement':
			return true;
		case 'expression_statement': {
			const parts = named(statement);
			return parts.length === 1 && parts[0].type === 'ellipsis';
		}
		case 'raise_statement':
			return /^raise\s+NotImplementedError\b/.test(statement.text);
		default:
			return false;
	}
}

function qualifiedNameOf(node: Node, name: string): string {
	const names = [name];
	for (let parent = node.parent; parent; parent = parent.parent) {
		if (parent.type === 'class_definition' || parent.type === 'function_definition') {
			const parentName = parent.childForFieldName('name');
			if (parentName) {
				names.unshift(parentName.text);
			}
		}
	}
	return names.join('.');
}

function collectFunctions(node: Node, out: IPythonFunctionSpan[]): void {
	for (const child of named(node)) {
		if (child.type === 'function_definition') {
			const span = spanOf(child);
			if (span) {
				out.push(span);
			}
		}
		collectFunctions(child, out);
	}
}

function spanOf(fn: Node): IPythonFunctionSpan | undefined {
	const nameNode = fn.childForFieldName('name');
	const body = fn.childForFieldName('body');
	const colon = children(fn).find(child => child.type === ':');
	if (!nameNode || !body || !colon) {
		return undefined;
	}
	const indent = fn.startPosition.column;
	const decorated = fn.parent?.type === 'decorated_definition' ? fn.parent : undefined;
	// Comments inside the body are part of it; one at the def's indentation or less is not
	const statements = named(body).filter(child => child.type !== 'comment');
	const bodyNodes = named(body).filter(child => child.type !== 'comment' || child.startPosition.column > indent);
	if (statements.length === 0) {
		return undefined;
	}
	const oneLine = statements[0].startPosition.row === colon.startPosition.row;
	const bodyEndRow = Math.max(...bodyNodes.map(lastRow));
	const docstring = !oneLine && isDocstring(statements[0]) ? statements[0] : undefined;
	const rest = docstring ? statements.slice(1) : statements;
	// A body that is only a docstring is a stub too (`def f(): "doc"` included)
	const isStub = rest.every(statement => isStubStatement(statement) || (oneLine && isDocstring(statement)));
	return {
		name: nameNode.text,
		qualifiedName: qualifiedNameOf(fn, nameNode.text),
		indent,
		decoratorLine: (decorated ?? fn).startPosition.row + 1,
		defLine: fn.startPosition.row + 1,
		headerEndLine: colon.startPosition.row + 1,
		headerColonColumn: colon.startPosition.column,
		oneLine,
		bodyStartLine: oneLine ? colon.startPosition.row + 1 : statements[0].startPosition.row + 1,
		bodyEndLine: bodyEndRow + 1,
		bodyIndent: oneLine ? indent + 4 : statements[0].startPosition.column,
		docstringEndLine: docstring ? lastRow(docstring) + 1 : undefined,
		isStub,
	};
}
