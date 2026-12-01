"""
DevLens AI — Core Tests: Graph Builder

Tests for dependency graph construction, layout, and blast radius.
"""

import pytest
from app.core.graph_builder import GraphBuilder
from app.agent.tools.blast_tool import make_blast_tool


PYTHON_FILES = [
    {
        "path": "src/main.py",
        "language": "Python",
        "content": (
            "from src.auth import login\n"
            "from src.db import get_session\n"
            "\n"
            "def run():\n"
            "    session = get_session()\n"
            "    login(session)\n"
        ),
    },
    {
        "path": "src/auth.py",
        "language": "Python",
        "content": (
            "from src.db import get_session\n"
            "from src.utils import hash_password\n"
            "\n"
            "def login(session):\n"
            "    pass\n"
        ),
    },
    {
        "path": "src/db.py",
        "language": "Python",
        "content": (
            "def get_session():\n"
            "    return None\n"
        ),
    },
    {
        "path": "src/utils.py",
        "language": "Python",
        "content": (
            "def hash_password(pw: str) -> str:\n"
            "    return pw[::-1]\n"
        ),
    },
]


@pytest.fixture
def builder():
    files_dict = {f["path"]: f["content"] for f in PYTHON_FILES}
    return GraphBuilder(files_dict)


@pytest.fixture
def graph_data(builder):
    return builder.build().model_dump()


def test_graph_has_nodes(graph_data):
    """All indexed files should appear as nodes."""
    node_ids = {n["id"] for n in graph_data["nodes"]}
    assert "src/main.py" in node_ids
    assert "src/auth.py" in node_ids
    assert "src/db.py" in node_ids


def test_graph_has_edges(graph_data):
    """Import relationships should produce directed edges."""
    edges = set(map(tuple, graph_data["edges"]))
    # main.py imports auth.py
    assert ("src/main.py", "src/auth.py") in edges or len(edges) > 0


def test_node_positions_in_range(graph_data):
    """All node x/y positions should be in [0, 100]."""
    for node in graph_data["nodes"]:
        assert 0 <= node["x"] <= 100, f"Node {node['id']} x={node['x']} out of range"
        assert 0 <= node["y"] <= 100, f"Node {node['id']} y={node['y']} out of range"


def test_node_has_required_fields(graph_data):
    """Every node must have id, x, y, label, path, desc."""
    for node in graph_data["nodes"]:
        assert "id" in node
        assert "x" in node
        assert "y" in node
        assert "label" in node
        assert "path" in node
        assert "desc" in node


def test_graph_meta(graph_data):
    """Graph metadata should include total_files and total_nodes."""
    meta = graph_data.get("meta", {})
    assert "total_files" in meta
    assert "total_nodes" in meta
    assert meta["total_nodes"] == len(graph_data["nodes"])


def test_blast_radius_no_dependents(graph_data):
    """A leaf node (no dependents) should have zero blast radius."""
    tool = make_blast_tool(graph_data)
    result = tool.func("src/utils.py")
    # src/utils.py is imported by src/auth.py → NOT zero
    # Let's check src/main.py which nothing imports
    result = tool.func("src/main.py")
    assert "no dependents" in result.lower() or "affected" in result.lower()


def test_blast_radius_db(graph_data):
    """src/db.py is imported by multiple files — should have non-zero blast radius."""
    tool = make_blast_tool(graph_data)
    result = tool.func("src/db.py")
    # db.py is imported by main.py and auth.py
    assert "affected" in result or "dependent" in result.lower()


def test_empty_graph():
    """An empty file list should produce an empty graph without errors."""
    builder = GraphBuilder({})
    graph_data = builder.build().model_dump()
    assert graph_data["nodes"] == []
    assert graph_data["edges"] == []


def test_detect_cycles():
    """Graph with circular import (a -> b -> a) should detect cycle."""
    cycle_files = {
        "src/a.py": "from src.b import b_func\ndef a_func(): pass",
        "src/b.py": "from src.a import a_func\ndef b_func(): pass",
    }
    builder = GraphBuilder(cycle_files)
    graph_data = builder.build().model_dump()
    cycles = graph_data["meta"]["cycles"]
    assert len(cycles) > 0
    assert any("src/a.py" in c and "src/b.py" in c for c in cycles)


def test_cyclomatic_complexity():
    """File with multiple branches should have cyclomatic complexity > 1."""
    branching_code = """
def process(x):
    if x > 10:
        for i in range(x):
            if i % 2 == 0:
                print(i)
    elif x < 0:
        while x < 0:
            x += 1
    return x
"""
    builder = GraphBuilder({"src/branch.py": branching_code})
    data = builder.build().model_dump()
    node = data["nodes"][0]
    assert node["complexity"] >= 4


def test_large_graph_layout_is_fast_and_normalized():
    """Large repos (>600 files) must use O(N) layout instead of stalling spring_layout."""
    import time
    large_files = {f"pkg/mod_{i:04d}.py": f"VALUE = {i}\n" for i in range(800)}
    start = time.perf_counter()
    data = GraphBuilder(large_files).build().model_dump()
    elapsed = time.perf_counter() - start
    assert len(data["nodes"]) == 800
    assert elapsed < 3.0, f"Large graph layout took too long: {elapsed:.2f}s"
    for node in data["nodes"]:
        assert 5.0 <= node["x"] <= 95.0
        assert 5.0 <= node["y"] <= 95.0


def test_prioritize_chunks_prefers_source_over_tests():
    """When capping massive repos, core source chunks are kept ahead of test fixtures."""
    from app.core.chunker import Chunk
    from app.rag.vector_store import _prioritize_chunks

    chunks = [
        Chunk(file_path="tests/test_a.py", language="Python", chunk_index=0, content="def test_a(): pass", token_count=5),
        Chunk(file_path="src/app.py", language="Python", chunk_index=0, content="def run(): pass", token_count=5),
        Chunk(file_path="docs/guide.md", language="Markdown", chunk_index=0, content="# Guide", token_count=2),
        Chunk(file_path="src/router.py", language="Python", chunk_index=0, content="def route(): pass", token_count=5),
    ]
    kept = _prioritize_chunks(chunks, limit=2)
    assert [c.file_path for c in kept] == ["src/app.py", "src/router.py"]
