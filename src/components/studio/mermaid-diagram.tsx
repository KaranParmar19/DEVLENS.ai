import React, { useEffect, useId, useState, useCallback, useRef, useMemo } from "react";

interface MermaidDiagramCardProps {
  chart: string;
  /** Optional verified fallback Mermaid chart rendered automatically if `chart` fails to parse. */
  fallbackChart?: string | null;
  title?: string;
  /** Optional source attribution badge (e.g. "GitDiagram" when fetched via GitDiagram pipeline). */
  sourceLabel?: string | null;
  /** Optional link to view or generate the repo directly on gitdiagram.com. */
  externalDiagramUrl?: string | null;
  theme?: "dark" | "light";
  compact?: boolean;
  /** Renders as a full-bleed interactive canvas stage (used in the main Studio "Diagram" view). */
  fullCanvas?: boolean;
  /** Optional signal (e.g. fullscreen toggle) that triggers a fresh auto-fit to viewport. */
  fitTrigger?: boolean | number;
  onSelectFile?: (path: string) => void;
  knownFiles?: string[];
  /** Optional quick button inside inline docs to jump to the full main-screen Diagram canvas. */
  onOpenOnCanvas?: () => void;
}

const FILE_TOKEN_RE = /([A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,8})/g;

export interface DiagramCamera {
  x: number;
  y: number;
  zoom: number;
}

export const DIAGRAM_MIN_ZOOM = 0.15;
export const DIAGRAM_MAX_ZOOM = 4;

/**
 * Extracts natural SVG pixel dimensions from a rendered Mermaid SVG string
 * by reading its root `<svg viewBox="minX minY w h">` or `width`/`height` attributes.
 */
export function parseSvgNaturalDimensions(
  svgMarkup: string,
): { w: number; h: number } | null {
  if (!svgMarkup) return null;
  const openTagMatch = svgMarkup.match(/<svg\b[^>]*>/i);
  if (!openTagMatch) return null;
  const openTag = openTagMatch[0];

  const vbMatch = openTag.match(/\bviewBox\s*=\s*["']([^"']+)["']/i);
  if (vbMatch) {
    const parts = vbMatch[1].trim().split(/[\s,]+/).map(Number);
    if (parts.length === 4 && Number.isFinite(parts[2]) && Number.isFinite(parts[3]) && parts[2] > 0 && parts[3] > 0) {
      return { w: Math.round(parts[2]), h: Math.round(parts[3]) };
    }
  }

  const wMatch = openTag.match(/\bwidth\s*=\s*["']([0-9.]+)(?:px)?["']/i);
  const hMatch = openTag.match(/\bheight\s*=\s*["']([0-9.]+)(?:px)?["']/i);
  if (wMatch && hMatch) {
    const w = Number(wMatch[1]);
    const h = Number(hMatch[1]);
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
      return { w: Math.round(w), h: Math.round(h) };
    }
  }
  return null;
}

/**
 * Computes a centered fit-to-viewport 2D camera transform for a rendered SVG diagram.
 */
export function computeFitTransform(
  viewportW: number,
  viewportH: number,
  svgW: number,
  svgH: number,
  paddingX = 48,
  paddingTop = 76,
  paddingBottom = 84,
): DiagramCamera {
  if (viewportW <= 0 || viewportH <= 0 || svgW <= 0 || svgH <= 0) {
    return { x: 0, y: 0, zoom: 1 };
  }
  const availW = Math.max(120, viewportW - paddingX * 2);
  const availH = Math.max(120, viewportH - paddingTop - paddingBottom);
  const rawScale = Math.min(availW / svgW, availH / svgH, 1);
  const zoom = Number(
    Math.min(DIAGRAM_MAX_ZOOM, Math.max(DIAGRAM_MIN_ZOOM, rawScale)).toFixed(3),
  );
  const renderedW = svgW * zoom;
  const renderedH = svgH * zoom;
  const x = Math.round((viewportW - renderedW) / 2);
  const y = Math.round(paddingTop + Math.max(0, (availH - renderedH) / 2));
  return { x, y, zoom };
}

/**
 * Zooms a 2D camera around a specific cursor point `(anchorX, anchorY)` in viewport coordinates
 * so the content directly under the mouse stays pinned while scaling.
 */
export function computeCursorZoomTransform(
  camera: DiagramCamera,
  nextZoomRaw: number,
  anchorX: number,
  anchorY: number,
): DiagramCamera {
  const nextZoom = Number(
    Math.min(DIAGRAM_MAX_ZOOM, Math.max(DIAGRAM_MIN_ZOOM, nextZoomRaw)).toFixed(3),
  );
  if (camera.zoom <= 0 || nextZoom === camera.zoom) {
    return { ...camera, zoom: nextZoom };
  }
  const scaleRatio = nextZoom / camera.zoom;
  const nextX = Number((anchorX - (anchorX - camera.x) * scaleRatio).toFixed(2));
  const nextY = Number((anchorY - (anchorY - camera.y) * scaleRatio).toFixed(2));
  return { x: nextX, y: nextY, zoom: nextZoom };
}

/**
 * Parses Mermaid v11's `data-id="L_<SRC>_<DST>_<IDX>"` (or hyphenated `L-<SRC>-<DST>-<IDX>`)
 * attribute into `[src, dst]` node IDs, safely handling underscores inside IDs like `DB_MONGO`.
 */
export function parseMermaidEdgeEndpoints(
  edgeDataId: string,
  knownNodeIds: Set<string>,
): [string, string] | null {
  if (!edgeDataId || knownNodeIds.size === 0) return null;
  const trimmed = edgeDataId.trim();
  const sep = trimmed.startsWith("L_") ? "_" : trimmed.startsWith("L-") ? "-" : null;
  if (!sep) return null;
  const withoutIdx = trimmed.slice(2).replace(new RegExp(`\\${sep}\\d+$`), "");
  if (!withoutIdx) return null;

  for (let i = 1; i < withoutIdx.length - 1; i++) {
    if (withoutIdx[i] !== sep) continue;
    const left = withoutIdx.slice(0, i);
    const right = withoutIdx.slice(i + 1);
    if (knownNodeIds.has(left) && knownNodeIds.has(right)) {
      return [left, right];
    }
  }
  return null;
}

/**
 * Repairs common Mermaid syntax defects produced by LLMs or external providers before rendering:
 * - Normalizes CRLF line endings
 * - Strips external `click node "https://..."` lines (GitDiagram links) so clicks stay inside DevLens Studio
 * - Quotes unquoted rectangular labels containing nested brackets (e.g. `FE[Shell<br/>[src/app.tsx]]`)
 * - Replaces Unicode right-arrows (`→`) with `-->`
 * - Strips accidental fenced ```mermaid wrappers
 */
export function sanitizeMermaidSyntax(raw: string): string {
  let text = (raw || "").replace(/\r\n?/g, "\n").trim();
  if (!text) return "";

  if (text.startsWith("```")) {
    const lines = text.split("\n").slice(1);
    if (lines.length > 0 && lines[lines.length - 1].trim().startsWith("```")) {
      lines.pop();
    }
    text = lines.join("\n").trim();
  }

  const nodeDeclRe = /^(\s*)([A-Za-z][A-Za-z0-9_-]*)\[(?!\[|\(|")(.*?)\]\s*$/;
  const clickDirectiveRe = /^\s*click\s+[A-Za-z0-9_-]+\s+/i;
  const nestedDirectionRe = /^\s*direction\s+(?:TB|TD|BT|RL|LR)\s*$/i;
  const invisibleLinkRe = /^\s*[A-Za-z0-9_-]+\s*~~~\s*[A-Za-z0-9_-]+\s*$/;
  const isFlowchart = /^\s*(?:flowchart|graph)\b/i.test(text);
  let subgraphDepth = 0;
  const fixedLines: string[] = [];

  for (const rawLine of text.split("\n")) {
    if (clickDirectiveRe.test(rawLine)) {
      continue;
    }
    const line = rawLine.replace(/\u2192/g, "-->").replace(/\u2014|\u2013/g, "-");
    const trimmed = line.trim();
    if (isFlowchart) {
      if (/^subgraph\b/i.test(trimmed)) {
        subgraphDepth += 1;
        fixedLines.push(line);
        continue;
      }
      if (/^end\b/i.test(trimmed) && subgraphDepth > 0) {
        subgraphDepth -= 1;
        fixedLines.push(line);
        continue;
      }
      // In Mermaid v11, nested `direction` inside subgraphs clips cross-subgraph arrows
      // at the outer cluster border instead of connecting directly to target node boxes.
      if (subgraphDepth > 0 && nestedDirectionRe.test(trimmed)) {
        continue;
      }
      if (invisibleLinkRe.test(trimmed)) {
        continue;
      }
    }
    if (
      trimmed.startsWith("classDef ") ||
      trimmed.startsWith("class ") ||
      trimmed.startsWith("style ") ||
      trimmed.startsWith("subgraph ")
    ) {
      fixedLines.push(line);
      continue;
    }
    const m = line.match(nodeDeclRe);
    if (m) {
      const [, indent, nid, innerLabel] = m;
      const safeLabel = innerLabel.replace(/"/g, "'").trim();
      fixedLines.push(`${indent}${nid}["${safeLabel}"]`);
      continue;
    }
    fixedLines.push(line);
  }

  return fixedLines.join("\n").trim();
}

// Module-level serialized queue, ELK registration flag, and monotonic ID counter so Mermaid's
// global singleton never collides across React StrictMode remounts or multiple MermaidDiagramCards.
let mermaidRenderQueue: Promise<void> = Promise.resolve();
let mermaidRenderSeq = 0;
let mermaidElkRegistered = false;

function enqueueMermaidTask<T>(task: () => Promise<T>): Promise<T> {
  const result = mermaidRenderQueue.then(task, task);
  mermaidRenderQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

/**
 * Resolves a clicked Mermaid node's visible label text (e.g. "App Router [App.jsx]"
 * or "Auth Routes [routes/auth.py]") to a verified repository file path from `knownFiles`.
 */
export function resolveDiagramFilePath(
  nodeText: string,
  knownFiles: string[] = [],
): string | null {
  if (!nodeText || knownFiles.length === 0) return null;

  const normalizedFiles = knownFiles.map((f) => f.replace(/\\/g, "/"));
  const exactMap = new Map<string, string>();
  const lowerMap = new Map<string, string>();
  for (const f of normalizedFiles) {
    exactMap.set(f, f);
    lowerMap.set(f.toLowerCase(), f);
  }

  const candidates: string[] = [];

  // 1. Prefer explicit [filename] or [dir/filename] tokens (GitDiagram format)
  const bracketMatches = nodeText.matchAll(/\[([^\]]+)\]/g);
  for (const m of bracketMatches) {
    const inside = m[1]?.trim();
    if (inside) candidates.push(inside.replace(/\\/g, "/"));
  }

  // 2. Fallback to any filename-like token with an extension in the node label
  for (const m of nodeText.matchAll(FILE_TOKEN_RE)) {
    const tok = m[1]?.trim();
    if (tok && !candidates.includes(tok)) {
      candidates.push(tok.replace(/\\/g, "/"));
    }
  }

  for (const rawCandidate of candidates) {
    const cand = rawCandidate.replace(/^\/+/, "");
    if (!cand) continue;

    // Exact path match
    if (exactMap.has(cand)) return exactMap.get(cand)!;
    const candLower = cand.toLowerCase();
    if (lowerMap.has(candLower)) return lowerMap.get(candLower)!;

    // Suffix match (e.g. "routes/auth.py" -> "backend/app/api/routes/auth.py")
    const suffixTarget = `/${candLower}`;
    const suffixMatches = normalizedFiles.filter((f) =>
      f.toLowerCase().endsWith(suffixTarget),
    );
    if (suffixMatches.length > 0) {
      suffixMatches.sort((a, b) => a.length - b.length);
      return suffixMatches[0];
    }

    // Basename match (e.g. "App.jsx" -> "client/src/App.jsx")
    const baseMatches = normalizedFiles.filter(
      (f) => f.split("/").pop()?.toLowerCase() === candLower,
    );
    if (baseMatches.length > 0) {
      baseMatches.sort((a, b) => a.length - b.length);
      return baseMatches[0];
    }
  }

  return null;
}

/**
 * Renders a GitDiagram-style interactive Mermaid architecture diagram with orthogonal
 * routing, native scrolling, drag-to-pan, zoom controls, clickable file nodes,
 * Mermaid source view, and SVG/PNG export. Supports both inline doc cards and full-canvas mode.
 */
export function MermaidDiagramCard({
  chart,
  fallbackChart = null,
  title = "System Architecture",
  sourceLabel = null,
  externalDiagramUrl = null,
  theme = "light",
  compact = false,
  fullCanvas = false,
  fitTrigger,
  onSelectFile,
  knownFiles = [],
  onOpenOnCanvas,
}: MermaidDiagramCardProps) {
  const reactId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const isLight = theme === "light";

  const [svgMarkup, setSvgMarkup] = useState<string | null>(null);
  // Memoize dangerouslySetInnerHTML so state updates (hover pill, zoom, drag) NEVER reset innerHTML and wipe live SVG hover styles
  const memoizedSvgHtml = useMemo(
    () => (svgMarkup ? { __html: svgMarkup } : undefined),
    [svgMarkup],
  );
  const [activeChartSource, setActiveChartSource] = useState<string>(() =>
    sanitizeMermaidSyntax(chart),
  );
  const [svgNaturalSize, setSvgNaturalSize] = useState<{ w: number; h: number } | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);

  // Inline scroll + zoom state (used when fullCanvas is false; default fitted to viewport)
  const [inlineZoom, setInlineZoom] = useState<number>(1);
  const [inlineFit, setInlineFit] = useState<boolean>(true);
  const [inlineSource, setInlineSource] = useState<boolean>(false);
  const [inlineDragging, setInlineDragging] = useState<boolean>(false);

  // Hardware-accelerated 2D camera state for fullCanvas interactive pan/zoom
  const [canvasCamera, setCanvasCamera] = useState<DiagramCamera>({ x: 0, y: 76, zoom: 1 });
  const [canvasFitted, setCanvasFitted] = useState<boolean>(true);
  const canvasCameraRef = useRef<DiagramCamera>(canvasCamera);
  canvasCameraRef.current = canvasCamera;
  const canvasAutoFitRef = useRef<boolean>(true);
  const isCanvasDraggingRef = useRef<boolean>(false);
  const canvasTouchRef = useRef<{
    mode: "pan" | "pinch";
    startX: number;
    startY: number;
    camX: number;
    camY: number;
    startDist: number;
    startZoom: number;
    midX: number;
    midY: number;
  } | null>(null);

  // Fullscreen modal inspect state
  const [isZoomOpen, setIsZoomOpen] = useState(false);
  const [zoomScale, setZoomScale] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);
  const [clickableCount, setClickableCount] = useState(0);
  const [hoveredNode, setHoveredNode] = useState<{
    title: string;
    filePath: string | null;
    connections: number;
  } | null>(null);

  const inlineViewportRef = useRef<HTMLDivElement>(null);
  const inlineSvgRef = useRef<HTMLDivElement>(null);
  const modalViewportRef = useRef<HTMLDivElement>(null);
  const modalSvgRef = useRef<HTMLDivElement>(null);
  const inlineDragRef = useRef<{ x: number; y: number; scrollLeft: number; scrollTop: number } | null>(null);
  const dragOriginRef = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);
  const dragDistanceRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    setSvgMarkup(null);
    setSvgNaturalSize(null);
    setRenderError(null);
    setClickableCount(0);

    const primaryCandidate = sanitizeMermaidSyntax(chart);
    const fallbackCandidate = fallbackChart ? sanitizeMermaidSyntax(fallbackChart) : "";
    setActiveChartSource(primaryCandidate || fallbackCandidate);

    if (!primaryCandidate && !fallbackCandidate) {
      setRenderError("Empty diagram definition.");
      return;
    }

    if (import.meta.env.SSR) return;

    enqueueMermaidTask(async () => {
      if (cancelled || import.meta.env.SSR) return;
      try {
        const [{ default: mermaid }, elkMod] = await Promise.all([
          import.meta.env.SSR ? Promise.resolve({ default: null as any }) : import("mermaid"),
          import.meta.env.SSR
            ? Promise.resolve(null)
            : import("@mermaid-js/layout-elk").catch(() => null),
        ]);
        if (!mermaid) return;
        if (elkMod?.default && !mermaidElkRegistered) {
          mermaid.registerLayoutLoaders(elkMod.default);
          mermaidElkRegistered = true;
        }

        const themeVariables = isLight
          ? {
              background: "#fafafc",
              primaryColor: "#f4f8ff",
              primaryTextColor: "#0f172a",
              primaryBorderColor: "#93c5fd",
              lineColor: "#64748b",
              secondaryColor: "#fffaf5",
              tertiaryColor: "#f8fafc",
              clusterBkg: "#f1f5f9",
              clusterBorder: "#cbd5e1",
              edgeLabelBackground: "#fafafc",
              fontSize: "13px",
              fontFamily: "var(--mf-font, 'Geist', sans-serif)",
            }
          : {
              background: "#111116",
              primaryColor: "#1e293b",
              primaryTextColor: "#f4f4f5",
              primaryBorderColor: "#60a5fa",
              lineColor: "#94a3b8",
              secondaryColor: "#272730",
              tertiaryColor: "#14141a",
              clusterBkg: "#15151d",
              clusterBorder: "#3f3f46",
              edgeLabelBackground: "#111116",
              fontSize: "13px",
              fontFamily: "var(--mf-font, 'Geist', sans-serif)",
            };

        const initMermaid = (useElk: boolean) => {
          mermaid.initialize({
            startOnLoad: false,
            securityLevel: "strict",
            theme: isLight ? "base" : "dark",
            layout: useElk ? "elk" : "dagre",
            ...(useElk
              ? {
                  elk: {
                    mergeEdges: true,
                    nodePlacementStrategy: "NETWORK_SIMPLEX",
                    cycleBreakingStrategy: "GREEDY",
                  },
                }
              : {}),
            flowchart: {
              useMaxWidth: false,
              htmlLabels: true,
              nodeSpacing: 42,
              rankSpacing: 64,
              padding: 18,
            },
            themeVariables,
          });
        };

        const safePrefix = (reactId || "mmd").replace(/^[^a-zA-Z]+/, "") || "mmd";
        const renderWithUniqueId = async (source: string) => {
          const isFlow = /^\s*(?:flowchart|graph)\b/i.test(source);
          const tryElk = isFlow && mermaidElkRegistered;
          initMermaid(tryElk);
          const uid = `devlens-${safePrefix}-${++mermaidRenderSeq}`;
          try {
            return await mermaid.render(uid, source);
          } catch (elkErr) {
            if (!tryElk) throw elkErr;
            document.getElementById(`d${uid}`)?.remove();
            initMermaid(false);
            const fallbackUid = `devlens-${safePrefix}-${++mermaidRenderSeq}`;
            try {
              return await mermaid.render(fallbackUid, source);
            } finally {
              document.getElementById(`d${fallbackUid}`)?.remove();
            }
          } finally {
            document.getElementById(`d${uid}`)?.remove();
          }
        };

        const applyRenderedSvg = (sourceText: string, svgText: string) => {
          if (cancelled) return;
          canvasAutoFitRef.current = true;
          setCanvasFitted(true);
          setActiveChartSource(sourceText);
          const parsedSize = parseSvgNaturalDimensions(svgText);
          if (parsedSize) {
            setSvgNaturalSize(parsedSize);
          }
          setSvgMarkup(svgText);
        };

        try {
          const targetSource = primaryCandidate || fallbackCandidate;
          const result = await renderWithUniqueId(targetSource);
          applyRenderedSvg(targetSource, result.svg);
        } catch (primaryErr) {
          if (fallbackCandidate && fallbackCandidate !== primaryCandidate) {
            const fallbackResult = await renderWithUniqueId(fallbackCandidate);
            applyRenderedSvg(fallbackCandidate, fallbackResult.svg);
          } else {
            throw primaryErr;
          }
        }
      } catch (err) {
        if (!cancelled) {
          setRenderError(err instanceof Error ? err.message : "Failed to render Mermaid diagram.");
        }
      }
    });

    return () => {
      cancelled = true;
    };
  }, [chart, fallbackChart, isLight, reactId, retryNonce]);

  // Measure rendered SVG natural viewBox size as a backup if attribute parsing did not run
  useEffect(() => {
    if (!svgMarkup || inlineSource) return;
    const parsed = parseSvgNaturalDimensions(svgMarkup);
    if (parsed) {
      setSvgNaturalSize((curr) =>
        curr && curr.w === parsed.w && curr.h === parsed.h ? curr : parsed,
      );
      return;
    }
    const svgEl = inlineSvgRef.current?.querySelector("svg");
    if (!svgEl) return;

    const vb = svgEl.viewBox?.baseVal;
    let rawW = vb && vb.width > 0 ? vb.width : 0;
    let rawH = vb && vb.height > 0 ? vb.height : 0;
    if (rawW <= 0 || rawH <= 0) {
      try {
        const bbox = svgEl.getBBox();
        if (bbox.width > 0 && bbox.height > 0) {
          rawW = bbox.width;
          rawH = bbox.height;
        }
      } catch {
        // ignore detached getBBox errors
      }
    }
    if (rawW <= 0 || rawH <= 0) {
      const rect = svgEl.getBoundingClientRect();
      rawW = rect.width;
      rawH = rect.height;
    }
    if (rawW > 0 && rawH > 0) {
      setSvgNaturalSize({ w: Math.round(rawW), h: Math.round(rawH) });
    }
  }, [svgMarkup, inlineSource]);

  // Apply explicit natural pixel dimensions in fullCanvas (GPU transform handles pan/zoom)
  // and full-box fit vs scrollable zoom dimensions for inline Onboarding Doc mode
  useEffect(() => {
    if (!svgMarkup || inlineSource) return;
    const svgEl = inlineSvgRef.current?.querySelector("svg");
    if (!svgEl) return;

    if (fullCanvas) {
      if (svgNaturalSize) {
        svgEl.style.width = `${svgNaturalSize.w}px`;
        svgEl.style.maxWidth = "none";
        svgEl.style.maxHeight = "none";
        svgEl.style.height = `${svgNaturalSize.h}px`;
      }
      return;
    }

    if (inlineFit) {
      svgEl.style.width = "100%";
      svgEl.style.maxWidth = "100%";
      svgEl.style.maxHeight = compact ? "460px" : "560px";
      svgEl.style.height = "auto";
    } else if (svgNaturalSize) {
      const targetW = Math.max(360, Math.round(svgNaturalSize.w * inlineZoom));
      const targetH = Math.max(220, Math.round(svgNaturalSize.h * inlineZoom));
      svgEl.style.width = `${targetW}px`;
      svgEl.style.maxWidth = "none";
      svgEl.style.maxHeight = "none";
      svgEl.style.height = `${targetH}px`;
    }
  }, [fullCanvas, compact, svgMarkup, inlineSource, inlineFit, inlineZoom, svgNaturalSize]);

  // Fit & center the 2D camera in fullCanvas mode
  const fitCanvasToViewport = useCallback(() => {
    const vp = inlineViewportRef.current;
    if (!vp || !svgNaturalSize) return;
    const rect = vp.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const fitted = computeFitTransform(rect.width, rect.height, svgNaturalSize.w, svgNaturalSize.h);
    canvasAutoFitRef.current = true;
    setCanvasFitted(true);
    setCanvasCamera(fitted);
  }, [svgNaturalSize]);

  const zoomCanvasAroundCenter = useCallback((factor: number) => {
    const vp = inlineViewportRef.current;
    const rect = vp?.getBoundingClientRect();
    const anchorX = rect ? rect.width / 2 : 400;
    const anchorY = rect ? rect.height / 2 : 300;
    canvasAutoFitRef.current = false;
    setCanvasFitted(false);
    setCanvasCamera((curr) => computeCursorZoomTransform(curr, curr.zoom * factor, anchorX, anchorY));
  }, []);

  const resetCanvasTo100 = useCallback(() => {
    const vp = inlineViewportRef.current;
    const rect = vp?.getBoundingClientRect();
    const vpW = rect?.width ?? 900;
    const svgW = svgNaturalSize?.w ?? 900;
    canvasAutoFitRef.current = false;
    setCanvasFitted(false);
    setCanvasCamera({
      x: Math.round((vpW - svgW) / 2),
      y: 76,
      zoom: 1,
    });
  }, [svgNaturalSize]);

  // Auto-fit when a new diagram renders in fullCanvas mode and keep centered on viewport resize (e.g. Full Screen toggle)
  useEffect(() => {
    if (!fullCanvas || !svgNaturalSize || inlineSource) return;
    const raf = requestAnimationFrame(() => {
      fitCanvasToViewport();
    });
    const vp = inlineViewportRef.current;
    if (!vp || typeof ResizeObserver === "undefined") {
      return () => cancelAnimationFrame(raf);
    }
    const ro = new ResizeObserver(() => {
      if (canvasAutoFitRef.current) {
        fitCanvasToViewport();
      }
    });
    ro.observe(vp);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [fullCanvas, svgNaturalSize, inlineSource, fitCanvasToViewport]);

  // Re-fit smoothly whenever an external layout trigger changes (e.g. toggling Full Screen)
  useEffect(() => {
    if (!fullCanvas || !svgNaturalSize || inlineSource || fitTrigger === undefined) return;
    const raf = requestAnimationFrame(() => {
      fitCanvasToViewport();
    });
    return () => cancelAnimationFrame(raf);
  }, [fullCanvas, svgNaturalSize, inlineSource, fitTrigger, fitCanvasToViewport]);

  // Center the horizontal scrollbar on initial render for inline doc cards
  useEffect(() => {
    if (fullCanvas || !svgNaturalSize || inlineFit || inlineSource) return;
    const vp = inlineViewportRef.current;
    if (!vp) return;
    const raf = requestAnimationFrame(() => {
      if (vp.scrollWidth > vp.clientWidth) {
        vp.scrollLeft = Math.max(0, Math.round((vp.scrollWidth - vp.clientWidth) / 2));
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [fullCanvas, svgNaturalSize, inlineFit, inlineSource]);

  // Enhance rendered Mermaid SVG nodes with pastel card polish, hover route highlighting, and click-to-open-file
  const wireClickableNodes = useCallback(
    (container: HTMLDivElement | null, closeModalOnClick: boolean): number => {
      if (!container) return 0;
      const svgEl = container.querySelector<SVGSVGElement>("svg");
      if (!svgEl) return 0;

      const nodes = Array.from(container.querySelectorAll<SVGGElement>("g.node"));
      const knownNodeIds = new Set<string>();
      const nodeElById = new Map<string, SVGGElement>();
      const nodeMetaById = new Map<string, { title: string; filePath: string | null }>();
      let count = 0;

      // Inject a bright purple arrowhead marker so highlighted routes get purple arrow tips
      const activeMarkerId = `devlens-active-arrow-${reactId}-${closeModalOnClick ? "m" : "i"}`;
      let defs = svgEl.querySelector("defs");
      if (!defs) {
        defs = document.createElementNS("http://www.w3.org/2000/svg", "defs");
        svgEl.insertBefore(defs, svgEl.firstChild);
      }
      if (!svgEl.querySelector(`#${activeMarkerId}`)) {
        const marker = document.createElementNS("http://www.w3.org/2000/svg", "marker");
        marker.setAttribute("id", activeMarkerId);
        marker.setAttribute("viewBox", "0 0 10 10");
        marker.setAttribute("refX", "8");
        marker.setAttribute("refY", "5");
        marker.setAttribute("markerWidth", "6.5");
        marker.setAttribute("markerHeight", "6.5");
        marker.setAttribute("orient", "auto-start-reverse");
        const arrowPath = document.createElementNS("http://www.w3.org/2000/svg", "path");
        arrowPath.setAttribute("d", "M 0 1 L 10 5 L 0 9 z");
        arrowPath.setAttribute("fill", isLight ? "#7c3aed" : "#a78bfa");
        marker.appendChild(arrowPath);
        defs.appendChild(marker);
      }

      // 1. Polish SVG card geometry & GitDiagram two-line typography first
      container.querySelectorAll<SVGRectElement>("g.cluster > rect").forEach((r) => {
        r.setAttribute("rx", "14");
        r.setAttribute("ry", "14");
      });
      container.querySelectorAll<SVGRectElement>("g.node rect").forEach((r) => {
        r.setAttribute("rx", "9");
        r.setAttribute("ry", "9");
      });
      container.querySelectorAll<HTMLElement>(".nodeLabel").forEach((labelRoot) => {
        if (labelRoot.dataset.devlensFormatted) return;
        const targetEl = labelRoot.querySelector<HTMLElement>("p") ?? labelRoot;
        const html = targetEl.innerHTML;
        if (html.includes("<br")) {
          const parts = html.split(/<br\s*\/?>/i);
          if (parts.length >= 2) {
            const titleText = parts[0].replace(/<[^>]+>/g, "").trim();
            const fileText = parts
              .slice(1)
              .join(" ")
              .replace(/<[^>]+>/g, "")
              .trim()
              .replace(/^\[(.*)\]$/, "$1");
            const normTitle = titleText.toLowerCase().replace(/[^a-z0-9]/g, "");
            const fileBase = fileText.split("/").pop() || fileText;
            const fileStem = fileBase.replace(/\.[^.]+$/, "");
            const normStem = fileStem.toLowerCase().replace(/[^a-z0-9]/g, "");

            // Avoid repeating the same name twice (e.g. "Seo" + "SEO.jsx" or "Admin Page" + "AdminPage.jsx")
            if (normTitle && normStem && normTitle === normStem) {
              targetEl.innerHTML = `<span class="devlens-node-single">${fileText}</span>`;
            } else {
              targetEl.innerHTML = `<span class="devlens-node-title">${titleText}</span><br/><span class="devlens-node-file">${fileText}</span>`;
            }
            labelRoot.dataset.devlensFormatted = "1";
          }
        }
      });

      // 2. Collect node IDs, click handlers, and metadata
      nodes.forEach((nodeEl) => {
        const idMatch = (nodeEl.id || "").match(/flowchart-(.+)-\d+$/);
        const nodeId = nodeEl.getAttribute("data-id") || idMatch?.[1] || null;
        const rawText = (nodeEl.textContent || "").replace(/\s+/g, " ").trim();
        const titleSpan = nodeEl.querySelector<HTMLElement>(".devlens-node-title, .devlens-node-single");
        const displayTitle = titleSpan?.textContent?.trim() || rawText;
        const resolved =
          onSelectFile && knownFiles.length > 0
            ? resolveDiagramFilePath(rawText, knownFiles)
            : null;

        if (nodeId) {
          knownNodeIds.add(nodeId);
          nodeElById.set(nodeId, nodeEl);
          nodeMetaById.set(nodeId, { title: displayTitle, filePath: resolved });
        }

        if (resolved && onSelectFile) {
          count += 1;
          nodeEl.classList.add("devlens-clickable-node");
          nodeEl.setAttribute("data-file-path", resolved);
          nodeEl.setAttribute("role", "button");
          nodeEl.setAttribute("tabindex", "0");
          nodeEl.setAttribute("aria-label", `Open ${resolved}`);

          if (!nodeEl.querySelector("title")) {
            const titleEl = document.createElementNS("http://www.w3.org/2000/svg", "title");
            titleEl.textContent = `Open ${resolved}`;
            nodeEl.insertBefore(titleEl, nodeEl.firstChild);
          }

          const triggerOpen = (evt: Event) => {
            if (dragDistanceRef.current > 6) return;
            evt.stopPropagation();
            if (closeModalOnClick) setIsZoomOpen(false);
            onSelectFile(resolved);
          };

          nodeEl.onclick = triggerOpen;
          nodeEl.onkeydown = (e: KeyboardEvent) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              triggerOpen(e);
            }
          };
        }
      });

      // 3. Index all rendered edges & edge labels by endpoints for instant O(E) hover highlighting
      const edgeEntries: Array<{
        pathEl: SVGPathElement;
        labelEl: SVGGElement | null;
        src: string;
        dst: string;
        origMarkerEnd: string | null;
      }> = [];

      const edgeLabelMap = new Map<string, SVGGElement>();
      container.querySelectorAll<SVGGElement>("g.edgeLabel").forEach((lblGroup) => {
        const inner = lblGroup.querySelector<SVGGElement>("[data-id]");
        const eid = inner?.getAttribute("data-id");
        if (eid) edgeLabelMap.set(eid, lblGroup);
      });

      const seenPaths = new Set<SVGPathElement>();
      container
        .querySelectorAll<SVGPathElement>("path.flowchart-link, g.edgePaths path")
        .forEach((pathEl) => {
          if (seenPaths.has(pathEl)) return;
          seenPaths.add(pathEl);
          const eid = pathEl.getAttribute("data-id") || pathEl.id || "";
          const endpoints = parseMermaidEdgeEndpoints(eid, knownNodeIds);
          if (!endpoints) return;
          const origMarker =
            pathEl.dataset.origMarkerEnd ?? pathEl.getAttribute("marker-end") ?? "";
          pathEl.dataset.origMarkerEnd = origMarker;
          edgeEntries.push({
            pathEl,
            labelEl: edgeLabelMap.get(eid) ?? null,
            src: endpoints[0],
            dst: endpoints[1],
            origMarkerEnd: origMarker || null,
          });
        });

      // Snapshot original inline styles on node shapes once so hover cleanup restores Mermaid classDef borders cleanly
      nodes.forEach((n) => {
        n.querySelectorAll<SVGElement>("rect, circle, path.basic, polygon").forEach((shape) => {
          if (shape.dataset.origStyle === undefined) {
            shape.dataset.origStyle = shape.getAttribute("style") ?? "";
          }
        });
      });

      const activeRouteColor = isLight ? "#7c3aed" : "#a78bfa";
      const activeLabelColor = isLight ? "#5b21b6" : "#ddd6fe";

      const clearHoverHighlight = () => {
        svgEl.classList.remove("devlens-has-hover");
        nodes.forEach((n) => {
          n.classList.remove("devlens-node-hovered", "devlens-node-neighbor");
          n.style.removeProperty("opacity");
          n.querySelectorAll<SVGElement>("rect, circle, path.basic, polygon").forEach((shape) => {
            if (shape.dataset.origStyle !== undefined) {
              if (shape.dataset.origStyle) {
                shape.setAttribute("style", shape.dataset.origStyle);
              } else {
                shape.removeAttribute("style");
              }
            }
          });
        });
        edgeEntries.forEach(({ pathEl, labelEl, origMarkerEnd }) => {
          pathEl.classList.remove("devlens-edge-active");
          pathEl.style.removeProperty("stroke");
          pathEl.style.removeProperty("stroke-width");
          pathEl.style.removeProperty("opacity");
          if (origMarkerEnd) {
            pathEl.setAttribute("marker-end", origMarkerEnd);
          } else {
            pathEl.removeAttribute("marker-end");
          }
          if (labelEl) {
            labelEl.classList.remove("devlens-edge-label-active");
            labelEl.style.removeProperty("opacity");
            labelEl.querySelectorAll<HTMLElement>("span, p").forEach((t) => {
              t.style.removeProperty("color");
              t.style.removeProperty("font-weight");
            });
          }
        });
        setHoveredNode(null);
      };

      const applyHoverHighlight = (activeId: string) => {
        clearHoverHighlight();
        const activeEl = nodeElById.get(activeId);
        if (!activeEl) return;

        svgEl.classList.add("devlens-has-hover");

        // Dim all nodes first via inline !important so Mermaid scoped #id styles cannot override
        nodes.forEach((n) => {
          n.style.setProperty("opacity", "0.35", "important");
        });

        activeEl.classList.add("devlens-node-hovered");
        activeEl.style.setProperty("opacity", "1", "important");
        activeEl.querySelectorAll<SVGElement>("rect, circle, path.basic, polygon").forEach((shape) => {
          shape.style.setProperty("stroke", activeRouteColor, "important");
          shape.style.setProperty("stroke-width", "2.5px", "important");
        });

        let connCount = 0;
        edgeEntries.forEach(({ pathEl, labelEl, src, dst }) => {
          if (src === activeId || dst === activeId) {
            connCount += 1;
            pathEl.classList.add("devlens-edge-active");
            pathEl.style.setProperty("stroke", activeRouteColor, "important");
            pathEl.style.setProperty("stroke-width", "2.75px", "important");
            pathEl.style.setProperty("opacity", "1", "important");
            if (pathEl.dataset.origMarkerEnd) {
              pathEl.setAttribute("marker-end", `url(#${activeMarkerId})`);
            }
            if (labelEl) {
              labelEl.classList.add("devlens-edge-label-active");
              labelEl.style.setProperty("opacity", "1", "important");
              labelEl.querySelectorAll<HTMLElement>("span, p").forEach((t) => {
                t.style.setProperty("color", activeLabelColor, "important");
                t.style.setProperty("font-weight", "600", "important");
              });
            }
            const otherId = src === activeId ? dst : src;
            const otherEl = nodeElById.get(otherId);
            if (otherEl) {
              otherEl.classList.add("devlens-node-neighbor");
              otherEl.style.setProperty("opacity", "1", "important");
            }
          } else {
            pathEl.style.setProperty("opacity", "0.16", "important");
            if (labelEl) {
              labelEl.style.setProperty("opacity", "0.18", "important");
            }
          }
        });

        const meta = nodeMetaById.get(activeId);
        if (meta) {
          setHoveredNode({
            title: meta.title,
            filePath: meta.filePath,
            connections: connCount,
          });
        }
      };

      // 4. Attach hover & keyboard focus listeners to every node in the diagram
      nodeElById.forEach((nodeEl, nodeId) => {
        nodeEl.onmouseenter = () => {
          if (isCanvasDraggingRef.current) return;
          applyHoverHighlight(nodeId);
        };
        nodeEl.onmouseleave = () => {
          if (isCanvasDraggingRef.current) return;
          clearHoverHighlight();
        };
        nodeEl.onfocus = () => applyHoverHighlight(nodeId);
        nodeEl.onblur = () => clearHoverHighlight();
      });

      return count;
    },
    [isLight, knownFiles, onSelectFile, reactId],
  );

  useEffect(() => {
    if (!svgMarkup || inlineSource) return;
    const count = wireClickableNodes(inlineSvgRef.current, false);
    setClickableCount(count);
  }, [svgMarkup, inlineSource, wireClickableNodes]);

  useEffect(() => {
    if (!svgMarkup || !isZoomOpen || showSource) return;
    wireClickableNodes(modalSvgRef.current, true);
  }, [svgMarkup, isZoomOpen, showSource, wireClickableNodes]);

  useEffect(() => {
    if (!isZoomOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setIsZoomOpen(false);
      } else if (e.key === "+" || e.key === "=") {
        setZoomScale((s) => Math.min(3, Number((s + 0.25).toFixed(2))));
      } else if (e.key === "-") {
        setZoomScale((s) => Math.max(0.4, Number((s - 0.25).toFixed(2))));
      } else if (e.key === "0") {
        setZoomScale(1);
        setPan({ x: 0, y: 0 });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isZoomOpen]);

  // Native non-passive wheel handler:
  // - fullCanvas: smooth cursor-centered mouse wheel / pinch zoom + Shift/trackpad 2D pan
  // - inline: Ctrl/Cmd + wheel zoom without triggering browser page zoom
  useEffect(() => {
    if (inlineSource) return;
    const vp = inlineViewportRef.current;
    if (!vp) return;

    const handleNativeWheel = (e: WheelEvent) => {
      if (fullCanvas) {
        e.preventDefault();
        e.stopPropagation();
        const rect = vp.getBoundingClientRect();
        const cursorX = e.clientX - rect.left;
        const cursorY = e.clientY - rect.top;
        canvasAutoFitRef.current = false;
        setCanvasFitted(false);

        if (e.ctrlKey || e.metaKey) {
          const factor = Math.exp(-e.deltaY * 0.008);
          setCanvasCamera((curr) =>
            computeCursorZoomTransform(curr, curr.zoom * factor, cursorX, cursorY),
          );
        } else if (e.shiftKey) {
          const panDelta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
          setCanvasCamera((curr) => ({ ...curr, x: Number((curr.x - panDelta).toFixed(2)) }));
        } else if (Math.abs(e.deltaX) > 2) {
          // 2-finger trackpad horizontal/diagonal pan
          setCanvasCamera((curr) => ({
            ...curr,
            x: Number((curr.x - e.deltaX).toFixed(2)),
            y: Number((curr.y - e.deltaY).toFixed(2)),
          }));
        } else {
          // Standard mouse wheel zooms smoothly toward the cursor
          const factor = Math.exp(-e.deltaY * 0.0022);
          setCanvasCamera((curr) =>
            computeCursorZoomTransform(curr, curr.zoom * factor, cursorX, cursorY),
          );
        }
        return;
      }

      // Inline doc mode: only intercept Ctrl/Cmd + wheel so normal page scroll stays natural
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        e.stopPropagation();
        setInlineFit(false);
        const delta = e.deltaY < 0 ? 0.15 : -0.15;
        setInlineZoom((z) => Math.min(2.5, Math.max(0.45, Number((z + delta).toFixed(2)))));
      }
    };

    vp.addEventListener("wheel", handleNativeWheel, { passive: false });
    return () => vp.removeEventListener("wheel", handleNativeWheel);
  }, [fullCanvas, inlineSource]);

  // Window-bound pointer drag handler (works smoothly across SVG nodes, edges, and window bounds)
  const handleInlinePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (inlineSource || (e.button !== 0 && e.button !== 1)) return;
      if (e.pointerType === "touch" && fullCanvas) return;
      const vp = inlineViewportRef.current;
      if (!vp) return;
      if (e.button === 1) e.preventDefault();

      dragDistanceRef.current = 0;

      if (fullCanvas) {
        const startX = e.clientX;
        const startY = e.clientY;
        const startCam = canvasCameraRef.current;

        const onWindowMove = (moveEvt: PointerEvent) => {
          const dx = moveEvt.clientX - startX;
          const dy = moveEvt.clientY - startY;
          const dist = Math.hypot(dx, dy);
          dragDistanceRef.current = dist;
          if (dist > 3) {
            if (!isCanvasDraggingRef.current) {
              isCanvasDraggingRef.current = true;
              setInlineDragging(true);
              canvasAutoFitRef.current = false;
              setCanvasFitted(false);
            }
            setCanvasCamera((curr) => ({
              ...curr,
              x: Number((startCam.x + dx).toFixed(2)),
              y: Number((startCam.y + dy).toFixed(2)),
            }));
          }
        };

        const onWindowUp = () => {
          window.removeEventListener("pointermove", onWindowMove);
          window.removeEventListener("pointerup", onWindowUp);
          window.removeEventListener("pointercancel", onWindowUp);
          isCanvasDraggingRef.current = false;
          setInlineDragging(false);
        };

        window.addEventListener("pointermove", onWindowMove);
        window.addEventListener("pointerup", onWindowUp);
        window.addEventListener("pointercancel", onWindowUp);
        return;
      }

      inlineDragRef.current = {
        x: e.clientX,
        y: e.clientY,
        scrollLeft: vp.scrollLeft,
        scrollTop: vp.scrollTop,
      };
      setInlineDragging(true);

      const onInlineMove = (moveEvt: PointerEvent) => {
        if (!inlineDragRef.current) return;
        const dx = moveEvt.clientX - inlineDragRef.current.x;
        const dy = moveEvt.clientY - inlineDragRef.current.y;
        dragDistanceRef.current = Math.hypot(dx, dy);
        if (dragDistanceRef.current > 3) {
          vp.scrollLeft = inlineDragRef.current.scrollLeft - dx;
          vp.scrollTop = inlineDragRef.current.scrollTop - dy;
        }
      };

      const onInlineUp = () => {
        window.removeEventListener("pointermove", onInlineMove);
        window.removeEventListener("pointerup", onInlineUp);
        window.removeEventListener("pointercancel", onInlineUp);
        inlineDragRef.current = null;
        setInlineDragging(false);
      };

      window.addEventListener("pointermove", onInlineMove);
      window.addEventListener("pointerup", onInlineUp);
      window.addEventListener("pointercancel", onInlineUp);
    },
    [fullCanvas, inlineSource],
  );

  const handleCanvasTouchStart = useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
      if (!fullCanvas || inlineSource) return;
      const vp = inlineViewportRef.current;
      if (!vp) return;
      const rect = vp.getBoundingClientRect();
      const cam = canvasCameraRef.current;

      if (e.touches.length === 2) {
        const [t1, t2] = [e.touches[0], e.touches[1]];
        const dist = Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
        canvasTouchRef.current = {
          mode: "pinch",
          startX: (t1.clientX + t2.clientX) / 2,
          startY: (t1.clientY + t2.clientY) / 2,
          camX: cam.x,
          camY: cam.y,
          startDist: Math.max(1, dist),
          startZoom: cam.zoom,
          midX: (t1.clientX + t2.clientX) / 2 - rect.left,
          midY: (t1.clientY + t2.clientY) / 2 - rect.top,
        };
      } else if (e.touches.length === 1) {
        const t = e.touches[0];
        dragDistanceRef.current = 0;
        canvasTouchRef.current = {
          mode: "pan",
          startX: t.clientX,
          startY: t.clientY,
          camX: cam.x,
          camY: cam.y,
          startDist: 1,
          startZoom: cam.zoom,
          midX: 0,
          midY: 0,
        };
      }
    },
    [fullCanvas, inlineSource],
  );

  const handleCanvasTouchMove = useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
      if (!fullCanvas || inlineSource || !canvasTouchRef.current) return;
      const st = canvasTouchRef.current;
      canvasAutoFitRef.current = false;
      setCanvasFitted(false);

      if (e.touches.length === 2 && st.mode === "pinch") {
        const [t1, t2] = [e.touches[0], e.touches[1]];
        const dist = Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
        const targetZoom = st.startZoom * (dist / st.startDist);
        const dx = (t1.clientX + t2.clientX) / 2 - st.startX;
        const dy = (t1.clientY + t2.clientY) / 2 - st.startY;
        const zoomed = computeCursorZoomTransform(
          { x: st.camX + dx, y: st.camY + dy, zoom: st.startZoom },
          targetZoom,
          st.midX,
          st.midY,
        );
        setCanvasCamera(zoomed);
      } else if (e.touches.length === 1 && st.mode === "pan") {
        const t = e.touches[0];
        const dx = t.clientX - st.startX;
        const dy = t.clientY - st.startY;
        dragDistanceRef.current = Math.hypot(dx, dy);
        setCanvasCamera((curr) => ({
          ...curr,
          x: Number((st.camX + dx).toFixed(2)),
          y: Number((st.camY + dy).toFixed(2)),
        }));
      }
    },
    [fullCanvas, inlineSource],
  );

  const handleCanvasTouchEnd = useCallback(() => {
    canvasTouchRef.current = null;
  }, []);

  const handleCopySource = useCallback(() => {
    navigator.clipboard.writeText(activeChartSource || chart);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  }, [activeChartSource, chart]);

  const slugTitle =
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "architecture-diagram";

  const handleDownloadSvg = useCallback(() => {
    if (!svgMarkup) return;
    const blob = new Blob([svgMarkup], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${slugTitle}.svg`;
    a.click();
    URL.revokeObjectURL(url);
  }, [svgMarkup, slugTitle]);

  const handleDownloadPng = useCallback(() => {
    const svgEl =
      modalSvgRef.current?.querySelector("svg") || inlineSvgRef.current?.querySelector("svg");
    if (!svgEl) return;

    const clone = svgEl.cloneNode(true) as SVGSVGElement;
    const rect = svgEl.getBoundingClientRect();
    const viewBox = svgEl.viewBox?.baseVal;
    const width = Math.max(800, Math.round(viewBox?.width || rect.width || 1200));
    const height = Math.max(500, Math.round(viewBox?.height || rect.height || 800));
    clone.setAttribute("width", String(width));
    clone.setAttribute("height", String(height));
    clone.style.width = `${width}px`;
    clone.style.height = `${height}px`;
    clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");

    const serialized = new XMLSerializer().serializeToString(clone);
    const svgDataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(serialized)}`;
    const img = new Image();
    img.onload = () => {
      const scale = 2;
      const canvas = document.createElement("canvas");
      canvas.width = width * scale;
      canvas.height = height * scale;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.fillStyle = isLight ? "#ffffff" : "#111116";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.scale(scale, scale);
      ctx.drawImage(img, 0, 0, width, height);
      canvas.toBlob((blob) => {
        if (!blob) return;
        const pngUrl = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = pngUrl;
        a.download = `${slugTitle}.png`;
        a.click();
        URL.revokeObjectURL(pngUrl);
      }, "image/png");
    };
    img.src = svgDataUrl;
  }, [isLight, slugTitle]);

  const handleModalPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (showSource) return;
      dragDistanceRef.current = 0;
      dragOriginRef.current = { x: e.clientX, y: e.clientY, panX: pan.x, panY: pan.y };
      setIsDragging(true);
    },
    [pan.x, pan.y, showSource],
  );

  const handleModalPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragOriginRef.current) return;
    const dx = e.clientX - dragOriginRef.current.x;
    const dy = e.clientY - dragOriginRef.current.y;
    dragDistanceRef.current = Math.hypot(dx, dy);
    setPan({
      x: dragOriginRef.current.panX + dx,
      y: dragOriginRef.current.panY + dy,
    });
  }, []);

  const handleModalPointerUp = useCallback(() => {
    dragOriginRef.current = null;
    setIsDragging(false);
  }, []);

  useEffect(() => {
    if (!isZoomOpen || showSource) return;
    const modalEl = modalViewportRef.current;
    if (!modalEl) return;

    const onModalWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const factor = Math.exp(-e.deltaY * (e.ctrlKey || e.metaKey ? 0.008 : 0.0022));
      setZoomScale((s) => Math.min(3.5, Math.max(0.3, Number((s * factor).toFixed(3)))));
    };

    modalEl.addEventListener("wheel", onModalWheel, { passive: false });
    return () => modalEl.removeEventListener("wheel", onModalWheel);
  }, [isZoomOpen, showSource]);

  const surfaceBg = isLight ? "#fafafc" : "#111116";
  const headerBg = isLight ? "#f4f4f7" : "#15151c";
  const borderColor = isLight ? "rgba(0, 0, 0, 0.12)" : "rgba(255, 255, 255, 0.13)";
  const mutedText = isLight ? "#52525b" : "#a1a1aa";
  const primaryText = isLight ? "#09090b" : "#f4f4f5";
  const controlBg = isLight ? "#ffffff" : "#1b1b22";
  const activeBg = isLight ? "#09090b" : "#ffffff";
  const activeText = isLight ? "#ffffff" : "#09090b";

  return (
    <>
      <style>{`
        .devlens-mermaid-svg g.node rect,
        .devlens-mermaid-svg g.node circle,
        .devlens-mermaid-svg g.node path.basic {
          filter: drop-shadow(0 2px 6px ${isLight ? "rgba(15, 23, 42, 0.08)" : "rgba(0, 0, 0, 0.35)"});
        }
        .devlens-mermaid-svg foreignObject {
          overflow: visible !important;
        }
        .devlens-mermaid-svg g.cluster > rect {
          rx: 14px;
          ry: 14px;
          pointer-events: none;
        }
        .devlens-mermaid-svg g.node {
          pointer-events: all;
        }
        .devlens-mermaid-svg .cluster-label span,
        .devlens-mermaid-svg .cluster-label p {
          font-family: var(--mf-font, Inter, ui-sans-serif, system-ui, sans-serif) !important;
          font-size: 10.5px !important;
          font-weight: 700 !important;
          letter-spacing: 0.05em !important;
          text-transform: uppercase !important;
          white-space: nowrap !important;
        }
        .devlens-mermaid-svg .devlens-node-title {
          font-weight: 600;
          font-size: 12px;
          color: ${isLight ? "#0f172a" : "#f4f4f5"};
        }
        .devlens-mermaid-svg .devlens-node-single {
          font-weight: 600;
          font-size: 11.5px;
          color: ${isLight ? "#0f172a" : "#f4f4f5"};
          white-space: nowrap;
        }
        .devlens-mermaid-svg .devlens-node-file {
          font-family: var(--mf-mono, ui-monospace, monospace);
          font-size: 10px;
          color: ${isLight ? "#475569" : "#94a3b8"};
        }
        .devlens-mermaid-svg .edgePath path,
        .devlens-mermaid-svg .flowchart-link {
          stroke-linejoin: round !important;
          stroke-linecap: round !important;
          transition: opacity 0.16s ease, stroke 0.16s ease, stroke-width 0.16s ease;
        }
        .devlens-mermaid-svg .edgeLabel,
        .devlens-mermaid-svg .edgeLabel span,
        .devlens-mermaid-svg .edgeLabel p,
        .devlens-mermaid-svg .labelBkg {
          font-family: var(--mf-font, Inter, ui-sans-serif, system-ui, sans-serif) !important;
          font-size: 11px !important;
          overflow: visible !important;
          white-space: nowrap !important;
          transition: opacity 0.16s ease, color 0.16s ease;
        }
        .devlens-mermaid-svg .labelBkg {
          padding: 1px 5px !important;
          border-radius: 4px !important;
        }
        .devlens-mermaid-svg g.node {
          transition: opacity 0.16s ease, filter 0.16s ease;
        }
        .devlens-mermaid-svg svg.devlens-has-hover g.node {
          opacity: 0.38;
        }
        .devlens-mermaid-svg svg.devlens-has-hover g.node.devlens-node-neighbor {
          opacity: 1;
        }
        .devlens-mermaid-svg svg.devlens-has-hover g.node.devlens-node-hovered {
          opacity: 1;
        }
        .devlens-mermaid-svg svg.devlens-has-hover g.node.devlens-node-hovered rect,
        .devlens-mermaid-svg svg.devlens-has-hover g.node.devlens-node-hovered circle,
        .devlens-mermaid-svg svg.devlens-has-hover g.node.devlens-node-hovered path.basic {
          stroke: ${isLight ? "#7c3aed" : "#a78bfa"} !important;
          stroke-width: 2.25px !important;
          filter: drop-shadow(0 4px 12px ${isLight ? "rgba(124, 58, 237, 0.25)" : "rgba(167, 139, 250, 0.35)"}) !important;
        }
        .devlens-mermaid-svg svg.devlens-has-hover path.flowchart-link {
          opacity: 0.2;
        }
        .devlens-mermaid-svg svg.devlens-has-hover path.flowchart-link.devlens-edge-active {
          opacity: 1 !important;
          stroke: ${isLight ? "#7c3aed" : "#a78bfa"} !important;
          stroke-width: 2.5px !important;
        }
        .devlens-mermaid-svg svg.devlens-has-hover g.edgeLabel {
          opacity: 0.22;
        }
        .devlens-mermaid-svg svg.devlens-has-hover g.edgeLabel.devlens-edge-label-active {
          opacity: 1 !important;
          font-weight: 600 !important;
          color: ${isLight ? "#5b21b6" : "#ddd6fe"} !important;
        }
        .devlens-mermaid-svg g.devlens-clickable-node {
          cursor: pointer;
        }
        .devlens-mermaid-svg g.devlens-clickable-node:hover {
          filter: drop-shadow(0 0 6px ${isLight ? "rgba(37, 99, 235, 0.45)" : "rgba(96, 165, 250, 0.55)"});
        }
        .devlens-mermaid-svg g.devlens-clickable-node:focus-visible rect,
        .devlens-mermaid-svg g.devlens-clickable-node:focus-visible polygon,
        .devlens-mermaid-svg g.devlens-clickable-node:focus-visible path {
          stroke-width: 2.5px !important;
          stroke: ${isLight ? "#1d4ed8" : "#60a5fa"} !important;
        }
        .devlens-mmd-card button:focus-visible,
        .devlens-mmd-modal button:focus-visible {
          outline: 2px solid ${isLight ? "#1d4ed8" : "#60a5fa"};
          outline-offset: 2px;
        }
        .devlens-mmd-card button:hover,
        .devlens-mmd-modal button:hover {
          filter: brightness(${isLight ? "0.95" : "1.12"});
        }
        .devlens-mmd-modal-svg svg {
          width: 100% !important;
          max-width: 100% !important;
          height: auto !important;
        }
        @media (prefers-reduced-motion: reduce) {
          .devlens-mmd-modal *,
          .devlens-mmd-card * {
            transition: none !important;
          }
        }
      `}</style>
      <div
        className="devlens-mmd-card"
        style={{
          position: "relative",
          width: "100%",
          height: fullCanvas ? "100%" : "auto",
          backgroundColor: fullCanvas ? (isLight ? "#f8f8fa" : "#08080a") : surfaceBg,
          border: fullCanvas ? "none" : `1px solid ${borderColor}`,
          borderRadius: fullCanvas ? 0 : 10,
          overflow: "hidden",
          display: "flex",
          flexDirection: "column",
        }}
      >
        {/* Inline Header Toolbar (hidden in fullCanvas where floating HUD lives at bottom-right) */}
        {!fullCanvas && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              flexWrap: "wrap",
              gap: 8,
              padding: "10px 14px",
              borderBottom: `1px solid ${borderColor}`,
              backgroundColor: headerBg,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", minWidth: 0 }}>
              <span
                style={{
                  fontFamily: "var(--mf-mono, monospace)",
                  fontSize: "0.75rem",
                  fontWeight: 600,
                  color: primaryText,
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                }}
              >
                {title}
              </span>
              {hoveredNode && !inlineSource ? (
                <span
                  style={{
                    fontFamily: "var(--mf-mono, monospace)",
                    fontSize: "0.7rem",
                    color: isLight ? "#5b21b6" : "#ddd6fe",
                    backgroundColor: isLight ? "#f5f3ff" : "rgba(124, 58, 237, 0.2)",
                    border: `1px solid ${isLight ? "#c4b5fd" : "rgba(167, 139, 250, 0.4)"}`,
                    borderRadius: 999,
                    padding: "2px 10px",
                    whiteSpace: "nowrap",
                  }}
                >
                  <strong>{hoveredNode.title}</strong>
                  {hoveredNode.filePath ? `  ${hoveredNode.filePath} ↗` : `  (${hoveredNode.connections} routes)`}
                </span>
              ) : (
                clickableCount > 0 &&
                !inlineSource && (
                  <span
                    style={{
                      fontFamily: "var(--mf-mono, monospace)",
                      fontSize: "0.6875rem",
                      color: isLight ? "#1d4ed8" : "#93c5fd",
                      backgroundColor: isLight ? "#eff6ff" : "rgba(59, 130, 246, 0.14)",
                      border: `1px solid ${isLight ? "#bfdbfe" : "rgba(96, 165, 250, 0.3)"}`,
                      borderRadius: 999,
                      padding: "2px 8px",
                      whiteSpace: "nowrap",
                    }}
                  >
                    Hover to trace routes · Click any node to open file
                  </span>
                )
              )}
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              {svgMarkup && !inlineSource && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setInlineFit(false);
                      setInlineZoom((z) => Math.max(0.45, Number((z - 0.15).toFixed(2))));
                    }}
                    aria-label="Zoom out diagram"
                    title="Zoom out"
                    style={inlineBtnStyle(controlBg, borderColor, primaryText)}
                  >
                    -
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setInlineFit(false);
                      setInlineZoom(1);
                    }}
                    aria-label="Reset diagram zoom to 100%"
                    title="Reset zoom to 100% scrollable view"
                    style={inlineBtnStyle(controlBg, borderColor, primaryText)}
                  >
                    {inlineFit ? "Fit" : `${Math.round(inlineZoom * 100)}%`}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setInlineFit(false);
                      setInlineZoom((z) => Math.min(2.5, Number((z + 0.15).toFixed(2))));
                    }}
                    aria-label="Zoom in diagram"
                    title="Zoom in"
                    style={inlineBtnStyle(controlBg, borderColor, primaryText)}
                  >
                    +
                  </button>
                  <button
                    type="button"
                    onClick={() => setInlineFit((v) => !v)}
                    aria-pressed={inlineFit}
                    title={inlineFit ? "Switch to scrollable 1:1 view" : "Fit full diagram to width"}
                    style={inlineBtnStyle(
                      inlineFit ? activeBg : controlBg,
                      borderColor,
                      inlineFit ? activeText : primaryText,
                    )}
                  >
                    Fit
                  </button>
                </>
              )}

              {svgMarkup && (
                <>
                  <button
                    type="button"
                    onClick={handleDownloadPng}
                    aria-label={`Download ${title} as PNG`}
                    title="Download PNG"
                    style={inlineBtnStyle(controlBg, borderColor, primaryText)}
                  >
                    PNG
                  </button>
                  <button
                    type="button"
                    onClick={handleDownloadSvg}
                    aria-label={`Download ${title} as SVG`}
                    title="Download SVG"
                    style={inlineBtnStyle(controlBg, borderColor, primaryText)}
                  >
                    SVG
                  </button>
                </>
              )}

              <button
                type="button"
                onClick={() => setInlineSource((v) => !v)}
                aria-pressed={inlineSource}
                style={inlineBtnStyle(
                  inlineSource ? activeBg : controlBg,
                  borderColor,
                  inlineSource ? activeText : primaryText,
                )}
              >
                {inlineSource ? "Diagram" : "Code"}
              </button>

              {onOpenOnCanvas && (
                <button
                  type="button"
                  onClick={onOpenOnCanvas}
                  title="Open this architecture diagram on the full Studio canvas"
                  style={inlineBtnStyle(controlBg, borderColor, primaryText)}
                >
                  Full Canvas
                </button>
              )}

              <button
                type="button"
                onClick={() => {
                  setZoomScale(1);
                  setPan({ x: 0, y: 0 });
                  setShowSource(false);
                  setIsZoomOpen(true);
                }}
                aria-label={`Inspect ${title} fullscreen`}
                style={inlineBtnStyle(controlBg, borderColor, primaryText)}
              >
                Inspect
              </button>

              {externalDiagramUrl && (
                <a
                  href={externalDiagramUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={
                    sourceLabel === "GitDiagram"
                      ? "Loaded live from GitDiagram. Open on gitdiagram.com"
                      : "Open or generate on gitdiagram.com"
                  }
                  style={{
                    ...inlineBtnStyle(
                      sourceLabel === "GitDiagram"
                        ? isLight
                          ? "#f5f3ff"
                          : "rgba(124, 58, 237, 0.22)"
                        : controlBg,
                      sourceLabel === "GitDiagram"
                        ? isLight
                          ? "#c4b5fd"
                          : "rgba(167, 139, 250, 0.45)"
                        : borderColor,
                      sourceLabel === "GitDiagram"
                        ? isLight
                          ? "#5b21b6"
                          : "#ddd6fe"
                        : primaryText,
                    ),
                    textDecoration: "none",
                  }}
                >
                  {sourceLabel === "GitDiagram" ? "GitDiagram ✓ ↗" : "GitDiagram ↗"}
                </a>
              )}
            </div>
          </div>
        )}

        {/* Scrollable / Interactive 2D Pan & Zoom Diagram Viewport */}
        <div
          ref={inlineViewportRef}
          className={fullCanvas && !inlineSource ? undefined : "devlens-scroll"}
          onPointerDown={handleInlinePointerDown}
          onTouchStart={fullCanvas ? handleCanvasTouchStart : undefined}
          onTouchMove={fullCanvas ? handleCanvasTouchMove : undefined}
          onTouchEnd={fullCanvas ? handleCanvasTouchEnd : undefined}
          onTouchCancel={fullCanvas ? handleCanvasTouchEnd : undefined}
          onDragStart={(e) => {
            if (!inlineSource) e.preventDefault();
          }}
          onDoubleClick={(e) => {
            if (!fullCanvas || inlineSource) return;
            if ((e.target as HTMLElement)?.closest?.("g.node")) return;
            fitCanvasToViewport();
          }}
          style={{
            flex: fullCanvas ? 1 : undefined,
            width: "100%",
            height: fullCanvas ? "100%" : "auto",
            minHeight: fullCanvas ? 320 : compact ? 320 : 280,
            maxHeight: fullCanvas ? "100%" : compact ? 520 : 620,
            overflow: fullCanvas && !inlineSource ? "hidden" : "auto",
            padding: fullCanvas ? (inlineSource ? "76px 32px 84px" : 0) : "20px",
            boxSizing: "border-box",
            cursor: inlineSource ? "default" : inlineDragging ? "grabbing" : "grab",
            userSelect: inlineSource ? "text" : "none",
            touchAction: fullCanvas && !inlineSource ? "none" : "auto",
            backgroundColor: fullCanvas ? "transparent" : surfaceBg,
            position: "relative",
          }}
        >
          {inlineSource ? (
            <pre
              style={{
                margin: 0,
                padding: 16,
                borderRadius: 8,
                backgroundColor: isLight ? "#ffffff" : "#0a0a0d",
                border: `1px solid ${borderColor}`,
                fontFamily: "var(--mf-mono, monospace)",
                fontSize: "0.8125rem",
                lineHeight: 1.6,
                color: primaryText,
                overflowX: "auto",
              }}
            >
              <code>{activeChartSource || chart}</code>
            </pre>
          ) : svgMarkup && memoizedSvgHtml ? (
            <div
              ref={inlineSvgRef}
              className="devlens-mermaid-svg"
              style={
                fullCanvas
                  ? {
                      position: "absolute",
                      left: 0,
                      top: 0,
                      transform: `translate3d(${canvasCamera.x}px, ${canvasCamera.y}px, 0) scale(${canvasCamera.zoom})`,
                      transformOrigin: "0 0",
                      willChange: inlineDragging ? "transform" : undefined,
                    }
                  : {
                      display: "inline-flex",
                      minWidth: "100%",
                      justifyContent: "center",
                      alignItems: "flex-start",
                    }
              }
              dangerouslySetInnerHTML={memoizedSvgHtml}
            />
          ) : renderError ? (
            <div style={{ width: "100%" }}>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  flexWrap: "wrap",
                  gap: 8,
                  marginBottom: 10,
                }}
              >
                <span
                  style={{
                    fontFamily: "var(--mf-mono, monospace)",
                    fontSize: "0.75rem",
                    color: mutedText,
                  }}
                >
                  {/dynamically imported module|Failed to fetch|Loading chunk/i.test(renderError)
                    ? "App updated on server. Reload the page to load the latest diagram renderer."
                    : `Diagram preview error: ${renderError.slice(0, 140)}`}
                </span>
                <div style={{ display: "flex", gap: 6 }}>
                  <button
                    type="button"
                    onClick={() => setRetryNonce((n) => n + 1)}
                    style={inlineBtnStyle(controlBg, borderColor, primaryText)}
                  >
                    Retry
                  </button>
                  {/dynamically imported module|Failed to fetch|Loading chunk/i.test(renderError) && (
                    <button
                      type="button"
                      onClick={() => window.location.reload()}
                      style={inlineBtnStyle(activeBg, borderColor, activeText)}
                    >
                      Reload Page
                    </button>
                  )}
                </div>
              </div>
              <pre
                className="devlens-scroll"
                style={{
                  margin: 0,
                  padding: 12,
                  borderRadius: 6,
                  backgroundColor: isLight ? "#ffffff" : "#0a0a0d",
                  border: `1px solid ${borderColor}`,
                  fontFamily: "var(--mf-mono, monospace)",
                  fontSize: "0.75rem",
                  lineHeight: 1.55,
                  color: primaryText,
                  overflowX: "auto",
                }}
              >
                <code>{activeChartSource || chart}</code>
              </pre>
            </div>
          ) : (
            <div
              role="status"
              style={{
                fontFamily: "var(--mf-mono, monospace)",
                fontSize: "0.75rem",
                color: mutedText,
                padding: "48px 16px",
                textAlign: "center",
              }}
            >
              Rendering architecture diagram...
            </div>
          )}
        </div>

        {/* Inline Scroll Hint Footer (non-intrusive, never overlaps buttons) */}
        {!fullCanvas && svgMarkup && !inlineSource && !inlineFit && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 12,
              padding: "6px 14px",
              borderTop: `1px solid ${borderColor}`,
              backgroundColor: headerBg,
              fontFamily: "var(--mf-mono, monospace)",
              fontSize: "0.6875rem",
              color: mutedText,
            }}
          >
            <span>Scroll or drag to pan. Ctrl+scroll to zoom.</span>
            <span>{Math.round(inlineZoom * 100)}%</span>
          </div>
        )}

        {/* Full-Canvas Floating Controls & Hover Inspector Pill (matches Main Studio HUD) */}
        {fullCanvas && (
          <>
            {hoveredNode && !inlineSource && (
              <div
                style={{
                  position: "absolute",
                  top: 20,
                  right: 20,
                  padding: "7px 14px",
                  borderRadius: 999,
                  backgroundColor: isLight ? "rgba(255, 255, 255, 0.96)" : "rgba(20, 20, 26, 0.94)",
                  border: `1px solid ${isLight ? "#c4b5fd" : "rgba(167, 139, 250, 0.45)"}`,
                  boxShadow: isLight
                    ? "0 4px 16px rgba(124, 58, 237, 0.12)"
                    : "0 6px 20px rgba(0, 0, 0, 0.5)",
                  fontFamily: "var(--mf-mono, monospace)",
                  fontSize: "0.75rem",
                  color: primaryText,
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 8,
                  pointerEvents: "none",
                  zIndex: 25,
                }}
              >
                <strong style={{ fontWeight: 600 }}>{hoveredNode.title}</strong>
                {hoveredNode.filePath ? (
                  <span style={{ color: isLight ? "#6d28d9" : "#c4b5fd" }}>
                    {hoveredNode.filePath} ↗
                  </span>
                ) : (
                  <span style={{ color: mutedText }}>
                    {hoveredNode.connections} connected route{hoveredNode.connections === 1 ? "" : "s"}
                  </span>
                )}
              </div>
            )}

            {clickableCount > 0 && !inlineSource && (
              <div
                style={{
                  position: "absolute",
                  left: 20,
                  bottom: 20,
                  padding: "6px 12px",
                  borderRadius: 999,
                  backgroundColor: isLight ? "rgba(255, 255, 255, 0.94)" : "rgba(18, 18, 22, 0.9)",
                  border: `1px solid ${borderColor}`,
                  fontFamily: "var(--mf-mono, monospace)",
                  fontSize: "0.6875rem",
                  color: mutedText,
                  pointerEvents: "none",
                  zIndex: 20,
                }}
              >
                Drag to pan · Scroll to zoom · Hover to trace routes · Click node to open file
              </div>
            )}

            <div
              style={{
                position: "absolute",
                right: 20,
                bottom: 20,
                display: "flex",
                alignItems: "center",
                gap: 6,
                padding: "5px 8px",
                borderRadius: 12,
                backgroundColor: isLight ? "rgba(255, 255, 255, 0.95)" : "rgba(18, 18, 22, 0.9)",
                backdropFilter: "blur(12px)",
                border: `1px solid ${borderColor}`,
                boxShadow: isLight
                  ? "0 4px 16px rgba(0, 0, 0, 0.08)"
                  : "0 6px 20px rgba(0, 0, 0, 0.45)",
                zIndex: 20,
              }}
            >
              {svgMarkup && !inlineSource && (
                <>
                  <button
                    type="button"
                    onClick={() => zoomCanvasAroundCenter(0.8)}
                    aria-label="Zoom out diagram"
                    style={inlineBtnStyle(controlBg, borderColor, primaryText)}
                  >
                    -
                  </button>
                  <button
                    type="button"
                    onClick={resetCanvasTo100}
                    aria-label="Reset diagram zoom to 100%"
                    title="Reset zoom to 100%"
                    style={inlineBtnStyle(controlBg, borderColor, primaryText)}
                  >
                    {`${Math.round(canvasCamera.zoom * 100)}%`}
                  </button>
                  <button
                    type="button"
                    onClick={() => zoomCanvasAroundCenter(1.25)}
                    aria-label="Zoom in diagram"
                    style={inlineBtnStyle(controlBg, borderColor, primaryText)}
                  >
                    +
                  </button>
                  <button
                    type="button"
                    onClick={fitCanvasToViewport}
                    aria-pressed={canvasFitted}
                    title="Fit full diagram to viewport (or double-click canvas)"
                    style={inlineBtnStyle(
                      canvasFitted ? activeBg : controlBg,
                      borderColor,
                      canvasFitted ? activeText : primaryText,
                    )}
                  >
                    Fit
                  </button>
                </>
              )}
              {svgMarkup && (
                <>
                  <button
                    type="button"
                    onClick={handleDownloadPng}
                    style={inlineBtnStyle(controlBg, borderColor, primaryText)}
                  >
                    PNG
                  </button>
                  <button
                    type="button"
                    onClick={handleDownloadSvg}
                    style={inlineBtnStyle(controlBg, borderColor, primaryText)}
                  >
                    SVG
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => setInlineSource((v) => !v)}
                aria-pressed={inlineSource}
                style={inlineBtnStyle(
                  inlineSource ? activeBg : controlBg,
                  borderColor,
                  inlineSource ? activeText : primaryText,
                )}
              >
                {inlineSource ? "Diagram" : "Source"}
              </button>
              <button
                type="button"
                onClick={handleCopySource}
                style={inlineBtnStyle(controlBg, borderColor, primaryText)}
              >
                {copied ? "Copied" : "Copy"}
              </button>
              {externalDiagramUrl && (
                <a
                  href={externalDiagramUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={
                    sourceLabel === "GitDiagram"
                      ? "Diagram loaded from GitDiagram. Open on gitdiagram.com"
                      : "Open or generate on gitdiagram.com"
                  }
                  style={{
                    ...inlineBtnStyle(
                      sourceLabel === "GitDiagram" ? (isLight ? "#f5f3ff" : "rgba(124,58,237,0.22)") : controlBg,
                      sourceLabel === "GitDiagram" ? (isLight ? "#c4b5fd" : "rgba(167,139,250,0.45)") : borderColor,
                      sourceLabel === "GitDiagram" ? (isLight ? "#5b21b6" : "#ddd6fe") : primaryText,
                    ),
                    textDecoration: "none",
                  }}
                >
                  {sourceLabel === "GitDiagram" ? "GitDiagram ✓ ↗" : "GitDiagram ↗"}
                </a>
              )}
            </div>
          </>
        )}
      </div>

      {/* Fullscreen Pan & Zoom Modal */}
      {isZoomOpen && (
        <div
          className="devlens-mmd-modal"
          role="dialog"
          aria-modal="true"
          aria-label={title}
          onClick={() => setIsZoomOpen(false)}
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 2000,
            backgroundColor: isLight ? "rgba(9, 9, 11, 0.55)" : "rgba(0, 0, 0, 0.78)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: 20,
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              width: "min(1260px, 96vw)",
              maxHeight: "92vh",
              backgroundColor: isLight ? "#ffffff" : "#111116",
              border: `1px solid ${borderColor}`,
              borderRadius: 12,
              display: "flex",
              flexDirection: "column",
              overflow: "hidden",
              boxShadow: "0 24px 64px rgba(0, 0, 0, 0.35)",
            }}
          >
            {/* Modal Header */}
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                flexWrap: "wrap",
                gap: 8,
                padding: "12px 16px",
                borderBottom: `1px solid ${borderColor}`,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <span
                  style={{
                    fontFamily: "var(--mf-mono, monospace)",
                    fontSize: "0.8125rem",
                    fontWeight: 600,
                    color: primaryText,
                  }}
                >
                  {title}
                </span>
                {!showSource && (
                  <span
                    style={{
                      fontFamily: "var(--mf-mono, monospace)",
                      fontSize: "0.6875rem",
                      color: mutedText,
                    }}
                  >
                    Drag to pan · Ctrl+scroll to zoom
                    {clickableCount > 0 ? " · Click node to open file" : ""}
                  </span>
                )}
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                {!showSource && (
                  <>
                    <button
                      type="button"
                      onClick={() =>
                        setZoomScale((s) => Math.max(0.4, Number((s - 0.25).toFixed(2))))
                      }
                      aria-label="Zoom out diagram"
                      style={modalBtnStyle(controlBg, borderColor, primaryText)}
                    >
                      -
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setZoomScale(1);
                        setPan({ x: 0, y: 0 });
                      }}
                      aria-label="Reset diagram zoom and pan"
                      title="Reset zoom and position (0)"
                      style={modalBtnStyle(controlBg, borderColor, primaryText)}
                    >
                      {Math.round(zoomScale * 100)}%
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setZoomScale((s) => Math.min(3, Number((s + 0.25).toFixed(2))))
                      }
                      aria-label="Zoom in diagram"
                      style={modalBtnStyle(controlBg, borderColor, primaryText)}
                    >
                      +
                    </button>
                    {svgMarkup && (
                      <>
                        <button
                          type="button"
                          onClick={handleDownloadPng}
                          style={modalBtnStyle(controlBg, borderColor, primaryText)}
                        >
                          PNG
                        </button>
                        <button
                          type="button"
                          onClick={handleDownloadSvg}
                          style={modalBtnStyle(controlBg, borderColor, primaryText)}
                        >
                          SVG
                        </button>
                      </>
                    )}
                  </>
                )}
                <button
                  type="button"
                  onClick={() => setShowSource((v) => !v)}
                  style={modalBtnStyle(controlBg, borderColor, primaryText)}
                >
                  {showSource ? "Diagram" : "Mermaid Source"}
                </button>
                <button
                  type="button"
                  onClick={handleCopySource}
                  style={modalBtnStyle(controlBg, borderColor, primaryText)}
                >
                  {copied ? "Copied" : "Copy"}
                </button>
                <button
                  type="button"
                  onClick={() => setIsZoomOpen(false)}
                  aria-label="Close diagram modal"
                  style={modalBtnStyle(controlBg, borderColor, primaryText)}
                >
                  Close
                </button>
              </div>
            </div>

            {/* Interactive Pan/Zoom Modal Body */}
            <div
              ref={modalViewportRef}
              className="devlens-scroll"
              onPointerDown={handleModalPointerDown}
              onPointerMove={handleModalPointerMove}
              onPointerUp={handleModalPointerUp}
              onPointerLeave={handleModalPointerUp}
              onDragStart={(e) => {
                if (!showSource) e.preventDefault();
              }}
              style={{
                flex: 1,
                overflow: showSource ? "auto" : "hidden",
                padding: 24,
                display: "flex",
                justifyContent: showSource ? "stretch" : "center",
                alignItems: showSource ? "stretch" : "center",
                minHeight: 340,
                backgroundColor: surfaceBg,
                cursor: showSource ? "default" : isDragging ? "grabbing" : "grab",
                userSelect: showSource ? "text" : "none",
                touchAction: showSource ? "auto" : "none",
              }}
            >
              {showSource || !svgMarkup ? (
                <pre
                  style={{
                    width: "100%",
                    margin: 0,
                    padding: 16,
                    borderRadius: 8,
                    backgroundColor: isLight ? "#ffffff" : "#0a0a0d",
                    border: `1px solid ${borderColor}`,
                    fontFamily: "var(--mf-mono, monospace)",
                    fontSize: "0.8125rem",
                    lineHeight: 1.6,
                    color: primaryText,
                    overflowX: "auto",
                  }}
                >
                  <code>{activeChartSource || chart}</code>
                </pre>
              ) : memoizedSvgHtml ? (
                <div
                  ref={modalSvgRef}
                  className="devlens-mermaid-svg devlens-mmd-modal-svg"
                  style={{
                    transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoomScale})`,
                    transformOrigin: "center center",
                    transition: isDragging ? "none" : "transform 0.12s ease",
                    width: "100%",
                    display: "flex",
                    justifyContent: "center",
                  }}
                  dangerouslySetInnerHTML={memoizedSvgHtml}
                />
              ) : null}
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function inlineBtnStyle(bg: string, border: string, color: string): React.CSSProperties {
  return {
    minHeight: 30,
    minWidth: 30,
    padding: "3px 9px",
    borderRadius: 6,
    border: `1px solid ${border}`,
    backgroundColor: bg,
    color,
    fontFamily: "var(--mf-mono, monospace)",
    fontSize: "0.72rem",
    fontWeight: 500,
    cursor: "pointer",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
  };
}

function modalBtnStyle(bg: string, border: string, color: string): React.CSSProperties {
  return {
    minHeight: 34,
    minWidth: 34,
    padding: "4px 10px",
    borderRadius: 6,
    border: `1px solid ${border}`,
    backgroundColor: bg,
    color,
    fontFamily: "var(--mf-mono, monospace)",
    fontSize: "0.75rem",
    cursor: "pointer",
  };
}
