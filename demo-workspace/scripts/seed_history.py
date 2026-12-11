#!/usr/bin/env python3
"""Give the demo repository a believable multi-author git history.

Familiarity f (PRD §3.1) is measured from `git blame`: the share of a ticket's lines last written
by the engineer. This script builds history so that share matches each ticket's preset: teammates
write the top of each file, the presenter later appends the rest.

Usage: seed_history.py <demo repo directory>   (the directory must not have a .git yet)
"""

import json
import os
import subprocess
import sys
from pathlib import Path

ME = ("You", "you@shopcore.dev")
TEAM = {
    "catalog": ("Priya Raman", "priya@shopcore.dev"),
    "auth": ("Arjun Mehta", "arjun@shopcore.dev"),
    "checkout": ("Meera Iyer", "meera@shopcore.dev"),
    "config": ("Dev Patel", "dev@shopcore.dev"),
    "shipping": ("Kabir Shah", "kabir@shopcore.dev"),
    "tests": ("Lina Gomez", "lina@shopcore.dev"),
}


def git(repo, *args, author=None, date=None):
	env = dict(os.environ)
	if author:
		env.update(GIT_AUTHOR_NAME=author[0], GIT_AUTHOR_EMAIL=author[1], GIT_COMMITTER_NAME=author[0], GIT_COMMITTER_EMAIL=author[1])
	if date:
		env.update(GIT_AUTHOR_DATE=date, GIT_COMMITTER_DATE=date)
	return subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True, text=True, env=env).stdout


def commit(repo, paths, message, author, date):
	git(repo, "add", "--", *paths)
	git(repo, "commit", "-q", "--no-verify", "-m", message, author=author, date=date)


def main():
	repo = Path(sys.argv[1]).resolve()
	if (repo / ".git").exists():
		sys.exit(f"{repo} already has a .git")
	tickets = [json.loads(p.read_text()) for p in sorted((repo / ".lumi" / "tickets").glob("TICKET-*.json"))]

	# How many trailing lines of each ticket file the presenter wrote.
	full = {}
	mine = {}
	for ticket in tickets:
		target = ticket["preset"]["familiarity"]
		files = ticket["files"]
		lines = {f: (repo / f).read_text().splitlines(keepends=True) for f in files}
		total = sum(len(v) for v in lines.values())
		wanted = round(target * total)
		share = {f: round(target * len(lines[f])) for f in files}
		largest = max(files, key=lambda f: len(lines[f]))
		share[largest] += wanted - sum(share.values())
		for f in files:
			full[f] = lines[f]
			mine[f] = max(0, min(len(lines[f]) - 1, share[f]))

	git(repo, "init", "-q", "-b", "main")
	git(repo, "config", "user.name", ME[0])
	git(repo, "config", "user.email", ME[1])
	git(repo, "config", "commit.gpgsign", "false")

	# Teammates write the top part of every ticket file first.
	for f, lines in full.items():
		(repo / f).write_text("".join(lines[: len(lines) - mine[f]]))

	every = [str(p.relative_to(repo)) for p in repo.rglob("*") if p.is_file() and ".git" not in p.parts]
	scaffolding = [p for p in every if not p.startswith(("shopcore/catalog", "shopcore/auth", "shopcore/checkout", "shopcore/config", "shopcore/shipping", "tests/"))]
	commit(repo, scaffolding, "Project skeleton, tickets and CODEOWNERS", TEAM["config"], "2026-10-01T10:00:00+05:30")
	commit(repo, ["shopcore/catalog"], "Catalog repository and pagination interface", TEAM["catalog"], "2026-10-06T11:30:00+05:30")
	commit(repo, ["shopcore/auth"], "Token signing and admin route stubs", TEAM["auth"], "2026-10-09T15:10:00+05:30")
	commit(repo, ["shopcore/checkout"], "Checkout service and inventory store", TEAM["checkout"], "2026-10-14T09:45:00+05:30")
	commit(repo, ["shopcore/config"], "Settings dataclass", TEAM["config"], "2026-10-16T16:20:00+05:30")
	commit(repo, ["shopcore/shipping"], "Shipping quotes from the carrier API", TEAM["shipping"], "2026-10-18T10:15:00+05:30")
	commit(repo, ["tests"], "Acceptance tests for the sprint tickets", TEAM["tests"], "2026-10-20T12:00:00+05:30")

	# Then the presenter finishes them.
	for f, lines in full.items():
		(repo / f).write_text("".join(lines))
	commit(repo, list(full), "Finish ticket scaffolding", ME, "2026-11-02T18:05:00+05:30")
	git(repo, "tag", "demo-start")

	# Check the familiarity each ticket now shows.
	for ticket in tickets:
		mine_lines = total = 0
		for f in ticket["files"]:
			for line in git(repo, "blame", "--line-porcelain", "--", f).splitlines():
				if line.startswith("author-mail "):
					total += 1
					mine_lines += line == f"author-mail <{ME[1]}>"
		print(f"  {ticket['id']}: familiarity from git blame {mine_lines / total:.2f} (preset {ticket['preset']['familiarity']:.2f})")


if __name__ == "__main__":
	main()
