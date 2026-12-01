#!/usr/bin/env python3
"""Detect circular dependencies in the repo dependency graph.

Two modes:
  1. CSV-only (default): checks declared deps from CSV files
  2. POM scan (--scan-poms <root>): scans actual Maven POMs, compares
     against CSV declarations, detects undeclared cross-repo deps

Cycles that exist in the actual graph but are broken by the CSV-declared
build order are reported as backward edges (resolved from .m2 at build
time) and do NOT cause failure. Only unbreakable cycles fail.

Usage:
  check-cycles.py --csv a.csv b.csv              # CSV-only
  check-cycles.py --scan-poms /path/to/repos      # POM scan mode
  check-cycles.py                                 # auto-discover CSVs
"""
import csv
import sys
import xml.etree.ElementTree as ET
from collections import defaultdict, deque
from pathlib import Path

NS = '{http://maven.apache.org/POM/4.0.0}'
MAVEN_GROUP = 'io.casehub'
SKIP_PARTS = frozenset({'target', '.git', '.claude', 'node_modules', '.mvn', 'src', '.casehub-packages'})


def load_csv_graph(csv_paths: list[Path]) -> tuple[dict[str, set[str]], list[str]]:
    """Returns (declared deps, build order) from CSV files."""
    declared: dict[str, set[str]] = {}
    order: list[str] = []
    for csv_path in csv_paths:
        if not csv_path.exists():
            continue
        with open(csv_path) as f:
            for row in csv.reader(f):
                if not row or row[0].startswith('#'):
                    continue
                name = row[0].strip()
                deps = {d.strip() for d in row[1:] if d.strip()}
                declared[name] = deps
                order.append(name)
    return declared, order


def discover_repos(root: Path, names: list[str]) -> dict[str, Path]:
    repos = {}
    for name in names:
        p = root / name
        if p.is_dir() and (p / 'pom.xml').exists():
            repos[name] = p
    if 'parent' not in repos:
        p = root / 'parent'
        if p.is_dir():
            repos['parent'] = p
    return repos


def _is_module_pom(pom: Path, repo_root: Path) -> bool:
    for part in pom.relative_to(repo_root).parts[:-1]:
        if part in SKIP_PARTS:
            return False
    return True


def scan_artifacts(repo: Path, group: str = MAVEN_GROUP) -> set[str]:
    arts: set[str] = set()
    for pom in repo.rglob('pom.xml'):
        if not _is_module_pom(pom, repo):
            continue
        try:
            r = ET.parse(pom).getroot()
        except ET.ParseError:
            continue
        aid = r.find(f'{NS}artifactId')
        if aid is not None and aid.text:
            arts.add(aid.text.strip())
    return arts


def scan_deps(repo: Path, group: str = MAVEN_GROUP) -> list[tuple[str, str, str]]:
    results: list[tuple[str, str, str]] = []
    xpaths = [
        f'{NS}dependencies/{NS}dependency',
        f'{NS}profiles/{NS}profile/{NS}dependencies/{NS}dependency',
    ]
    for pom in repo.rglob('pom.xml'):
        if not _is_module_pom(pom, repo):
            continue
        try:
            r = ET.parse(pom).getroot()
        except ET.ParseError:
            continue
        mod_el = r.find(f'{NS}artifactId')
        if mod_el is None or not mod_el.text:
            continue
        mod = mod_el.text.strip()
        for xp in xpaths:
            for dep in r.findall(xp):
                gid = dep.find(f'{NS}groupId')
                aid = dep.find(f'{NS}artifactId')
                scp = dep.find(f'{NS}scope')
                if gid is None or aid is None:
                    continue
                g = (gid.text or '').strip()
                a = (aid.text or '').strip()
                s = (scp.text or 'compile').strip() if scp is not None else 'compile'
                if g == group and a:
                    results.append((mod, a, s))
    return results


def find_cycles(graph: dict[str, set[str]]) -> list[list[str]]:
    cycles: list[list[str]] = []
    visited: set[str] = set()
    stack: set[str] = set()

    def dfs(node: str, path: list[str]) -> None:
        visited.add(node)
        stack.add(node)
        for nb in sorted(graph.get(node, ())):
            if nb not in visited:
                dfs(nb, path + [nb])
            elif nb in stack:
                cycles.append(path[path.index(nb):] + [nb])
        stack.discard(node)

    for n in sorted(graph):
        if n not in visited:
            dfs(n, [n])
    return cycles


def topo_sort(graph: dict[str, set[str]], nodes: set[str]) -> list[str] | None:
    indeg: dict[str, int] = {n: 0 for n in nodes}
    for tgts in graph.values():
        for t in tgts:
            if t in indeg:
                indeg[t] += 1
    q = deque(sorted(n for n, d in indeg.items() if d == 0))
    order: list[str] = []
    while q:
        n = q.popleft()
        order.append(n)
        for nb in sorted(graph.get(n, ())):
            if nb in indeg:
                indeg[nb] -= 1
                if indeg[nb] == 0:
                    q.append(nb)
    return order if len(order) == len(nodes) else None


def check_cycles_with_build_order(actual: dict[str, set[str]], build_order: list[str],
                                   evidence: dict, repos: set[str]) -> tuple[bool, list]:
    """Check for cycles, breaking backward edges using build order."""
    raw_cycles = find_cycles(dict(actual))
    if not raw_cycles:
        order = topo_sort(dict(actual), repos)
        if order:
            print(f'Build order: {" → ".join(order)}')
        print('\n✓ No circular repo dependencies detected')
        return False, []

    position = {name: i for i, name in enumerate(build_order)}

    backward: list[tuple[str, str]] = []
    forward_graph: dict[str, set[str]] = defaultdict(set)
    for src, targets in actual.items():
        for tgt in targets:
            src_pos = position.get(src, len(build_order))
            tgt_pos = position.get(tgt, len(build_order))
            if src_pos < tgt_pos:
                backward.append((src, tgt))
            else:
                forward_graph[src].add(tgt)

    if backward:
        print('Backward edges (resolved from .m2, not reactor):')
        for src, tgt in sorted(backward):
            if evidence:
                for mod, art, scope in evidence.get((src, tgt), []):
                    print(f'  {src}/{mod} → {tgt}/{art} ({scope})')
            else:
                print(f'  {src} → {tgt}')
        print()

    forward_cycles = find_cycles(dict(forward_graph))
    seen: set[frozenset[tuple[str, str]]] = set()
    unique = []
    for c in forward_cycles:
        key = frozenset(zip(c, c[1:]))
        if key not in seen:
            seen.add(key)
            unique.append(c)

    if unique:
        print(f'✗ {len(unique)} unbreakable cycle(s) (not resolved by build order):\n')
        for cyc in unique:
            print(f'  CYCLE: {" → ".join(cyc)}\n')
            if evidence:
                for i in range(len(cyc) - 1):
                    for mod, art, scope in evidence.get((cyc[i], cyc[i + 1]), []):
                        print(f'    {cyc[i]}/{mod} → {art} ({scope})')
            print()
        return True, unique
    else:
        print(f'✓ {len(raw_cycles)} raw cycle(s) found but all broken by CSV build order\n')
        order = topo_sort(dict(forward_graph), repos)
        if order:
            print(f'Effective build order: {" → ".join(order)}')
        return False, []


def main() -> int:
    import argparse
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--csv', nargs='*', default=[], help='CSV files with dependency data')
    parser.add_argument('--scan-poms', metavar='ROOT',
                        help='Root directory containing repo checkouts — scan POMs for actual deps')
    parser.add_argument('--group', default=MAVEN_GROUP,
                        help=f'Maven groupId to scan for (default: {MAVEN_GROUP})')
    args = parser.parse_args()

    # For backward compat: positional arg = --scan-poms
    if not args.scan_poms and not args.csv and len(sys.argv) == 2 and not sys.argv[1].startswith('-'):
        args.scan_poms = sys.argv[1]

    base = Path(__file__).resolve().parent.parent

    csv_paths = [Path(p) for p in args.csv] if args.csv else []
    if not csv_paths:
        core_csv = base / 'parent' / 'build' / 'modules-core.csv'
        apps_csv = base / 'parent' / 'build' / 'modules-applications.csv'
        csv_paths = [p for p in [core_csv, apps_csv] if p.exists()]

    csv_graph, build_order = load_csv_graph(csv_paths)
    if not csv_graph:
        print('No CSV dependency data found', file=sys.stderr)
        return 2

    # --- POM scan mode ---
    if args.scan_poms:
        root = Path(args.scan_poms).resolve()
        repos = discover_repos(root, list(csv_graph.keys()))

        art_to_repo: dict[str, str] = {}
        for name, path in repos.items():
            for a in scan_artifacts(path, args.group):
                art_to_repo[a] = name

        print(f'Scanned {len(repos)} repos, {len(art_to_repo)} artifacts\n')

        evidence: dict[tuple[str, str], list[tuple[str, str, str]]] = defaultdict(list)
        actual: dict[str, set[str]] = defaultdict(set)

        for rname, rpath in repos.items():
            for mod, dep_aid, scope in scan_deps(rpath, args.group):
                dep_repo = art_to_repo.get(dep_aid)
                if dep_repo and dep_repo != rname:
                    evidence[(rname, dep_repo)].append((mod, dep_aid, scope))
                    actual[rname].add(dep_repo)

        print('Inter-repo dependencies (from pom.xml):')
        for r in sorted(actual):
            print(f'  {r} → {", ".join(sorted(actual[r]))}')
        print()

        problems = False

        undeclared = []
        for r in sorted(actual):
            declared = csv_graph.get(r, set())
            for dep in sorted(actual[r] - declared):
                for mod, art, scope in evidence[(r, dep)]:
                    undeclared.append((r, mod, dep, art, scope))
        if undeclared:
            problems = True
            print(f'✗ {len(undeclared)} undeclared cross-repo dependencies (missing from modules-*.csv):')
            for r, mod, dep, art, scope in undeclared:
                print(f'  {r}/{mod} → {dep}/{art} ({scope})')
            print()

        has_cycles, _ = check_cycles_with_build_order(actual, build_order, evidence, set(repos))
        if has_cycles:
            problems = True

        return 1 if problems else 0

    # --- CSV-only mode ---
    graph: dict[str, set[str]] = defaultdict(set)
    all_nodes: set[str] = set()
    for csv_path in csv_paths:
        with open(csv_path) as f:
            for row in csv.reader(f):
                if not row or row[0].startswith('#'):
                    continue
                name = row[0].strip()
                all_nodes.add(name)
                for dep in row[1:]:
                    dep = dep.strip()
                    if dep:
                        all_nodes.add(dep)
                        graph[name].add(dep)

    has_cycles, _ = check_cycles_with_build_order(graph, build_order, {}, all_nodes)
    return 1 if has_cycles else 0


if __name__ == '__main__':
    sys.exit(main())
