"""
DevLens AI — GitDiagram Public Pipeline Client
Fetches verified Mermaid architecture diagrams from GitDiagram's public
`https://gitdiagram.com/{owner}/{repo}.md` endpoint when available for public
repositories, and returns None cleanly on 404, private repos, or network errors
so DevLens AI seamlessly falls back to its own AST-grounded vertical generator.
"""

from __future__ import annotations

import re
import httpx
import structlog

logger = structlog.get_logger(__name__)

_REPO_SLUG_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
_MERMAID_FENCE_RE = re.compile(r"```mermaid\s*\n([\s\S]*?)```", re.IGNORECASE)


def extract_mermaid_from_gitdiagram_md(markdown_text: str) -> str | None:
    """Extract and validate a Mermaid flowchart/graph block from GitDiagram markdown."""
    if not markdown_text:
        return None
    match = _MERMAID_FENCE_RE.search(markdown_text)
    if not match:
        return None
    code = match.group(1).strip()
    lines = [ln for ln in code.splitlines() if ln.strip()]
    if len(lines) < 4:
        return None
    header = lines[0].strip().lower()
    if not (header.startswith("flowchart ") or header.startswith("graph ")):
        return None
    if not any(tok in code for tok in ("-->", "-.->", "==>")):
        return None
    return code


async def fetch_gitdiagram_mermaid(repo_full_name: str, timeout_seconds: float = 4.5) -> str | None:
    """
    Fetch an existing public GitDiagram Mermaid source for `owner/repo`.
    Returns None quietly when unavailable (404, private repo, timeout, or invalid payload).
    """
    slug = (repo_full_name or "").strip().strip("/")
    if slug.endswith(".git"):
        slug = slug[:-4]
    if not _REPO_SLUG_RE.match(slug):
        return None

    url = f"https://gitdiagram.com/{slug}.md"
    try:
        async with httpx.AsyncClient(
            timeout=timeout_seconds,
            follow_redirects=True,
            headers={"User-Agent": "DevLensAI/1.0"},
        ) as client:
            resp = await client.get(url)
            if resp.status_code != 200:
                return None
            mermaid_code = extract_mermaid_from_gitdiagram_md(resp.text)
            if mermaid_code:
                logger.info("gitdiagram_pipeline_hit", repo=slug, chars=len(mermaid_code))
            return mermaid_code
    except Exception as exc:
        logger.debug("gitdiagram_pipeline_miss", repo=slug, error=str(exc))
        return None
