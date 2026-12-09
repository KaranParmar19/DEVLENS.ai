import React, { useEffect, useId, useState, useCallback, useRef } from "react";

interface MermaidDiagramCardProps {
  chart: string;
  title?: string;
  theme?: "dark" | "light";
  compact?: boolean;
  onSelectFile?: (path: string) => void;
  knownFiles?: string[];
}

const FILE_TOKEN_RE = /([A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,8})/g;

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
      // Prefer shortest path when multiple files share a suffix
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
 * routing, clickable file nodes, drag-to-pan/zoom modal, Mermaid source view, and SVG/PNG export.
 */
export function MermaidDiagramCard({
  chart,
  title = "System Architecture",
  theme = "light",
  compact = false,
  onSelectFile,
  knownFiles = [],
}: MermaidDiagramCardProps) {
  const reactId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const isLight = theme === "light";

  const [svgMarkup, setSvgMarkup] = useState<string | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [isZoomOpen, setIsZoomOpen] = useState(false);
  const [zoomScale, setZoomScale] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);
  const [clickableCount, setClickableCount] = useState(0);

  const inlineSvgRef = useRef<HTMLDivElement>(null);
  const modalSvgRef = useRef<HTMLDivElement>(null);
  const dragOriginRef = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);
  const dragDistanceRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    setSvgMarkup(null);
    setRenderError(null);
    setClickableCount(0);

    const trimmed = chart.trim();
    if (!trimmed) {
      setRenderError("Empty diagram definition.");
      return;
    }

    (async () => {
      try {
        const mod = await import("@streamdown/mermaid");
        const instance = mod.mermaid.getMermaid({
          startOnLoad: false,
          securityLevel: "strict",
          theme: isLight ? "base" : "dark",
          flowchart: {
            useMaxWidth: true,
            htmlLabels: true,
            curve: "stepAfter",
            nodeSpacing: 38,
            rankSpacing: 52,
            padding: 15,
          },
          themeVariables: isLight
            ? {
                background: "#fafafc",
                primaryColor: "#dbeafe",
                primaryTextColor: "#0f172a",
                primaryBorderColor: "#2563eb",
                lineColor: "#64748b",
                secondaryColor: "#fef3c7",
                tertiaryColor: "#f8fafc",
                clusterBkg: "#f8fafc",
                clusterBorder: "#cbd5e1",
                edgeLabelBackground: "#ffffff",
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
              },
        });

        const renderId = `devlens-mmd-${reactId}-${isLight ? "l" : "d"}`;
        const result = await instance.render(renderId, trimmed);
        if (!cancelled) {
          setSvgMarkup(result.svg);
        }
      } catch (err) {
        if (!cancelled) {
          setRenderError(err instanceof Error ? err.message : "Failed to render Mermaid diagram.");
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [chart, isLight, reactId]);

  // Enhance rendered Mermaid SVG nodes with click-to-open-file behavior
  const wireClickableNodes = useCallback(
    (container: HTMLDivElement | null, closeModalOnClick: boolean): number => {
      if (!container || !onSelectFile || knownFiles.length === 0) return 0;
      const nodes = container.querySelectorAll<SVGGElement>("g.node");
      let count = 0;

      nodes.forEach((nodeEl) => {
        const rawText = (nodeEl.textContent || "").replace(/\s+/g, " ").trim();
        const resolved = resolveDiagramFilePath(rawText, knownFiles);
        if (!resolved) return;

        count += 1;
        nodeEl.classList.add("devlens-clickable-node");
        nodeEl.setAttribute("data-file-path", resolved);
        nodeEl.setAttribute("role", "button");
        nodeEl.setAttribute("tabindex", "0");
        nodeEl.setAttribute("aria-label", `Open ${resolved}`);

        // Add native SVG tooltip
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
      });

      return count;
    },
    [knownFiles, onSelectFile],
  );

  useEffect(() => {
    if (!svgMarkup) return;
    const count = wireClickableNodes(inlineSvgRef.current, false);
    setClickableCount(count);
  }, [svgMarkup, wireClickableNodes]);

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

  const handleCopySource = useCallback(() => {
    navigator.clipboard.writeText(chart);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  }, [chart]);

  const slugTitle = title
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
      const a = document.createElement("a");
      a.download = `${slugTitle}.png`;
      a.href = canvas.toDataURL("image/png");
      a.click();
    };
    img.src = svgDataUrl;
  }, [isLight, slugTitle]);

  const openModal = useCallback(() => {
    setZoomScale(1);
    setPan({ x: 0, y: 0 });
    setShowSource(false);
    setIsZoomOpen(true);
  }, []);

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

  const handleModalWheel = useCallback(
    (e: React.WheelEvent<HTMLDivElement>) => {
      if (showSource) return;
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const delta = e.deltaY < 0 ? 0.15 : -0.15;
        setZoomScale((s) => Math.min(3, Math.max(0.4, Number((s + delta).toFixed(2)))));
      }
    },
    [showSource],
  );

  const surfaceBg = isLight ? "#fafafc" : "#111116";
  const borderColor = isLight ? "rgba(0, 0, 0, 0.12)" : "rgba(255, 255, 255, 0.13)";
  const mutedText = isLight ? "#52525b" : "#a1a1aa";
  const primaryText = isLight ? "#09090b" : "#f4f4f5";
  const controlBg = isLight ? "#ffffff" : "#1b1b22";

  return (
    <>
      <style>{`
        .devlens-mermaid-svg svg {
          width: 100% !important;
          max-width: 100% !important;
          height: auto !important;
        }
        .devlens-mermaid-svg g.devlens-clickable-node {
          cursor: pointer;
          transition: filter 0.15s ease, opacity 0.15s ease;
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
          background-color: ${isLight ? "#e4e4e7" : "#272730"} !important;
        }
        @media (prefers-reduced-motion: reduce) {
          .devlens-mmd-modal * {
            transition: none !important;
          }
        }
      `}</style>
      <div
        className="devlens-mmd-card"
        style={{
          position: "relative",
          backgroundColor: surfaceBg,
          border: `1px solid ${borderColor}`,
          borderRadius: 10,
          padding: compact ? "18px 16px 52px" : "24px 24px 56px",
          overflow: "hidden",
          minHeight: compact ? 280 : 240,
          display: "flex",
          flexDirection: "column",
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        {svgMarkup ? (
          <div
            ref={inlineSvgRef}
            className="devlens-mermaid-svg"
            style={{
              width: "100%",
              overflowX: "auto",
              display: "flex",
              justifyContent: "center",
              alignItems: "center",
            }}
            // Rendered via mermaid strict securityLevel
            dangerouslySetInnerHTML={{ __html: svgMarkup }}
          />
        ) : renderError ? (
          <div style={{ width: "100%" }}>
            <div
              style={{
                fontFamily: "var(--mf-mono, monospace)",
                fontSize: "0.75rem",
                color: mutedText,
                marginBottom: 8,
              }}
            >
              Diagram source (preview unavailable)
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
              <code>{chart}</code>
            </pre>
          </div>
        ) : (
          <div
            role="status"
            style={{
              fontFamily: "var(--mf-mono, monospace)",
              fontSize: "0.75rem",
              color: mutedText,
              padding: "32px 16px",
            }}
          >
            Rendering architecture diagram...
          </div>
        )}

        {/* Bottom-left interactive node hint */}
        {clickableCount > 0 && (
          <div
            style={{
              position: "absolute",
              left: 12,
              bottom: 14,
              fontFamily: "var(--mf-mono, monospace)",
              fontSize: "0.6875rem",
              color: mutedText,
              pointerEvents: "none",
            }}
          >
            Click any node to open file
          </div>
        )}

        {/* Bottom-right Quick Actions: PNG + Zoom / Inspect */}
        <div
          style={{
            position: "absolute",
            right: 10,
            bottom: 10,
            display: "flex",
            alignItems: "center",
            gap: 6,
          }}
        >
          {svgMarkup && (
            <button
              type="button"
              onClick={handleDownloadPng}
              aria-label={`Download ${title} as PNG`}
              title="Download PNG"
              style={{
                minWidth: 38,
                minHeight: 38,
                padding: "0 10px",
                borderRadius: 8,
                border: `1px solid ${borderColor}`,
                backgroundColor: controlBg,
                color: primaryText,
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                fontFamily: "var(--mf-mono, monospace)",
                fontSize: "0.75rem",
                cursor: "pointer",
              }}
            >
              PNG
            </button>
          )}
          <button
            type="button"
            onClick={openModal}
            aria-label={`Expand ${title}`}
            title="Expand, pan, and inspect diagram"
            style={{
              minWidth: 38,
              minHeight: 38,
              padding: "0 10px",
              borderRadius: 8,
              border: `1px solid ${borderColor}`,
              backgroundColor: controlBg,
              color: primaryText,
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              gap: 6,
              fontFamily: "var(--mf-mono, monospace)",
              fontSize: "0.75rem",
              cursor: "pointer",
            }}
          >
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <circle cx="11" cy="11" r="8" />
              <line x1="21" y1="21" x2="16.65" y2="16.65" />
              <line x1="11" y1="8" x2="11" y2="14" />
              <line x1="8" y1="11" x2="14" y2="11" />
            </svg>
            <span>Inspect</span>
          </button>
        </div>
      </div>

      {/* Expanded Interactive Pan/Zoom Diagram Modal */}
      {isZoomOpen && (
        <div
          className="devlens-mmd-modal"
          role="dialog"
          aria-modal="true"
          aria-label={`Expanded ${title}`}
          onClick={(e) => {
            if (e.target === e.currentTarget) setIsZoomOpen(false);
          }}
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 1000,
            backgroundColor: isLight ? "rgba(9, 9, 11, 0.55)" : "rgba(0, 0, 0, 0.8)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: "clamp(12px, 3vw, 28px)",
          }}
        >
          <div
            style={{
              width: "100%",
              maxWidth: 1280,
              height: "90vh",
              backgroundColor: isLight ? "#ffffff" : "#0e0e13",
              border: `1px solid ${borderColor}`,
              borderRadius: 12,
              display: "flex",
              flexDirection: "column",
              overflow: "hidden",
              boxShadow: isLight
                ? "0 20px 50px rgba(0, 0, 0, 0.18)"
                : "0 24px 60px rgba(0, 0, 0, 0.65)",
            }}
          >
            {/* Modal Toolbar */}
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                flexWrap: "wrap",
                gap: 8,
                padding: "12px 16px",
                borderBottom: `1px solid ${borderColor}`,
                backgroundColor: surfaceBg,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <span
                  style={{
                    fontFamily: "var(--mf-mono, monospace)",
                    fontSize: "0.75rem",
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
                    Drag to pan · Ctrl+Scroll to zoom{clickableCount > 0 ? " · Click node to open file" : ""}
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
              className="devlens-scroll"
              onPointerDown={handleModalPointerDown}
              onPointerMove={handleModalPointerMove}
              onPointerUp={handleModalPointerUp}
              onPointerLeave={handleModalPointerUp}
              onWheel={handleModalWheel}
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
                  <code>{chart}</code>
                </pre>
              ) : (
                <div
                  ref={modalSvgRef}
                  className="devlens-mermaid-svg"
                  style={{
                    transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoomScale})`,
                    transformOrigin: "center center",
                    transition: isDragging ? "none" : "transform 0.12s ease",
                    width: "100%",
                    display: "flex",
                    justifyContent: "center",
                  }}
                  dangerouslySetInnerHTML={{ __html: svgMarkup }}
                />
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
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
