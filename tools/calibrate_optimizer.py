#!/usr/bin/env python3
"""Calibrate the J(a) optimizer's hyperparameters (PRD §3.5) against the demo behaviour (PRD §6).

Every formula below is copied verbatim from PRD §3. Only the hyperparameters are fitted. With the
PRD's original values the scenarios land in the wrong bands (Scenario 2 in Partial-Light instead of
Partial-Mid, the boilerplate bonus in Teach instead of Do), so this script searches for values that
reproduce the intended behaviour, with safety margins, and checks that they survive small changes.

The TypeScript optimizer (lumi-ide/src/vs/workbench/contrib/lumi/common/lumiAdaptiveOptimizer.ts)
uses the values this script writes to calibrated_params.json, and its unit tests lock the outcomes.

Usage:  python3 tools/calibrate_optimizer.py            (fit, about 3-5 minutes)
        python3 tools/calibrate_optimizer.py --check    (re-evaluate calibrated_params.json only)
"""

import argparse
import json
import math
import sys
from pathlib import Path

import numpy as np
from scipy.optimize import differential_evolution

HERE = Path(__file__).resolve().parent
OUT = HERE / 'calibrated_params.json'

# ---------------------------------------------------------------------------------------------
# Conventions fixed for the demo (documented in PRD §6)
# ---------------------------------------------------------------------------------------------
T0 = 1.0                 # baseline duration in days (2 story points at 0.5 d/SP)
TAU = 0.12               # softplus smoothing, PRD §3.5
FAIL_DT = 2 / 24         # a failed test run costs 2 simulated hours of slack
TIME_DT = 4 / 24         # the "+4h" telemetry button
EDGES = (0.30, 0.45, 0.60, 0.75)
BAND_NAMES = ('Teach', 'Partial-Light', 'Partial-Mid', 'Partial-Heavy', 'Do')

PRD_V1 = dict(eta=0.72, alpha_s=0.90, alpha_f=0.60, w_l=1.45, w_r=1.35, w_psi=0.85,
              sigma=0.34, gamma_halluc=0.72, lambda0=0.10, kappa=0.90, theta=1.2, theta_p0=2.0)
NAMES = list(PRD_V1.keys())

# PRD §6 presets (psi starts at 0, B_total = 1)
S1 = dict(s=0.45, f=0.45, R=0.25, t_dead=2.5, psi=0.0, b_rem=0.80, p0=False)
S2 = dict(s=0.40, f=0.20, R=0.85, t_dead=1.8, psi=0.0, b_rem=0.65, p0=False)
S3 = dict(s=0.35, f=0.25, R=0.90, t_dead=0.3, psi=0.0, b_rem=0.70, p0=True)
SB = dict(s=0.90, f=0.90, R=0.10, t_dead=1.5, psi=0.0, b_rem=0.80, p0=False)


def band(a):
	for i, edge in enumerate(EDGES):
		if i < 3 and a < edge:
			return i
		if i == 3 and a <= edge:
			return 3
	return 4


# ---------------------------------------------------------------------------------------------
# PRD §3, verbatim
# ---------------------------------------------------------------------------------------------
def softplus(x, tau=TAU):
	return tau * np.logaddexp(0.0, x / tau)


def objective(a, p, st):
	"""J(a) and its terms on a grid of a. p is a dict of hyperparameters."""
	s, f, R, t_dead, psi, b_rem = st['s'], st['f'], st['R'], st['t_dead'], st['psi'], st['b_rem']
	theta = p['theta_p0'] if st['p0'] else p['theta']
	t_human = T0 * (1 + p['alpha_s'] * (1 - s) + p['alpha_f'] * (1 - f))
	t_a = t_human * (1 - p['eta'] * a)
	dt_learn = t_human * p['eta'] * (1 - a)
	a_zpd = min(max(0.52 - 0.50 * s - 0.22 * f + 0.28 * psi, 0.0), 0.62)
	learning = (1 - 0.85 * s) * (1 - 0.45 * f) * (1 - 0.92 * a) \
		* np.exp(-((a - a_zpd) ** 2) / (2 * p['sigma'] ** 2)) \
		* np.maximum(0.25, 1 - 0.55 * psi * (1 - a))
	over = softplus(t_a - t_dead)
	c_deadline = theta * over + 0.45 * theta * over ** 2
	c_risk = R * ((1 - a) ** 2 * (1 - 0.65 * s - 0.35 * f) + a ** 2 * p['gamma_halluc'] * (1 - 0.55 * s))
	lam = p['lambda0'] * (1.0 / max(b_rem, 0.05)) ** p['kappa']
	c_thrash = p['w_psi'] * psi * (1 - a) ** 2
	return p['w_l'] * learning - c_deadline - p['w_r'] * c_risk - lam * dt_learn - c_thrash


def solve(p, st, grid):
	j = objective(grid, p, st)
	i = int(np.argmax(j))   # first maximum: ties go to the lower a, as in the TypeScript solver
	return float(grid[i]), j


# §3.4 online updates
def on_fail(st):
	st = dict(st)
	st['s'] = max(0.10, st['s'] - 0.07)
	st['psi'] = min(1.0, st['psi'] + 0.22)
	st['t_dead'] = max(0.10, st['t_dead'] - FAIL_DT)
	return st


def on_pass(st):
	st = dict(st)
	st['s'] = min(0.95, st['s'] + 0.11)
	st['psi'] = max(0.0, st['psi'] - 0.35)
	return st


def on_time(st, dt=TIME_DT):
	st = dict(st)
	st['t_dead'] = max(0.10, st['t_dead'] - dt)
	return st


def outcomes(p, grid):
	"""Everything the demo shows, with the asymmetric hysteresis of §3.4."""
	o = {}
	a, _ = solve(p, S1, grid); o['S1'] = a
	st = on_fail(S1); raw, _ = solve(p, st, grid); a1 = max(a, raw); o['S1+F'] = a1
	st = on_fail(st); raw, _ = solve(p, st, grid); a2 = max(a1, raw); o['S1+F+F'] = a2
	stp = on_pass(st); raw, _ = solve(p, stp, grid); o['S1+F+F+P'] = max(raw, a2 - 0.18)
	stpp = on_pass(stp); raw, _ = solve(p, stpp, grid); o['S1+F+F+P+P'] = max(raw, o['S1+F+F+P'] - 0.18)
	a, j2 = solve(p, S2, grid); o['S2'] = a
	o['S2 lead over a=0'] = float(np.max(j2) - j2[0])
	o['S2 lead over a=1'] = float(np.max(j2) - j2[-1])
	raw, _ = solve(p, on_pass(S2), grid); o['S2+P'] = max(raw, a - 0.18)
	a, _ = solve(p, S3, grid); o['S3'] = a
	a, jb = solve(p, SB, grid); o['Bonus'] = a
	low = grid <= 0.75
	o['Bonus lead over best a<=0.75'] = float(np.max(jb) - np.max(jb[low]))
	for b in (0.6, 0.45, 0.3, 0.15):
		st = dict(S1); st['b_rem'] = b
		o[f'S1@B{int(b * 100)}'] = solve(p, st, grid)[0]
	return o


def margin(a):
	return min(abs(a - e) for e in EDGES)


# ---------------------------------------------------------------------------------------------
# Targets
# ---------------------------------------------------------------------------------------------
HARD_BANDS = {'S1': 0, 'S1+F+F': 1, 'S2': 2, 'S3': 4, 'Bonus': 4, 'S1@B60': 0}
SOFT = {'S1': 0.18, 'S1+F+F': 0.38, 'S2': 0.55, 'S3': 0.85, 'Bonus': 0.92}


def violations(o):
	v = []
	for k, b in HARD_BANDS.items():
		if band(o[k]) != b:
			v.append(f'{k} in {BAND_NAMES[band(o[k])]}, wants {BAND_NAMES[b]}')
	# S1+F is deliberately not here: after one failed test the PRD's ZPD target itself
	# (0.52 - 0.50s - 0.22f + 0.28psi) sits at 0.29, so every fit puts a* at about 0.31, just over
	# the Teach line. That comes from a formula we keep verbatim, not from the hyperparameters; the
	# demo narrates it ("the first failure tips it into Partial-Light, the second confirms it").
	for k in ('S1', 'S1+F+F', 'S2'):
		if margin(o[k]) < 0.03:
			v.append(f'{k} = {o[k]:.3f} is within 0.03 of a band edge')
	for k in ('S3', 'Bonus'):
		if o[k] < 0.80:
			v.append(f'{k} = {o[k]:.3f} is too close to Partial-Heavy')
	if o['S2 lead over a=0'] < 0.03 or o['S2 lead over a=1'] < 0.03:
		v.append('S2 optimum is not clearly above both ends of the curve')
	if o['Bonus lead over best a<=0.75'] < 0.01:
		v.append('Bonus Do peak is not clearly above the Teach peak')
	if o['S1+F+F+P'] > o['S1+F+F'] or o['S2+P'] > o['S2']:
		v.append('a passed test raises autonomy')
	seq = [o['S1'], o['S1@B60'], o['S1@B45'], o['S1@B30'], o['S1@B15']]
	if any(seq[i + 1] < seq[i] - 1e-9 for i in range(len(seq) - 1)):
		v.append('burning the learning budget lowers autonomy')
	return v


def params_from(x):
	p = dict(zip(NAMES[:-1], x[:-1]))
	p['theta_p0'] = p['theta'] * x[-1]          # P0 weighs deadlines at least as much as normal work
	return p


FIT_GRID = np.linspace(0.0, 1.0, 401)
CHECK_GRID = np.linspace(0.0, 1.0, 2001)
JITTERS = np.random.default_rng(3).uniform(-0.02, 0.02, size=(8, len(NAMES)))
BASE = np.array([PRD_V1[n] for n in NAMES[:-1]] + [PRD_V1['theta_p0'] / PRD_V1['theta']])


def jittered(p, j):
	return {n: p[n] * (1 + j[i]) for i, n in enumerate(NAMES)}


def loss(x):
	p = params_from(x)
	o = outcomes(p, FIT_GRID)
	total = 10.0 * len(violations(o))
	total += sum((o[k] - t) ** 2 * (0.25 if k in ('S3', 'Bonus') else 1.0) for k, t in SOFT.items())
	for j in JITTERS:
		oj = outcomes(jittered(p, j), FIT_GRID)
		total += 0.5 * sum(band(oj[k]) != b for k, b in HARD_BANDS.items())
	total += 0.003 * float(np.sum(((x - BASE) / BASE) ** 2))   # stay near the PRD's values
	return total


def robustness(p, pct, trials=500, seed=42):
	rng = np.random.default_rng(seed)
	ok = 0
	for _ in range(trials):
		j = rng.uniform(-pct, pct, size=len(NAMES))
		oj = outcomes(jittered(p, j), FIT_GRID)
		ok += all(band(oj[k]) == b for k, b in HARD_BANDS.items())
	return ok / trials


def report(p, title):
	o = outcomes(p, CHECK_GRID)
	print(f'\n{title}')
	for k, v in o.items():
		suffix = f'  {BAND_NAMES[band(v)]}' if 'lead' not in k else ''
		print(f'  {k:30s} {v:7.3f}{suffix}')
	v = violations(o)
	print('  violations:', v if v else 'none')
	return o, v


def main():
	ap = argparse.ArgumentParser()
	ap.add_argument('--check', action='store_true', help='only evaluate calibrated_params.json')
	ap.add_argument('--seed', type=int, default=7)
	args = ap.parse_args()

	report(PRD_V1, 'PRD v1 hyperparameters (formulas verbatim)')

	if args.check:
		data = json.loads(OUT.read_text())
		p = data['params']
		o, v = report(p, 'calibrated_params.json')
		print(f'  robustness ±2%: {robustness(p, 0.02):.1%}   ±3%: {robustness(p, 0.03):.1%}')
		return 1 if v else 0

	bounds = [(0.55, 0.85), (0.6, 1.6), (0.4, 1.1), (0.7, 2.2), (0.5, 2.5), (0.3, 1.2),
		(0.17, 0.45), (0.4, 1.4), (0.05, 0.5), (0.5, 1.4), (0.9, 2.6), (1.0, 2.2)]
	res = differential_evolution(loss, bounds, seed=args.seed, maxiter=260, popsize=20,
		tol=1e-10, polish=False, updating='deferred', workers=1)
	p = {k: round(float(v), 3) for k, v in params_from(res.x).items()}
	o, v = report(p, 'Calibrated hyperparameters (rounded to 3 decimals)')
	r2, r3 = robustness(p, 0.02), robustness(p, 0.03)
	print(f'  robustness ±2%: {r2:.1%}   ±3%: {r3:.1%}')
	print('\n  parameter        PRD v1   calibrated')
	for n in NAMES:
		print(f'  {n:14s} {PRD_V1[n]:8.3f} {p[n]:10.3f}')
	if v or r2 < 0.95:
		print('\nCalibration did not meet the hard targets; try another --seed.', file=sys.stderr)
		return 1
	OUT.write_text(json.dumps({
		'note': 'Fitted by tools/calibrate_optimizer.py. Formulas are PRD §3 verbatim; only hyperparameters change.',
		'conventions': {'T0_days': T0, 'tau_days': TAU, 'fail_dt_days': FAIL_DT, 'time_button_days': TIME_DT,
			'bonus_inputs': SB, 'grid_points': len(CHECK_GRID)},
		'prd_v1': PRD_V1,
		'params': p,
		'outcomes': {k: round(val, 4) for k, val in o.items()},
		'robustness': {'jitter_2pct': r2, 'jitter_3pct': r3},
	}, indent=2) + '\n')
	print(f'\nWrote {OUT}')
	return 0


if __name__ == '__main__':
	sys.exit(main())
