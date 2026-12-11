/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Clean-room, zero-dependency 3D software mesh renderer for Lumi Real-Time Graphics.
 * Features bounding-sphere auto-framing (safe at any model scale or explode factor),
 * guaranteed outward triangle normals, directional key/rim/specular shading,
 * turntable studio floor cue, drag-to-orbit, zoom, and de-overlapped 3D leader callouts.
 */

export type Vec3 = readonly [number, number, number];

export interface ILumi3DPartSpec {
	readonly name?: string;
	readonly shape: 'cylinder' | 'cone' | 'sphere' | 'box' | 'torus' | 'blade' | 'ring';
	readonly pos: Vec3;
	readonly rot?: Vec3; // degrees [rx, ry, rz]
	readonly size: Vec3; // [sx, sy, sz] e.g. [radiusX, height, depth/radiusZ]
	readonly color?: string;
	readonly opacity?: number;
	readonly metalness?: number;
	readonly label?: string;
}

export interface ILumi3DArrowSpec {
	readonly from: Vec3;
	readonly to: Vec3;
	readonly color?: string;
	readonly label?: string;
}

export interface ILumiFigure3DSpec {
	readonly title?: string;
	readonly autoRotate?: boolean;
	readonly explode?: number; // 0..1
	readonly camera?: {
		readonly yaw?: number;
		readonly pitch?: number;
		readonly zoom?: number;
	};
	readonly parts: readonly ILumi3DPartSpec[];
	readonly arrows3d?: readonly ILumi3DArrowSpec[];
}

interface TriFace {
	readonly a: Vec3;
	readonly b: Vec3;
	readonly c: Vec3;
	readonly baseRgb: readonly [number, number, number];
	readonly opacity: number;
	readonly metalness: number;
	readonly doubleSided?: boolean;
}

interface ProjectedLabel {
	readonly text: string;
	readonly world: Vec3;
}

const REALISTIC_TONES: Readonly<Record<string, string>> = {
	ink: '#2C2E33',
	white: '#E8E6E1',
	grey: '#8B8E93',
	gray: '#8B8E93',
	steel: '#94A3B8',
	silver: '#CBD5E1',
	butter: '#E0C477',
	yellow: '#E0C477',
	sun: '#D6A83C',
	gold: '#D6A83C',
	orange: '#C9692E',
	peach: '#D8A287',
	coral: '#C1604F',
	accent: '#C1604F',
	red: '#A8352D',
	danger: '#A8352D',
	pink: '#C7848F',
	lilac: '#9E92C0',
	violet: '#5D4D90',
	purple: '#5D4D90',
	sky: '#5AA8F5',
	cyan: '#5AA8F5',
	teal: '#5AA8F5',
	blue: '#2F5689',
	primary: '#2F5689',
	mint: '#7ED6A0',
	leaf: '#53794A',
	green: '#53794A',
	brown: '#6D4A2F',
	tan: '#B9946F',
	cream: '#E4D9C2',
};

function parseHexRgb(colorStr: string | undefined): readonly [number, number, number] {
	const mapped = colorStr ? (REALISTIC_TONES[colorStr.trim().toLowerCase()] ?? colorStr) : '#94A3B8';
	const m = /^#?([0-9a-f]{6})$/i.exec(mapped.trim());
	if (!m) {
		return [148, 163, 184];
	}
	const val = parseInt(m[1], 16);
	return [(val >> 16) & 255, (val >> 8) & 255, val & 255];
}

function add3(a: Vec3, b: Vec3): Vec3 {
	return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

function sub3(a: Vec3, b: Vec3): Vec3 {
	return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function mul3(a: Vec3, k: number): Vec3 {
	return [a[0] * k, a[1] * k, a[2] * k];
}

function cross3(a: Vec3, b: Vec3): Vec3 {
	return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function dot3(a: Vec3, b: Vec3): number {
	return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function norm3(v: Vec3): Vec3 {
	const l = Math.hypot(v[0], v[1], v[2]) || 1;
	return [v[0] / l, v[1] / l, v[2] / l];
}

function rotateXYZ(p: Vec3, deg?: Vec3): Vec3 {
	if (!deg) {
		return p;
	}
	const toRad = Math.PI / 180;
	let [x, y, z] = p;
	if (deg[0]) {
		const c = Math.cos(deg[0] * toRad), s = Math.sin(deg[0] * toRad);
		[y, z] = [y * c - z * s, y * s + z * c];
	}
	if (deg[1]) {
		const c = Math.cos(deg[1] * toRad), s = Math.sin(deg[1] * toRad);
		[x, z] = [x * c + z * s, -x * s + z * c];
	}
	if (deg[2]) {
		const c = Math.cos(deg[2] * toRad), s = Math.sin(deg[2] * toRad);
		[x, y] = [x * c - y * s, x * s + y * c];
	}
	return [x, y, z];
}

/**
 * Ensures closed convex primitives always have outward-pointing triangle winding.
 */
function orientOutwardConvex(tris: Array<readonly [Vec3, Vec3, Vec3]>): Array<readonly [Vec3, Vec3, Vec3]> {
	return tris.map(([a, b, c]) => {
		const centroid: Vec3 = [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3];
		const normal = cross3(sub3(b, a), sub3(c, a));
		return dot3(normal, centroid) >= 0 ? [a, b, c] : [a, c, b];
	});
}

function buildBoxTris(size: Vec3): Array<readonly [Vec3, Vec3, Vec3]> {
	const [hx, hy, hz] = [Math.max(0.05, size[0] / 2), Math.max(0.05, size[1] / 2), Math.max(0.05, size[2] / 2)];
	const v: Vec3[] = [
		[-hx, -hy, hz], [hx, -hy, hz], [hx, hy, hz], [-hx, hy, hz],
		[-hx, -hy, -hz], [hx, -hy, -hz], [hx, hy, -hz], [-hx, hy, -hz],
	];
	const quads: Array<[number, number, number, number]> = [
		[0, 1, 2, 3], [5, 4, 7, 6], [3, 2, 6, 7], [4, 5, 1, 0], [1, 5, 6, 2], [4, 0, 3, 7],
	];
	const tris: Array<readonly [Vec3, Vec3, Vec3]> = [];
	for (const [i0, i1, i2, i3] of quads) {
		tris.push([v[i0], v[i1], v[i2]], [v[i0], v[i2], v[i3]]);
	}
	return orientOutwardConvex(tris);
}

function buildCylinderOrConeTris(rxTop: number, rzTop: number, rxBot: number, rzBot: number, height: number, segs = 22): Array<readonly [Vec3, Vec3, Vec3]> {
	const hy = Math.max(0.04, height / 2);
	const tris: Array<readonly [Vec3, Vec3, Vec3]> = [];
	const topCenter: Vec3 = [0, hy, 0];
	const botCenter: Vec3 = [0, -hy, 0];

	for (let i = 0; i < segs; i++) {
		const a0 = (i / segs) * Math.PI * 2;
		const a1 = ((i + 1) / segs) * Math.PI * 2;
		const c0 = Math.cos(a0), s0 = Math.sin(a0);
		const c1 = Math.cos(a1), s1 = Math.sin(a1);

		const t0: Vec3 = [c0 * rxTop, hy, s0 * rzTop];
		const t1: Vec3 = [c1 * rxTop, hy, s1 * rzTop];
		const b0: Vec3 = [c0 * rxBot, -hy, s0 * rzBot];
		const b1: Vec3 = [c1 * rxBot, -hy, s1 * rzBot];

		if (rxTop > 1e-3) {
			tris.push([topCenter, t1, t0]);
		}
		if (rxBot > 1e-3) {
			tris.push([botCenter, b0, b1]);
		}
		if (rxTop > 1e-3 && rxBot > 1e-3) {
			tris.push([b0, t0, t1], [b0, t1, b1]);
		} else if (rxBot > 1e-3) {
			tris.push([b0, topCenter, b1]);
		} else if (rxTop > 1e-3) {
			tris.push([botCenter, t0, t1]);
		}
	}
	return orientOutwardConvex(tris);
}

function buildRingOrTorusTris(majorR: number, tubeR: number, segsU = 22, segsV = 10): Array<readonly [Vec3, Vec3, Vec3]> {
	const tris: Array<readonly [Vec3, Vec3, Vec3]> = [];
	const rMaj = Math.max(0.12, majorR);
	const rTube = Math.max(0.04, Math.min(rMaj * 0.45, tubeR));
	const pt = (u: number, v: number): Vec3 => {
		const cu = Math.cos(u), su = Math.sin(u);
		const cv = Math.cos(v), sv = Math.sin(v);
		return [(rMaj + rTube * cv) * cu, rTube * sv, (rMaj + rTube * cv) * su];
	};
	for (let i = 0; i < segsU; i++) {
		const u0 = (i / segsU) * Math.PI * 2;
		const u1 = ((i + 1) / segsU) * Math.PI * 2;
		const uMid = (u0 + u1) * 0.5;
		const tubeCenter: Vec3 = [rMaj * Math.cos(uMid), 0, rMaj * Math.sin(uMid)];

		for (let j = 0; j < segsV; j++) {
			const v0 = (j / segsV) * Math.PI * 2;
			const v1 = ((j + 1) / segsV) * Math.PI * 2;
			const p00 = pt(u0, v0), p10 = pt(u1, v0), p11 = pt(u1, v1), p01 = pt(u0, v1);

			for (const tri of [[p00, p10, p11] as const, [p00, p11, p01] as const]) {
				const cen: Vec3 = [(tri[0][0] + tri[1][0] + tri[2][0]) / 3, (tri[0][1] + tri[1][1] + tri[2][1]) / 3, (tri[0][2] + tri[1][2] + tri[2][2]) / 3];
				const n = cross3(sub3(tri[1], tri[0]), sub3(tri[2], tri[0]));
				tris.push(dot3(n, sub3(cen, tubeCenter)) >= 0 ? tri : [tri[0], tri[2], tri[1]]);
			}
		}
	}
	return tris;
}

function buildSphereTris(rx: number, ry: number, rz: number, rings = 12, sectors = 18): Array<readonly [Vec3, Vec3, Vec3]> {
	const tris: Array<readonly [Vec3, Vec3, Vec3]> = [];
	const ax = Math.max(0.06, rx), ay = Math.max(0.06, ry), az = Math.max(0.06, rz);
	const pt = (lat: number, lon: number): Vec3 => [
		ax * Math.cos(lat) * Math.cos(lon),
		ay * Math.sin(lat),
		az * Math.cos(lat) * Math.sin(lon),
	];
	for (let i = 0; i < rings; i++) {
		const lat0 = -Math.PI / 2 + (i / rings) * Math.PI;
		const lat1 = -Math.PI / 2 + ((i + 1) / rings) * Math.PI;
		for (let j = 0; j < sectors; j++) {
			const lon0 = (j / sectors) * Math.PI * 2;
			const lon1 = ((j + 1) / sectors) * Math.PI * 2;
			const p00 = pt(lat0, lon0), p10 = pt(lat0, lon1), p11 = pt(lat1, lon1), p01 = pt(lat1, lon0);
			if (i > 0) {
				tris.push([p00, p11, p10]);
			}
			if (i < rings - 1) {
				tris.push([p00, p01, p11]);
			}
		}
	}
	return orientOutwardConvex(tris);
}

function buildBladeTris(size: Vec3): Array<readonly [Vec3, Vec3, Vec3]> {
	const count = 10;
	const tris: Array<readonly [Vec3, Vec3, Vec3]> = [];
	const radius = Math.max(0.25, Math.max(size[0], size[2] || size[0]));
	const hub = buildCylinderOrConeTris(radius * 0.24, radius * 0.24, radius * 0.24, radius * 0.24, Math.max(0.18, size[1] * 0.45), 14);
	for (const hTri of hub) {
		tris.push(hTri);
	}
	const bladeLen = radius * 0.72;
	const bladeThick = Math.max(0.04, size[1] * 0.14);
	const bladeChord = Math.max(0.08, radius * 0.22);
	const single = buildBoxTris([bladeLen, bladeThick, bladeChord]);
	for (let k = 0; k < count; k++) {
		const ang = (k / count) * 360;
		for (const tri of single) {
			tris.push([
				rotateXYZ([tri[0][0] + radius * 0.56, tri[0][1], tri[0][2]], [24, ang, 0]),
				rotateXYZ([tri[1][0] + radius * 0.56, tri[1][1], tri[1][2]], [24, ang, 0]),
				rotateXYZ([tri[2][0] + radius * 0.56, tri[2][1], tri[2][2]], [24, ang, 0]),
			]);
		}
	}
	return tris;
}

export class LumiFigure3DRenderer {
	private yawDeg: number;
	private pitchDeg: number;
	private zoom: number;
	private explode: number;
	private autoRotate: boolean;
	private rafId: number | undefined;
	private dragging = false;
	private lastDrag = [0, 0];
	private labelEls: Array<{ el: HTMLElement; label: ProjectedLabel }> = [];

	constructor(
		private readonly canvas: HTMLCanvasElement,
		private readonly overlayLayer: HTMLElement,
		private readonly spec: ILumiFigure3DSpec,
		private readonly width: number,
		private readonly height: number,
	) {
		this.yawDeg = spec.camera?.yaw ?? 34;
		this.pitchDeg = spec.camera?.pitch ?? 20;
		this.zoom = Math.max(0.6, Math.min(1.6, spec.camera?.zoom ?? 1.0));
		this.explode = Math.max(0, Math.min(1, spec.explode ?? 0));
		this.autoRotate = spec.autoRotate !== false;

		const dpr = Math.min(window.devicePixelRatio || 1, 2);
		this.canvas.width = Math.round(width * dpr);
		this.canvas.height = Math.round(height * dpr);
		this.canvas.style.width = `${width}px`;
		this.canvas.style.height = `${height}px`;

		this.bindInteraction();
		this.renderFrame();
		this.startLoop();
	}

	setExplode(value: number): void {
		this.explode = Math.max(0, Math.min(1, value));
		this.renderFrame();
	}

	setAutoRotate(enabled: boolean): void {
		this.autoRotate = enabled;
	}

	private bindInteraction(): void {
		this.canvas.addEventListener('pointerdown', (e: PointerEvent) => {
			this.dragging = true;
			this.lastDrag = [e.clientX, e.clientY];
			this.canvas.setPointerCapture(e.pointerId);
		});
		this.canvas.addEventListener('pointermove', (e: PointerEvent) => {
			if (!this.dragging) {
				return;
			}
			const dx = e.clientX - this.lastDrag[0];
			const dy = e.clientY - this.lastDrag[1];
			this.lastDrag = [e.clientX, e.clientY];
			this.yawDeg += dx * 0.65;
			this.pitchDeg = Math.max(-75, Math.min(75, this.pitchDeg + dy * 0.5));
			this.renderFrame();
		});
		this.canvas.addEventListener('pointerup', () => {
			this.dragging = false;
		});
		this.canvas.addEventListener('wheel', (e: WheelEvent) => {
			e.preventDefault();
			this.zoom = Math.max(0.5, Math.min(2.4, this.zoom * (e.deltaY > 0 ? 0.94 : 1.06)));
			this.renderFrame();
		}, { passive: false });
	}

	private startLoop(): void {
		const tick = () => {
			if (this.autoRotate && !this.dragging) {
				this.yawDeg = (this.yawDeg + 0.42) % 360;
				this.renderFrame();
			}
			this.rafId = window.requestAnimationFrame(tick);
		};
		this.rafId = window.requestAnimationFrame(tick);
	}

	private buildWorldScene(): { faces: TriFace[]; labels: ProjectedLabel[] } {
		const faces: TriFace[] = [];
		const labels: ProjectedLabel[] = [];

		let cx = 0, cy = 0, cz = 0;
		for (const p of this.spec.parts) {
			cx += p.pos[0]; cy += p.pos[1]; cz += p.pos[2];
		}
		const n = Math.max(1, this.spec.parts.length);
		const centroid: Vec3 = [cx / n, cy / n, cz / n];

		for (let i = 0; i < this.spec.parts.length; i++) {
			const p = this.spec.parts[i];
			const s: Vec3 = [
				Math.max(0.06, Math.abs(p.size[0] || 0.8)),
				Math.max(0.06, Math.abs(p.size[1] || 0.8)),
				Math.max(0.06, Math.abs(p.size[2] || p.size[0] || 0.8)),
			];

			let localTris: Array<readonly [Vec3, Vec3, Vec3]>;
			switch (p.shape) {
				case 'cylinder':
					localTris = buildCylinderOrConeTris(s[0], s[2], s[0], s[2], s[1]);
					break;
				case 'cone':
					localTris = buildCylinderOrConeTris(0.002, 0.002, s[0], s[2], s[1]);
					break;
				case 'sphere':
					localTris = buildSphereTris(s[0], s[1], s[2]);
					break;
				case 'torus':
				case 'ring':
					localTris = buildRingOrTorusTris(s[0], Math.max(0.05, Math.min(s[0] * 0.3, s[1] * 0.25)));
					break;
				case 'blade':
					localTris = buildBladeTris(s);
					break;
				case 'box':
				default:
					localTris = buildBoxTris(s);
					break;
			}

			// Radial explode offset; fallback deterministic separation if coincident at origin
			let offsetFromCenter = sub3(p.pos, centroid);
			if (this.spec.parts.length > 1 && Math.hypot(offsetFromCenter[0], offsetFromCenter[1], offsetFromCenter[2]) < 1e-4) {
				const spread = (i - (this.spec.parts.length - 1) / 2) * 0.9;
				offsetFromCenter = [spread, 0, 0];
			}
			const explodedPos = add3(p.pos, mul3(offsetFromCenter, this.explode * 1.45));
			const rgb = parseHexRgb(p.color);
			const opacity = Math.max(0.18, Math.min(1, p.opacity ?? 1));
			const metalness = Math.max(0, Math.min(1, p.metalness ?? 0.55));
			const doubleSided = p.shape === 'blade' || opacity < 0.99;

			for (const tri of localTris) {
				faces.push({
					a: add3(rotateXYZ(tri[0], p.rot), explodedPos),
					b: add3(rotateXYZ(tri[1], p.rot), explodedPos),
					c: add3(rotateXYZ(tri[2], p.rot), explodedPos),
					baseRgb: rgb,
					opacity,
					metalness,
					doubleSided,
				});
			}

			if (p.label) {
				labels.push({
					text: p.label,
					world: explodedPos,
				});
			}
		}

		for (const arr of this.spec.arrows3d ?? []) {
			if (arr.label) {
				labels.push({
					text: arr.label,
					world: mul3(add3(arr.from, arr.to), 0.5),
				});
			}
		}

		return { faces, labels };
	}

	private renderFrame(): void {
		const ctx = this.canvas.getContext('2d');
		if (!ctx) {
			return;
		}
		const dpr = Math.min(window.devicePixelRatio || 1, 2);
		ctx.save();
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		ctx.clearRect(0, 0, this.width, this.height);

		const { faces, labels } = this.buildWorldScene();
		if (faces.length === 0) {
			ctx.restore();
			return;
		}

		// Compute true world AABB & bounding sphere so ANY part scale or explode fits comfortably
		let minX = Infinity, minY = Infinity, minZ = Infinity;
		let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
		const visit = (v: Vec3) => {
			if (v[0] < minX) minX = v[0];
			if (v[1] < minY) minY = v[1];
			if (v[2] < minZ) minZ = v[2];
			if (v[0] > maxX) maxX = v[0];
			if (v[1] > maxY) maxY = v[1];
			if (v[2] > maxZ) maxZ = v[2];
		};
		for (const f of faces) {
			visit(f.a);
			visit(f.b);
			visit(f.c);
		}
		for (const arr of this.spec.arrows3d ?? []) {
			visit(arr.from);
			visit(arr.to);
		}

		const worldCenter: Vec3 = [(minX + maxX) * 0.5, (minY + maxY) * 0.5, (minZ + maxZ) * 0.5];
		let maxDistSq = 0.25;
		for (const f of faces) {
			for (const pt of [f.a, f.b, f.c]) {
				const d = sub3(pt, worldCenter);
				const sq = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
				if (sq > maxDistSq) {
					maxDistSq = sq;
				}
			}
		}
		const boundRadius = Math.max(0.35, Math.sqrt(maxDistSq));
		const distCam = boundRadius * 3.5;
		const nearDenom = boundRadius * 0.75;
		// Side gutters stay clear for callout pills. Bottom gutter stays clear of the toolbar.
		const gutterX = 116;
		const safeLeft = gutterX;
		const safeRight = Math.max(safeLeft + 80, this.width - gutterX);
		const safeTop = 14;
		const safeBottom = Math.max(safeTop + 80, this.height - 50);
		const safeCx = (safeLeft + safeRight) * 0.5;
		const safeCy = (safeTop + safeBottom) * 0.5;
		const centerX = this.width * 0.5;

		const yaw = (this.yawDeg * Math.PI) / 180;
		const pitch = (this.pitchDeg * Math.PI) / 180;
		const cy = Math.cos(yaw), sy = Math.sin(yaw);
		const cp = Math.cos(pitch), sp = Math.sin(pitch);

		const toCam = (v: Vec3): Vec3 => {
			const c = sub3(v, worldCenter);
			const x1 = c[0] * cy + c[2] * sy;
			const z1 = -c[0] * sy + c[2] * cy;
			const y2 = c[1] * cp - z1 * sp;
			const z2 = c[1] * sp + z1 * cp;
			return [x1, y2, z2];
		};

		const unscaled = (c: Vec3): { x: number; y: number } => {
			const p = distCam / Math.max(nearDenom, distCam - c[2]);
			return { x: c[0] * p, y: -c[1] * p };
		};

		let maxAbsX = 1;
		let maxAbsY = 1;
		const consider = (v: Vec3) => {
			const u = unscaled(toCam(v));
			if (Number.isFinite(u.x) && Math.abs(u.x) > maxAbsX) {
				maxAbsX = Math.abs(u.x);
			}
			if (Number.isFinite(u.y) && Math.abs(u.y) > maxAbsY) {
				maxAbsY = Math.abs(u.y);
			}
		};
		for (const f of faces) {
			consider(f.a);
			consider(f.b);
			consider(f.c);
		}
		for (const arr of this.spec.arrows3d ?? []) {
			consider(arr.from);
			consider(arr.to);
		}
		const floorY = minY - boundRadius * 0.14;
		for (let i = 0; i <= 24; i++) {
			const ang = (i / 24) * Math.PI * 2;
			consider([worldCenter[0] + Math.cos(ang) * boundRadius * 0.92, floorY, worldCenter[2] + Math.sin(ang) * boundRadius * 0.92]);
		}

		const halfW = (safeRight - safeLeft) * 0.46;
		const halfH = (safeBottom - safeTop) * 0.46;
		const scale = Math.min(halfW / maxAbsX, halfH / maxAbsY) * this.zoom;

		const proj = (c: Vec3): { sx: number; sy: number; z: number } => {
			const u = unscaled(c);
			return {
				sx: safeCx + u.x * scale,
				sy: safeCy + u.y * scale,
				z: c[2],
			};
		};

		// Draw subtle studio floor turntable ring under the assembly
		ctx.save();
		ctx.beginPath();
		for (let i = 0; i <= 32; i++) {
			const ang = (i / 32) * Math.PI * 2;
			const fp = proj(toCam([worldCenter[0] + Math.cos(ang) * boundRadius * 0.92, floorY, worldCenter[2] + Math.sin(ang) * boundRadius * 0.92]));
			if (i === 0) ctx.moveTo(fp.sx, fp.sy);
			else ctx.lineTo(fp.sx, fp.sy);
		}
		ctx.setLineDash([4, 4]);
		ctx.strokeStyle = 'rgba(51, 128, 255, 0.22)';
		ctx.lineWidth = 1.2;
		ctx.stroke();
		ctx.restore();

		const lightKey = norm3([0.55, 0.78, 0.45]);
		const lightRim = norm3([-0.6, 0.25, -0.75]);

		const drawList: Array<{ p0: { sx: number; sy: number }; p1: { sx: number; sy: number }; p2: { sx: number; sy: number }; depth: number; fill: string; stroke: string }> = [];

		for (const f of faces) {
			const ca = toCam(f.a);
			const cb = toCam(f.b);
			const cc = toCam(f.c);
			let nVec = cross3(sub3(cb, ca), sub3(cc, ca));
			if (!f.doubleSided && nVec[2] <= 0) {
				continue;
			}
			if (f.doubleSided && nVec[2] < 0) {
				nVec = mul3(nVec, -1);
			}
			const nUnit = norm3(nVec);
			const diff = Math.max(0, dot3(nUnit, lightKey));
			const rim = Math.max(0, dot3(nUnit, lightRim)) * 0.35;
			const viewDir: Vec3 = [0, 0, 1];
			const halfVec = norm3(add3(lightKey, viewDir));
			const spec = Math.pow(Math.max(0, dot3(nUnit, halfVec)), 18) * (0.2 + 0.55 * f.metalness);

			const shade = 0.28 + diff * 0.65 + rim;
			const r = Math.min(255, Math.round(f.baseRgb[0] * shade + 255 * spec));
			const g = Math.min(255, Math.round(f.baseRgb[1] * shade + 255 * spec));
			const b = Math.min(255, Math.round(f.baseRgb[2] * shade + 255 * spec));

			const p0 = proj(ca);
			const p1 = proj(cb);
			const p2 = proj(cc);

			// Safety guard against degenerate exploded screen projections
			const maxExtent = Math.max(this.width, this.height) * 2.5;
			if (
				!Number.isFinite(p0.sx) || !Number.isFinite(p0.sy) ||
				Math.abs(p0.sx - centerX) > maxExtent || Math.abs(p0.sy - safeCy) > maxExtent ||
				Math.abs(p1.sx - centerX) > maxExtent || Math.abs(p1.sy - safeCy) > maxExtent ||
				Math.abs(p2.sx - centerX) > maxExtent || Math.abs(p2.sy - safeCy) > maxExtent
			) {
				continue;
			}

			const depth = (ca[2] + cb[2] + cc[2]) / 3;
			drawList.push({
				p0,
				p1,
				p2,
				depth,
				fill: `rgba(${r}, ${g}, ${b}, ${f.opacity.toFixed(2)})`,
				stroke: `rgba(${Math.max(0, r - 20)}, ${Math.max(0, g - 20)}, ${Math.max(0, b - 20)}, ${(f.opacity * 0.42).toFixed(2)})`,
			});
		}

		drawList.sort((a, b) => a.depth - b.depth);
		for (const tri of drawList) {
			ctx.beginPath();
			ctx.moveTo(tri.p0.sx, tri.p0.sy);
			ctx.lineTo(tri.p1.sx, tri.p1.sy);
			ctx.lineTo(tri.p2.sx, tri.p2.sy);
			ctx.closePath();
			ctx.fillStyle = tri.fill;
			ctx.fill();
			ctx.lineWidth = 0.6;
			ctx.strokeStyle = tri.stroke;
			ctx.stroke();
		}

		for (const arr of this.spec.arrows3d ?? []) {
			const c0 = toCam(arr.from);
			const c1 = toCam(arr.to);
			const p0 = proj(c0);
			const p1 = proj(c1);
			const ang = Math.atan2(p1.sy - p0.sy, p1.sx - p0.sx);
			const col = arr.color || '#3380FF';
			ctx.beginPath();
			ctx.moveTo(p0.sx, p0.sy);
			ctx.lineTo(p1.sx, p1.sy);
			ctx.strokeStyle = col;
			ctx.lineWidth = 2.4;
			ctx.stroke();

			ctx.beginPath();
			ctx.moveTo(p1.sx, p1.sy);
			ctx.lineTo(p1.sx - Math.cos(ang - 0.45) * 9, p1.sy - Math.sin(ang - 0.45) * 9);
			ctx.lineTo(p1.sx - Math.cos(ang + 0.45) * 9, p1.sy - Math.sin(ang + 0.45) * 9);
			ctx.closePath();
			ctx.fillStyle = col;
			ctx.fill();
		}

		// Sync pinned HTML callouts + draw crisp leader lines with 2D de-overlap
		if (this.labelEls.length !== labels.length) {
			while (this.overlayLayer.firstChild) {
				this.overlayLayer.removeChild(this.overlayLayer.firstChild);
			}
			this.labelEls = labels.map(l => {
				const tag = document.createElement('div');
				tag.className = 'lumi-3d-callout';
				tag.textContent = l.text;
				this.overlayLayer.appendChild(tag);
				return { el: tag, label: l };
			});
		}

		let meshMinX = Infinity, meshMinY = Infinity, meshMaxX = -Infinity, meshMaxY = -Infinity;
		for (const tri of drawList) {
			for (const p of [tri.p0, tri.p1, tri.p2]) {
				if (p.sx < meshMinX) meshMinX = p.sx;
				if (p.sy < meshMinY) meshMinY = p.sy;
				if (p.sx > meshMaxX) meshMaxX = p.sx;
				if (p.sy > meshMaxY) meshMaxY = p.sy;
			}
		}
		if (!Number.isFinite(meshMinX)) {
			meshMinX = safeLeft;
			meshMaxX = safeRight;
			meshMinY = safeTop;
			meshMaxY = safeBottom;
		}

		type CalloutSlot = { ax: number; ay: number; x: number; y: number; hw: number; hh: number; itemIdx: number };
		const leftCol: CalloutSlot[] = [];
		const rightCol: CalloutSlot[] = [];
		this.labelEls.forEach((item, idx) => {
			const pt = proj(toCam(item.label.world));
			const hw = Math.min(78, Math.max(34, item.label.text.length * 3.6 + 12));
			const slot: CalloutSlot = { ax: pt.sx, ay: pt.sy, x: 0, y: 0, hw, hh: 11, itemIdx: idx };
			(pt.sx <= (meshMinX + meshMaxX) * 0.5 ? leftCol : rightCol).push(slot);
		});

		const minLabelY = 16;
		const maxLabelY = this.height - 48;
		const stackColumn = (col: CalloutSlot[], side: 'left' | 'right') => {
			col.sort((a, b) => a.ay - b.ay);
			const rowH = 26;
			const total = col.length * rowH;
			let y = (meshMinY + meshMaxY) * 0.5 - total * 0.5 + rowH * 0.5;
			y = Math.max(minLabelY, Math.min(y, maxLabelY - total + rowH * 0.5));
			for (const p of col) {
				const preferred = side === 'left'
					? safeLeft - p.hw - 8
					: safeRight + p.hw + 8;
				p.x = Math.max(p.hw + 4, Math.min(this.width - p.hw - 4, preferred));
				p.y = Math.max(minLabelY, Math.min(maxLabelY, y));
				y += rowH;
			}
		};
		stackColumn(leftCol, 'left');
		stackColumn(rightCol, 'right');
		const placed = leftCol.concat(rightCol);

		for (const p of placed) {
			ctx.beginPath();
			ctx.moveTo(p.ax, p.ay);
			ctx.lineTo(p.x, p.y);
			ctx.strokeStyle = 'rgba(51, 128, 255, 0.55)';
			ctx.lineWidth = 1.1;
			ctx.stroke();

			ctx.beginPath();
			ctx.arc(p.ax, p.ay, 2.5, 0, Math.PI * 2);
			ctx.fillStyle = '#3380FF';
			ctx.fill();

			const item = this.labelEls[p.itemIdx];
			item.el.style.transform = `translate3d(${Math.round(p.x)}px, ${Math.round(p.y)}px, 0) translate(-50%, -50%)`;
		}

		ctx.restore();
	}

	dispose(): void {
		if (this.rafId !== undefined) {
			window.cancelAnimationFrame(this.rafId);
			this.rafId = undefined;
		}
		while (this.overlayLayer.firstChild) {
			this.overlayLayer.removeChild(this.overlayLayer.firstChild);
		}
		this.labelEls = [];
	}
}
