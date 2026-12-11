// Lets plain `node` run the server's TypeScript and the IDE's shared engine modules directly:
// .ts files are transpiled on load (types erased, nothing type-checked), and the engine's
// `./x.js` imports resolve to `./x.ts`. No build step, so the dashboard always runs the same
// optimizer code as the IDE.
import { register } from 'node:module';

register('./ts-hooks.mjs', import.meta.url);
