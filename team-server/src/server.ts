import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BAND_SHORT } from './engine.ts';
import type { ITeamBudget, ITeamEvent, ITeamTicket } from './engine.ts';
import { managerOverview } from './metrics.ts';
import { budgetRemaining, engineerSkills, PartialTeamTicket, previewTicket, repoFileList } from './preview.ts';
import { IPaceRecord, paceRecord } from './pace.ts';
import { generateSeed, ISeedData } from './seed.ts';
import { ISettings, startOfDay, Store } from './store.ts';

/**
 * Lumi team server: the manager dashboard (public/) and the API both it and Lumi IDE use.
 *
 *   manager   GET  /api/manager/overview   the four-question view (aggregates + skill growth)
 *             POST /api/tickets            create and assign a ticket (inputs optional, inferred)
 *             POST /api/tickets/preview    the mode Lumi would start it in, and why
 *   IDE       GET  /api/tickets?assignee=  tickets assigned to an engineer
 *             POST /api/events             what happened on a ticket (start, decisions, tests, merge…)
 *             GET  /api/team/budget        the sprint's learning budget (B_rem)
 *
 *   PORT (default 8787), HOST (default 127.0.0.1; 0.0.0.0 to reach it from another laptop),
 *   TEAM_DATA (default ./data/store.json), TEAM_REPO (optional repo path for previews).
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = join(ROOT, 'public');

type Handler = (ctx: { req: IncomingMessage; res: ServerResponse; url: URL; params: string[]; body: unknown }) => unknown | Promise<unknown>;

export interface IServerOptions {
	readonly dataPath?: string;
	readonly now?: () => number;
	readonly repoPath?: string;
}

export function createApp(options: IServerOptions = {}) {
	const now = options.now ?? Date.now;
	const store = new Store(options.dataPath, now());
	if (options.repoPath) {
		store.data.settings = { ...store.data.settings, repoPath: options.repoPath };
	}

	/** The IDE reads <repo>/.lumi/pace.json while a ticket is open, so a change lands mid-task. */
	const mirrorPaces = () => {
		const repo = store.data.settings.repoPath;
		if (!repo) {
			return;
		}
		try {
			const dir = join(repo, '.lumi');
			mkdirSync(dir, { recursive: true });
			const file = join(dir, 'pace.json');
			const tmp = `${file}.tmp`;
			writeFileSync(tmp, JSON.stringify(store.data.paces, null, 1));
			renameSync(tmp, file);
		} catch {
			// A missing checkout must not take the dashboard down; the API still has the rate
		}
	};

	let seedCache: { day: number; key: string; data: ISeedData } | undefined;
	const seed = (): ISeedData => {
		const s = store.data.settings.sprint;
		const day = startOfDay(now());
		const key = `${s.startedAt}|${s.lengthDays}|${s.learningBudgetHours}`;
		if (!seedCache || seedCache.day !== day || seedCache.key !== key) {
			seedCache = { day, key, data: generateSeed(now(), s) };
		}
		return seedCache.data;
	};
	const includeSeed = (url: URL) => url.searchParams.has('seed') ? url.searchParams.get('seed') === '1' : store.data.settings.includeSeed;
	const view = (withSeed: boolean) => {
		const s = withSeed ? seed() : { tickets: [], events: [], engineers: [] };
		return {
			tickets: [...store.data.tickets, ...s.tickets],
			events: [...store.data.events, ...s.events],
			engineers: [...new Set([...store.data.engineers, ...s.engineers])],
		};
	};

	const nextId = () => {
		const used = new Set(store.data.tickets.map(t => t.id));
		let n = store.data.tickets.length + 1;
		while (used.has(`TKT-${n}`)) {
			n++;
		}
		return `TKT-${n}`;
	};

	const routes: Array<[string, RegExp, Handler]> = [];
	const route = (method: string, path: string, handler: Handler) => routes.push([method, new RegExp(`^${path.replace(/:\w+/g, '([^/]+)')}$`), handler]);

	route('GET', '/api/health', () => ({ ok: true, at: now() }));

	route('GET', '/api/settings', () => store.data.settings);
	route('PUT', '/api/settings', ({ body }) => {
		const b = (body ?? {}) as Partial<ISettings> & { sprint?: Partial<ISettings['sprint']> };
		const cur = store.data.settings;
		store.data.settings = {
			...cur,
			...(typeof b.team === 'string' ? { team: b.team } : {}),
			...(typeof b.includeSeed === 'boolean' ? { includeSeed: b.includeSeed } : {}),
			...(typeof b.minGroup === 'number' ? { minGroup: Math.max(1, Math.round(b.minGroup)) } : {}),
			...(typeof b.highMasteryThreshold === 'number' ? { highMasteryThreshold: b.highMasteryThreshold } : {}),
			...(typeof b.repoPath === 'string' ? { repoPath: b.repoPath.trim() || undefined } : {}),
			sprint: { ...cur.sprint, ...(b.sprint ?? {}) },
		};
		store.save();
		mirrorPaces();
		return store.data.settings;
	});

	route('GET', '/api/manager/overview', ({ url }) => {
		const withSeed = includeSeed(url);
		const v = view(withSeed);
		const tickets = v.tickets.filter(t => withSeed || !t.seed);
		return managerOverview({ ...v, tickets, settings: { ...store.data.settings, includeSeed: withSeed }, now: now() });
	});

	route('GET', '/api/engineers', ({ url }) => view(includeSeed(url)).engineers.sort());
	route('POST', '/api/engineers', ({ body }) => {
		const name = String((body as { name?: string })?.name ?? '').trim();
		if (!name) {
			throw new HttpError(400, 'name is required');
		}
		store.addEngineer(name);
		store.save();
		return { name };
	});
	route('GET', '/api/engineers/:name/skills', ({ params }) => engineerSkills(store.data.events, decodeURIComponent(params[0])));

	route('GET', '/api/repo/files', () => repoFileList(store.data.settings.repoPath));

	route('GET', '/api/tickets', ({ url }) => {
		const assignee = url.searchParams.get('assignee')?.trim().toLowerCase();
		const statuses = url.searchParams.get('status')?.split(',').filter(Boolean);
		const withSeed = url.searchParams.get('seed') === '1';
		return view(withSeed).tickets.filter(t =>
			(withSeed || !t.seed) && (!assignee || t.assignee.toLowerCase() === assignee) && (!statuses || statuses.includes(t.status)));
	});

	const readTicket = (body: unknown, id: string): PartialTeamTicket => {
		const b = (body ?? {}) as Record<string, unknown>;
		const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : undefined);
		const unit = (v: unknown) => { const n = num(v); return n === undefined ? undefined : Math.max(0, Math.min(1, n)); };
		const list = (v: unknown) => (Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[\n,]/) : []).map(x => String(x).trim()).filter(Boolean);
		const title = String(b.title ?? '').trim();
		const assignee = String(b.assignee ?? '').trim();
		const files = list(b.files);
		if (!title || !assignee || files.length === 0) {
			throw new HttpError(400, 'title, assignee and at least one file are required');
		}
		const deadlineRaw = typeof b.deadline === 'string' ? b.deadline.trim() : '';
		const deadline = deadlineRaw ? new Date(deadlineRaw) : undefined;
		if (deadline && Number.isNaN(deadline.getTime())) {
			throw new HttpError(400, `"${deadlineRaw}" is not a date`);
		}
		const r = (b.risk ?? {}) as Record<string, unknown>;
		const riskFactors = { blastRadius: unit(r.blastRadius), irreversibility: unit(r.irreversibility), security: unit(r.security) };
		const o = (b.overrides ?? {}) as Record<string, unknown>;
		const overrides = { skill: unit(o.skill), familiarity: unit(o.familiarity), risk: unit(o.risk) };
		const tags = list(b.conceptTags);
		const testFiles = list(b.testFiles);
		return {
			id, title, assignee, files,
			summary: typeof b.summary === 'string' ? b.summary.trim() : undefined,
			deadline: deadline?.toISOString(),
			storyPoints: num(b.storyPoints),
			urgency: b.urgency === 'p0' ? 'p0' : 'normal',
			conceptTags: tags.length ? tags : undefined,
			testFiles: testFiles.length ? testFiles : undefined,
			testCommand: typeof b.testCommand === 'string' && b.testCommand.trim() ? b.testCommand.trim() : undefined,
			risk: Object.values(riskFactors).some(v => v !== undefined) ? riskFactors : undefined,
			overrides: Object.values(overrides).some(v => v !== undefined) ? overrides : undefined,
		};
	};

	const previewCtx = () => ({ events: view(store.data.settings.includeSeed).events, settings: store.data.settings, now: now() });

	route('POST', '/api/tickets/preview', ({ body }) => previewTicket(readTicket(body, 'PREVIEW'), previewCtx()));

	route('POST', '/api/tickets', ({ body }) => {
		const rawId = String((body as { id?: unknown })?.id ?? '').trim();
		const id = /^[A-Z][A-Z0-9]*-\d+$/.test(rawId) ? rawId : nextId();
		if (store.data.tickets.some(t => t.id === id)) {
			throw new HttpError(409, `${id} already exists`);
		}
		const partial = readTicket(body, id);
		const preview = previewTicket(partial, previewCtx());
		const ticket: ITeamTicket & { preview: { band: typeof preview.band; aStar: number } } = {
			...partial, status: 'open', createdAt: now(), updatedAt: now(), preview: { band: preview.band, aStar: preview.aStar },
		};
		store.data.tickets.push(ticket);
		store.addEngineer(partial.assignee);
		store.save();
		return { ticket, preview };
	});

	route('PATCH', '/api/tickets/:id', ({ params, body }) => {
		const i = store.data.tickets.findIndex(t => t.id === params[0]);
		if (i < 0) {
			throw new HttpError(404, `No live ticket ${params[0]}`);
		}
		const b = (body ?? {}) as Partial<ITeamTicket>;
		const cur = store.data.tickets[i];
		const merged = b.title || b.files || b.assignee || b.deadline !== undefined
			? { ...readTicket({ ...cur, ...b }, cur.id), status: cur.status, createdAt: cur.createdAt }
			: cur;
		store.data.tickets[i] = { ...merged, ...(b.status ? { status: b.status } : {}), updatedAt: now() } as ITeamTicket;
		store.save();
		return store.data.tickets[i];
	});
	route('DELETE', '/api/tickets/:id', ({ params }) => {
		store.data.tickets = store.data.tickets.filter(t => t.id !== params[0]);
		store.save();
		return { deleted: params[0] };
	});

	route('POST', '/api/events', ({ body }) => {
		const list = (Array.isArray(body) ? body : [body]) as ITeamEvent[];
		let accepted = 0;
		for (const e of list) {
			if (!e || typeof e.engineer !== 'string' || !e.engineer.trim() || typeof e.ticketId !== 'string' || typeof e.kind !== 'string') {
				continue;
			}
			const event: ITeamEvent = { ...e, engineer: e.engineer.trim(), at: typeof e.at === 'number' ? e.at : now(), seed: false };
			store.data.events.push(event);
			store.addEngineer(event.engineer);
			const ticket = store.data.tickets.find(t => t.id === event.ticketId);
			if (ticket) {
				const status = event.kind === 'start' && ticket.status === 'open' ? 'in_progress' : event.kind === 'merge' ? 'merged' : undefined;
				if (status) {
					Object.assign(ticket, { status, updatedAt: now() });
				}
			}
			accepted++;
		}
		store.save();
		return { accepted };
	});

	route('GET', '/api/team/budget', ({ url }): ITeamBudget => {
		const s = store.data.settings;
		const remaining = budgetRemaining(view(includeSeed(url)).events, s, now());
		return { sprint: s.sprint.name, totalHours: s.sprint.learningBudgetHours, spentHours: Math.round((1 - remaining) * s.sprint.learningBudgetHours * 10) / 10, remaining };
	});

	const readPace = (id: string): IPaceRecord => store.data.paces[id] ?? { rate: 1, pace: 'steady', updatedAt: 0 };

	route('GET', '/api/paces', () => store.data.paces);
	route('GET', '/api/pace/:id', ({ params }) => ({ ticketId: decodeURIComponent(params[0]), ...readPace(decodeURIComponent(params[0])) }));
	route('PUT', '/api/pace/:id', ({ params, body }) => {
		const id = decodeURIComponent(params[0]);
		if (!/^[\w.-]{1,64}$/.test(id)) {
			throw new HttpError(400, 'bad ticket id');
		}
		const record = paceRecord((body ?? {}) as { rate?: unknown; pace?: unknown }, now());
		store.data.paces[id] = record;
		store.save();
		mirrorPaces();
		return { ticketId: id, ...record };
	});

	route('POST', '/api/live/reset', () => {
		store.data.tickets = [];
		store.data.events = [];
		store.data.paces = {};
		store.save();
		mirrorPaces();
		return { reset: true };
	});

	route('GET', '/api/meta', () => ({ bands: BAND_SHORT }));

	async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		res.setHeader('Access-Control-Allow-Origin', '*');
		res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
		res.setHeader('Access-Control-Allow-Headers', 'content-type');
		if (req.method === 'OPTIONS') {
			res.writeHead(204).end();
			return;
		}
		const url = new URL(req.url ?? '/', 'http://localhost');
		try {
			if (url.pathname.startsWith('/api/')) {
				for (const [method, pattern, handler] of routes) {
					const match = req.method === method ? pattern.exec(url.pathname) : null;
					if (match) {
						const body = req.method === 'GET' || req.method === 'DELETE' ? undefined : await readBody(req);
						const out = await handler({ req, res, url, params: match.slice(1), body });
						res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
						return;
					}
				}
				throw new HttpError(404, `No route ${req.method} ${url.pathname}`);
			}
			serveStatic(url.pathname, res);
		} catch (error) {
			const status = error instanceof HttpError ? error.status : 500;
			res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
		}
	}

	return { handle, store, seed };
}

export class HttpError extends Error {
	constructor(readonly status: number, message: string) {
		super(message);
	}
}

async function readBody(req: IncomingMessage): Promise<unknown> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of req) {
		size += (chunk as Buffer).length;
		if (size > 2_000_000) {
			throw new HttpError(413, 'Body too large');
		}
		chunks.push(chunk as Buffer);
	}
	const text = Buffer.concat(chunks).toString('utf8');
	if (!text) {
		return undefined;
	}
	try {
		return JSON.parse(text);
	} catch {
		throw new HttpError(400, 'Body is not JSON');
	}
}

const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8' };

function serveStatic(pathname: string, res: ServerResponse): void {
	const rel = pathname === '/' || pathname === '/manager' ? 'index.html' : pathname.replace(/^\/+/, '');
	const file = resolve(PUBLIC, rel);
	if (!file.startsWith(PUBLIC) || !existsSync(file)) {
		res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
		return;
	}
	res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' }).end(readFileSync(file));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const port = Number(process.env.PORT ?? 8787);
	const host = process.env.HOST ?? '127.0.0.1';
	const app = createApp({ dataPath: process.env.TEAM_DATA ?? join(ROOT, 'data', 'store.json'), repoPath: process.env.TEAM_REPO });
	createServer((req, res) => void app.handle(req, res)).listen(port, host, () => {
		console.log(`Lumi team server: http://${host === '0.0.0.0' ? 'localhost' : host}:${port}  (manager dashboard)`);
		console.log(`  data: ${process.env.TEAM_DATA ?? join(ROOT, 'data', 'store.json')}${process.env.TEAM_REPO ? `  repo: ${process.env.TEAM_REPO}` : ''}`);
	});
}
