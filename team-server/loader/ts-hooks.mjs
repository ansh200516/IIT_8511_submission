import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

export async function resolve(specifier, context, next) {
	if ((specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('file:')) && specifier.endsWith('.js') && context.parentURL) {
		const url = new URL(specifier, context.parentURL);
		if (!existsSync(fileURLToPath(url))) {
			const tsUrl = new URL(url.href.replace(/\.js$/, '.ts'));
			if (existsSync(fileURLToPath(tsUrl))) {
				return { url: tsUrl.href, shortCircuit: true };
			}
		}
	}
	return next(specifier, context);
}

export async function load(url, context, next) {
	if (url.startsWith('file:') && url.endsWith('.ts') && !url.endsWith('.d.ts')) {
		const source = readFileSync(fileURLToPath(url), 'utf8');
		const { outputText } = ts.transpileModule(source, {
			fileName: fileURLToPath(url),
			compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, experimentalDecorators: true, useDefineForClassFields: false, sourceMap: false, inlineSourceMap: true },
		});
		return { format: 'module', source: outputText, shortCircuit: true };
	}
	return next(url, context);
}
