/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { Schemas } from '../../../../../base/common/network.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { ITreeSitterLibraryService } from '../../../../../editor/common/services/treeSitter/treeSitterLibraryService.js';
import { FileService } from '../../../../../platform/files/common/fileService.js';
import { NullLogService } from '../../../../../platform/log/common/log.js';
import { TreeSitterLibraryService } from '../../../../services/treeSitter/browser/treeSitterLibraryService.js';
import { workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { TestIPCFileSystemProvider } from '../../../../test/electron-browser/workbenchTestServices.js';
import { LumiPythonOutlineProvider } from '../../browser/lumiAdaptivePythonOutline.js';
import { outlinePython } from '../../common/lumiAdaptivePython.js';

suite('Lumi adaptive Python outline (tree-sitter)', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	const SOURCES = [
		[
			'import functools',
			'',
			'class Cache:',
			'    @functools.lru_cache',
			'    def get(self, key):',
			'        """Look up key."""',
			'        raise NotImplementedError("TICKET")',
			'',
			'    async def fetch(self, key): ...',
			'',
			'def mine(x):',
			'    return x * 2  # the engineer wrote this',
			'',
			'def helper(x):',
			'    pass',
			'',
		].join('\n'),
		[
			'def outer(a,',
			'          b: str = "x:y") -> dict[str, int]:',
			'    text = """',
			'def fake():',
			'    pass',
			'"""',
			'    def inner():',
			'        return 1  # nested',
			'    return inner()',
			'',
			'x = \'def nope(): pass\'',
		].join('\n'),
		[
			'def verify_jwt_claims(token, key, *, now, audience="aud"):',
			'    """The token\'s claims if it is authentic.',
			'',
			'    Check the signature first.',
			'    """',
			'    header, payload, signature = token.split(".")',
			'    if not hmac.compare_digest(signature, sign(header, payload, key)):',
			'        raise InvalidSignature()',
			'    # expiry next',
			'    return json.loads(payload)',
			'',
			'',
			'def rotate_refresh_token(store, token):',
			'    """Exchange a refresh token."""',
			'    # USER_IMPLEMENT',
			'    raise NotImplementedError("Complete this core step to pass unit tests")',
			'',
		].join('\n'),
		'def one(): "only a docstring"\n\ndef two(x): return [x,\n    x + 1]\n',
	];

	test('gives the same spans as the outline reader the guard is tested with', async () => {
		const fileService = store.add(new FileService(new NullLogService()));
		store.add(fileService.registerProvider(Schemas.file, new TestIPCFileSystemProvider()));
		const instantiationService = workbenchInstantiationService({ fileService: () => fileService }, store);
		const treeSitterLibraryService = store.add(instantiationService.createInstance(TreeSitterLibraryService));
		treeSitterLibraryService.isTest = true;
		instantiationService.stub(ITreeSitterLibraryService, treeSitterLibraryService);
		const provider = store.add(instantiationService.createInstance(LumiPythonOutlineProvider));

		const spans = [];
		for (const source of SOURCES) {
			spans.push(await provider.outline(source));
		}
		const syntaxError = await provider.outline('def ok():\n    x = = 1\n');
		assert.deepStrictEqual({ engine: provider.engine, spans, syntaxError }, { engine: 'tree-sitter', spans: SOURCES.map(outlinePython), syntaxError: undefined });
	});
});
