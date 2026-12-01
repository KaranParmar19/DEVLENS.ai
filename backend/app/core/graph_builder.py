"""
DevLens AI — Graph Builder
Constructs a directed dependency graph from the code chunks.
Parses import statements for each language, builds a NetworkX DiGraph,
computes Fruchterman-Reingold layout (normalised to 0-100% canvas coords),
and adds complexity/coupling scores to each node.

BUG-08 FIX: build() now takes no arguments — uses self.files set in __init__.
M-01  FIX:  JS/TS relative path resolution uses posixpath instead of
             pathlib.Path so it works correctly on Windows hosts.
"""

import re
import math
import posixpath                 # ← M-01: platform-independent path handling
import structlog
import networkx as nx
from pathlib import Path

from app.core.language_detector import detect_language
from app.schemas.repository import ArchNode, ArchEdge, GraphData, GraphMeta

logger = structlog.get_logger(__name__)


# ── Import Pattern Extractors ─────────────────────────────────────────────

def _extract_python_imports(content: str, file_path: str, all_paths: set[str]) -> list[str]:
    """
    Extract imported local modules from Python source.
    Supports top-level and indented imports, relative imports (., ..),
    from-package submodule imports (e.g. `from routers import auth`),
    and common package root prefixes (`src/`, `backend/`).
    """
    import ast

    deps: set[str] = set()
    norm_file = file_path.replace("\\", "/")
    cur_dir = posixpath.dirname(norm_file)

    prefixes = ["", "src", "backend"]
    if "/" in norm_file:
        top_seg = norm_file.split("/", 1)[0]
        if top_seg not in prefixes:
            prefixes.append(top_seg)

    def _add_candidates(mod_rel: str, base_prefixes: list[str]) -> None:
        clean_rel = mod_rel.strip("/")
        if not clean_rel or clean_rel == ".":
            return
        for pref in base_prefixes:
            full_mod = posixpath.normpath(posixpath.join(pref, clean_rel)) if pref else clean_rel
            for candidate in (f"{full_mod}.py", f"{full_mod}/__init__.py"):
                if candidate in all_paths and candidate != norm_file:
                    deps.add(candidate)

    parsed_ok = False
    try:
        tree = ast.parse(content)
        parsed_ok = True
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    _add_candidates(alias.name.replace(".", "/"), prefixes)
            elif isinstance(node, ast.ImportFrom):
                level = node.level or 0
                mod_part = (node.module or "").replace(".", "/")
                alias_names = [a.name for a in node.names if a.name != "*"]
                if level > 0:
                    base_dir = cur_dir
                    for _ in range(level - 1):
                        base_dir = posixpath.dirname(base_dir)
                    target_base = posixpath.normpath(posixpath.join(base_dir, mod_part)) if mod_part else base_dir
                    if mod_part:
                        _add_candidates(target_base, [""])
                    for a_name in alias_names:
                        sub_rel = posixpath.normpath(posixpath.join(target_base, a_name))
                        _add_candidates(sub_rel, [""])
                else:
                    if mod_part:
                        _add_candidates(mod_part, prefixes)
                        for a_name in alias_names:
                            _add_candidates(f"{mod_part}/{a_name}", prefixes)
    except Exception:
        parsed_ok = False

    if not parsed_ok:
        for match in re.finditer(
            r"^\s*(?:from\s+(\.*[\w.]*)\s+import\s+([^\n#]+)|import\s+([\w.]+))",
            content,
            re.MULTILINE,
        ):
            from_mod, from_names, imp_mod = match.group(1), match.group(2), match.group(3)
            if imp_mod:
                _add_candidates(imp_mod.replace(".", "/"), prefixes)
            elif from_mod is not None:
                dots = len(from_mod) - len(from_mod.lstrip("."))
                mod_clean = from_mod.lstrip(".").replace(".", "/")
                names = [
                    n.strip().split(" as ")[0].strip()
                    for n in (from_names or "").strip("() ").split(",")
                    if n.strip() and n.strip() != "*"
                ]
                if dots > 0:
                    base_dir = cur_dir
                    for _ in range(dots - 1):
                        base_dir = posixpath.dirname(base_dir)
                    target_base = posixpath.normpath(posixpath.join(base_dir, mod_clean)) if mod_clean else base_dir
                    if mod_clean:
                        _add_candidates(target_base, [""])
                    for a_name in names:
                        _add_candidates(posixpath.normpath(posixpath.join(target_base, a_name)), [""])
                else:
                    if mod_clean:
                        _add_candidates(mod_clean, prefixes)
                        for a_name in names:
                            _add_candidates(f"{mod_clean}/{a_name}", prefixes)

    return sorted(deps)


def _extract_js_ts_imports(content: str, file_path: str, all_paths: set[str]) -> list[str]:
    """
    Extract local imports from JS/TS (handles relative paths).
    M-01 FIX: Uses posixpath so resolution works on Windows too.
    """
    deps = []
    # Use posixpath: all repo paths use forward slashes regardless of host OS
    base_dir = posixpath.dirname(file_path.replace("\\", "/"))

    for match in re.finditer(
        r"""(?:import|from|require)\s*\(?['"](\.\.?/[^'"]+)['"]\)?""", content
    ):
        rel = match.group(1)
        resolved = posixpath.normpath(posixpath.join(base_dir, rel))

        for ext in [".ts", ".tsx", ".js", ".jsx", "/index.ts", "/index.tsx", "/index.js"]:
            if resolved.endswith(ext):
                candidate = resolved
            else:
                candidate = resolved + ext
            if candidate in all_paths:
                deps.append(candidate)
                break

    return list(set(deps))


def _extract_go_imports(content: str, file_path: str, all_paths: set[str]) -> list[str]:
    """Extract local Go imports (those matching repo file stems)."""
    deps = []
    in_import_block = False
    for line in content.splitlines():
        stripped = line.strip()
        if stripped.startswith("import ("):
            in_import_block = True
        elif in_import_block and stripped == ")":
            in_import_block = False
        elif in_import_block or stripped.startswith("import "):
            match = re.search(r'"([^"]+)"', stripped)
            if match:
                pkg = match.group(1).split("/")[-1]
                for path in all_paths:
                    if Path(path).stem == pkg:
                        deps.append(path)
    return list(set(deps))


IMPORT_EXTRACTORS = {
    "Python":     _extract_python_imports,
    "JavaScript": _extract_js_ts_imports,
    "TypeScript": _extract_js_ts_imports,
    "Go":         _extract_go_imports,
}


# ── Graph Builder ─────────────────────────────────────────────────────────

class GraphBuilder:
    """
    Builds a directed dependency graph from repo file contents.
    Nodes = files; Edges = import dependencies.

    Usage:
        builder = GraphBuilder(files)      # files: {path: content}
        graph_data = builder.build()       # returns GraphData (Pydantic model)
        affected = builder.get_blast_radius("src/db.py", depth=3)
    """

    def __init__(self, files: dict[str, str]):
        """
        files: {file_path: file_content} for all ingested files.
        """
        self.files = files
        self.all_paths = set(files.keys())
        self.graph = nx.DiGraph()

    def build(self) -> GraphData:   # ← BUG-08 FIX: no argument; uses self.files
        """
        Main build pipeline:
        1. Add all files as nodes
        2. Parse imports → add edges
        3. Compute layout + metrics
        4. Return GraphData (frontend-ready)
        """
        self._add_nodes()
        self._add_edges()
        positions = self._compute_layout()
        return self._build_graph_data(positions)

    def _add_nodes(self) -> None:
        for path, content in self.files.items():
            language = detect_language(path)
            self.graph.add_node(
                path,
                language=language,
                line_count=content.count("\n") + 1,
            )

    def _add_edges(self) -> None:
        for path, content in self.files.items():
            language = detect_language(path)
            extractor = IMPORT_EXTRACTORS.get(language)
            if not extractor:
                continue
            try:
                deps = extractor(content, path, self.all_paths)
                for dep in deps:
                    if dep != path and dep in self.graph:
                        self.graph.add_edge(path, dep)
            except Exception as exc:
                logger.debug("import_extraction_failed", path=path, error=str(exc))

    def _compute_layout(self) -> dict[str, tuple[float, float]]:
        """
        Compute normalised [5, 95] canvas coordinates for all graph nodes.
        Uses Fruchterman-Reingold spring layout for small/medium graphs and
        switches to an O(N) directory-clustered grid layout for large graphs
        (>600 nodes) so massive repositories never stall CPU workers.
        """
        node_count = len(self.graph.nodes)
        if node_count == 0:
            return {}
        if node_count == 1:
            return {list(self.graph.nodes)[0]: (50.0, 50.0)}

        if node_count > 600:
            sorted_nodes = sorted(self.graph.nodes)
            cols = max(1, int(math.ceil(math.sqrt(node_count))))
            rows = max(1, int(math.ceil(node_count / cols)))
            x_denom = max(1, cols - 1)
            y_denom = max(1, rows - 1)
            return {
                node: (
                    round((idx % cols) / x_denom * 90 + 5, 1),
                    round((idx // cols) / y_denom * 90 + 5, 1),
                )
                for idx, node in enumerate(sorted_nodes)
            }

        try:
            k = 2.0 / math.sqrt(node_count) if node_count > 1 else 1.0
            iters = 50 if node_count <= 250 else 20
            pos = nx.spring_layout(self.graph, seed=42, k=k, iterations=iters)
        except Exception:
            pos = nx.circular_layout(self.graph)

        # Normalise to [5, 95] percentage range
        xs = [v[0] for v in pos.values()]
        ys = [v[1] for v in pos.values()]
        x_min, x_max = min(xs), max(xs)
        y_min, y_max = min(ys), max(ys)
        x_range = (x_max - x_min) or 1.0
        y_range = (y_max - y_min) or 1.0

        return {
            node: (
                round(((x - x_min) / x_range) * 90 + 5, 1),
                round(((y - y_min) / y_range) * 90 + 5, 1),
            )
            for node, (x, y) in pos.items()
        }

    def _compute_cyclomatic_complexity(self, content: str, language: str) -> float:
        """
        Calculate McCabe Cyclomatic Complexity score (decision branches + 1).
        Returns a float metric: < 10 is low, 10-20 moderate, > 20 high complexity.
        """
        if not content:
            return 1.0

        if language == "Python":
            try:
                import ast
                tree = ast.parse(content)
                complexity = 1
                for node in ast.walk(tree):
                    if isinstance(node, (ast.If, ast.While, ast.For, ast.AsyncFor,
                                         ast.ExceptHandler, ast.With, ast.AsyncWith,
                                         ast.comprehension)):
                        complexity += 1
                    elif isinstance(node, ast.BoolOp):
                        complexity += len(node.values) - 1
                return float(min(complexity, 100))
            except Exception:
                pass

        # Decision branch patterns for JS, TS, Go, etc.
        decision_patterns = [
            r"\bif\b", r"\belse\s+if\b", r"\bfor\b", r"\bwhile\b",
            r"\bcatch\b", r"\bcase\b", r"\&\&", r"\|\|", r"\?\s*[^:]+:"
        ]
        count = 1
        for pat in decision_patterns:
            count += len(re.findall(pat, content))
        return float(min(count, 100))

    def _detect_cycles(self) -> list[list[str]]:
        """Detect circular dependency cycles in the directed graph with bounded complexity."""
        try:
            cycles: list[list[str]] = []
            for scc in nx.strongly_connected_components(self.graph):
                if len(scc) < 2:
                    continue
                if len(scc) > 80:
                    # Huge cyclic cluster: extract one short representative cycle without exponential scan
                    sub = self.graph.subgraph(scc)
                    try:
                        cycle_edges = nx.find_cycle(sub)
                        cycles.append([u for u, _ in cycle_edges])
                    except Exception:
                        pass
                else:
                    sub = self.graph.subgraph(scc)
                    for cycle in nx.simple_cycles(sub):
                        cycles.append(cycle)
                        if len(cycles) >= 20:
                            return cycles
                if len(cycles) >= 20:
                    break
            return cycles
        except Exception:
            return []

    def _compute_metrics(self) -> dict[str, dict]:
        """Compute coupling (degree) and genuine McCabe cyclomatic complexity per node."""
        max_degree = max(
            (self.graph.degree(n) for n in self.graph.nodes), default=1
        ) or 1

        return {
            node: {
                "coupling": round(self.graph.degree(node) / max_degree, 3),
                "complexity": self._compute_cyclomatic_complexity(
                    self.files.get(node, ""),
                    self.graph.nodes[node].get("language", "")
                ),
                "is_entry": (
                    self.graph.in_degree(node) == 0
                    and self.graph.out_degree(node) > 0
                ),
            }
            for node in self.graph.nodes
        }

    def _build_graph_data(self, positions: dict[str, tuple[float, float]]) -> GraphData:
        metrics = self._compute_metrics()

        nodes = []
        for path in self.graph.nodes:
            x, y = positions.get(path, (50.0, 50.0))
            m = metrics.get(path, {})
            lang = self.graph.nodes[path].get("language", "Unknown")
            label = Path(path).stem[:24]        # Short label for the node

            nodes.append(ArchNode(
                id=path,
                x=x,
                y=y,
                label=label,
                path=path,
                desc=f"{lang} · {self.graph.nodes[path].get('line_count', 0)} lines",
                complexity=m.get("complexity", 1.0),
                coupling=m.get("coupling", 0.0),
                is_entry=m.get("is_entry", False),
                language=lang,
                line_count=self.graph.nodes[path].get("line_count", 0),
            ))

        edges = [[u, v] for u, v in self.graph.edges]
        cycles = self._detect_cycles()

        return GraphData(
            nodes=nodes,
            edges=edges,
            meta=GraphMeta(
                total_files=len(self.files),
                total_nodes=len(nodes),
                total_edges=len(edges),
                languages={},           # Populated by caller after build()
                is_monorepo=False,      # Populated by caller after build()
                commit_sha=None,        # Populated by caller after build()
                cycles=cycles,
            ),
        )

    # ── Blast Radius ──────────────────────────────────────────────────────

    def get_blast_radius(self, file_path: str, depth: int = 3) -> list[str]:
        """
        BFS on the REVERSE graph to find all files that depend on file_path.
        Returns paths of files that would be affected if file_path changes.
        """
        if file_path not in self.graph:
            return []
        reverse = self.graph.reverse(copy=True)
        visited: set[str] = set()
        queue = [(file_path, 0)]
        while queue:
            node, d = queue.pop(0)
            if d >= depth or node in visited:
                continue
            visited.add(node)
            for neighbor in reverse.neighbors(node):
                queue.append((neighbor, d + 1))
        visited.discard(file_path)
        return list(visited)
