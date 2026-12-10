import { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { motion, AnimatePresence } from "motion/react";
import { useAnalysis } from "@/hooks/useAnalysis";
import { useChat } from "@/hooks/useChat";
import { useAuth } from "@/hooks/useAuth";
import { api } from "@/lib/api";
import { repoHistory } from "@/lib/repo-history";

import type { StudioTab } from "./studio-types";
import { TelemetryModal } from "./telemetry-modal";
import { GitHubAuthGate } from "./github-auth-gate";
import { StudioTopbar } from "./studio-topbar";
import { ExplorerRail } from "./explorer-rail";
import { PanelResizer } from "./panel-resizer";
import { ArchitectureCanvas } from "./architecture-canvas";
import { CodeFlowStepper } from "./code-flow-stepper";
import { OnboardingDocView } from "./onboarding-doc-view";
import { DriftTimelineView } from "./drift-timeline-view";
import { CopilotRail } from "./copilot-rail";
import { WorkspaceTour } from "./workspace-tour";
import {
  hasCompletedWorkspaceTour,
  markWorkspaceTourCompleted,
  resetWorkspaceTour,
  type TourStepStateSync,
} from "./workspace-tour-config";
import {
  generateJsonExport,
  generateMermaidDiagram,
  generatePlantUmlDiagram,
} from "./export-utils";

interface StudioWorkspaceProps {
  repoUrl: string;
  jobId?: string;
  sessionId?: string;
  onClose: () => void;
}

export function StudioWorkspace({ repoUrl, jobId, sessionId, onClose }: StudioWorkspaceProps) {
  const repoLabel = repoUrl.replace(/^https?:\/\/(www\.)?github\.com\//, "").replace(/\.git$/, "");
  const { isAuthenticated } = useAuth();
  const { state: analysisState, startAnalysis } = useAnalysis();
  const chat = useChat(analysisState.sessionId ?? sessionId ?? null);

  const [activeTab, setActiveTab] = useState<StudioTab>("architecture");
  const [canvasLayoutRequest, setCanvasLayoutRequest] = useState<{
    mode: "lanes" | "radial" | "diagram";
    nonce: number;
  }>({ mode: "lanes", nonce: 0 });
  const [activeFile, setActiveFile] = useState<string | null>(null);
  const [branch, setBranch] = useState("main");
  const [selectedLang, setSelectedLang] = useState<string | null>(null);
  // Deterministic SSR default: light (white) theme; user toggle persisted in localStorage
  const [theme, setTheme] = useState<"dark" | "light">("light");

  const toggleTheme = useCallback(() => {
    setTheme((curr) => {
      const next = curr === "dark" ? "light" : "dark";
      if (typeof window !== "undefined") {
        localStorage.setItem("devlens-studio-theme-v2", next);
      }
      return next;
    });
  }, []);

  const isLight = theme === "light";

  const [explorerWidth, setExplorerWidth] = useState<number>(260);
  const [copilotWidth, setCopilotWidth] = useState<number>(340);

  const handleResizeExplorer = useCallback((deltaX: number) => {
    setExplorerWidth((curr) => {
      const next = Math.min(480, Math.max(180, curr + deltaX));
      if (typeof window !== "undefined") {
        localStorage.setItem("devlens-explorer-width", String(next));
      }
      return next;
    });
  }, []);

  const handleResizeCopilot = useCallback((deltaX: number) => {
    setCopilotWidth((curr) => {
      const next = Math.min(600, Math.max(280, curr + deltaX));
      if (typeof window !== "undefined") {
        localStorage.setItem("devlens-copilot-width", String(next));
      }
      return next;
    });
  }, []);

  const handleResetExplorerWidth = useCallback(() => {
    setExplorerWidth(260);
    if (typeof window !== "undefined") {
      localStorage.setItem("devlens-explorer-width", "260");
    }
  }, []);

  const handleResetCopilotWidth = useCallback(() => {
    setCopilotWidth(340);
    if (typeof window !== "undefined") {
      localStorage.setItem("devlens-copilot-width", "340");
    }
  }, []);

  const [explorerCollapsed, setExplorerCollapsed] = useState(false);
  const [copilotCollapsed, setCopilotCollapsed] = useState(false);
  const [isCenterFullscreen, setIsCenterFullscreen] = useState(false);

  // Escape exits center full-screen mode cleanly
  useEffect(() => {
    if (!isCenterFullscreen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setIsCenterFullscreen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isCenterFullscreen]);

  // Hydrate persisted studio layout preferences after mount to prevent React #418 SSR mismatches
  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      // Migrate off legacy dark-default key so studio opens in white (light) theme by default
      if (localStorage.getItem("devlens-studio-theme")) {
        localStorage.removeItem("devlens-studio-theme");
      }
      const savedTheme = localStorage.getItem("devlens-studio-theme-v2");
      if (savedTheme === "light" || savedTheme === "dark") {
        setTheme(savedTheme);
      }
      const savedExplorer = Number(localStorage.getItem("devlens-explorer-width"));
      if (savedExplorer >= 180 && savedExplorer <= 480) {
        setExplorerWidth(savedExplorer);
      }
      const savedCopilot = Number(localStorage.getItem("devlens-copilot-width"));
      if (savedCopilot >= 280 && savedCopilot <= 600) {
        setCopilotWidth(savedCopilot);
      }
    } catch {
      // ignore storage errors
    }
    if (window.innerWidth < 960) {
      setExplorerCollapsed(true);
      setCopilotCollapsed(true);
    }
  }, []);
  const [isProcessingDone, setIsProcessingDone] = useState(!!(jobId && sessionId));
  const [onboardingDoc, setOnboardingDoc] = useState<string | undefined>(undefined);
  const [onboardingLoading, setOnboardingLoading] = useState(false);
  const [onboardingError, setOnboardingError] = useState<string | null>(null);
  const [pipelineDiagram, setPipelineDiagram] = useState<{
    mermaid: string;
    source: "gitdiagram" | "devlens_ast";
    externalUrl: string;
  } | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  const showToast = useCallback((msg: string) => {
    setToastMessage(msg);
    setTimeout(() => {
      setToastMessage((curr) => (curr === msg ? null : curr));
    }, 2800);
  }, []);

  // Repository is considered ready once WebSocket signals complete or pre-indexed props were provided
  const isRepoReady = Boolean(analysisState.isComplete || (jobId && sessionId && isProcessingDone));
  const isStudioVisible = Boolean(isAuthenticated && (isProcessingDone || analysisState.isComplete));

  // First-run post-parse interactive workspace tour state
  const [tourOpen, setTourOpen] = useState(false);
  const tourAutoTriggeredRef = useRef(false);
  const liveAnalysisCompletedRef = useRef(false);
  const preTourPanelsRef = useRef<{ explorer: boolean; copilot: boolean } | null>(null);
  const panelStateRef = useRef({ explorer: explorerCollapsed, copilot: copilotCollapsed });
  panelStateRef.current = { explorer: explorerCollapsed, copilot: copilotCollapsed };

  // When a live repository analysis completes, reset tour state so the user is guided through the new workspace
  useEffect(() => {
    if (analysisState.isComplete && !liveAnalysisCompletedRef.current) {
      liveAnalysisCompletedRef.current = true;
      resetWorkspaceTour(repoLabel);
      tourAutoTriggeredRef.current = false;
    }
  }, [analysisState.isComplete, repoLabel]);

  // Automatically pop the guided walkthrough when entering the studio if not already completed for this repository
  useEffect(() => {
    if (!isStudioVisible || tourAutoTriggeredRef.current) return;
    if (hasCompletedWorkspaceTour(repoLabel)) {
      tourAutoTriggeredRef.current = true;
      return;
    }

    const timer = window.setTimeout(() => {
      if (tourAutoTriggeredRef.current) return;
      tourAutoTriggeredRef.current = true;
      preTourPanelsRef.current = { ...panelStateRef.current };
      setTourOpen(true);
    }, 450);

    return () => window.clearTimeout(timer);
  }, [isStudioVisible, repoLabel]);

  const handleStartTour = useCallback(() => {
    preTourPanelsRef.current = {
      explorer: explorerCollapsed,
      copilot: copilotCollapsed,
    };
    setTourOpen(true);
  }, [explorerCollapsed, copilotCollapsed]);

  const handleSyncTourStepState = useCallback((sync: TourStepStateSync) => {
    const isNarrow = typeof window !== "undefined" && window.innerWidth < 768;
    if (sync.tab) {
      setActiveTab(sync.tab);
    }
    if (sync.expandExplorer) {
      setExplorerCollapsed(false);
      if (isNarrow) setCopilotCollapsed(true);
    }
    if (sync.expandCopilot) {
      setCopilotCollapsed(false);
      if (isNarrow) setExplorerCollapsed(true);
    }
  }, []);

  const restoreMobilePanelsAfterTour = useCallback(() => {
    if (
      typeof window !== "undefined" &&
      window.innerWidth < 768 &&
      preTourPanelsRef.current
    ) {
      setExplorerCollapsed(preTourPanelsRef.current.explorer);
      setCopilotCollapsed(preTourPanelsRef.current.copilot);
    }
    preTourPanelsRef.current = null;
  }, []);

  const handleCompleteTour = useCallback(() => {
    markWorkspaceTourCompleted(repoLabel);
    setTourOpen(false);
    restoreMobilePanelsAfterTour();
    showToast("Tour complete. Reopen anytime from Tour in the top bar.");
  }, [repoLabel, restoreMobilePanelsAfterTour, showToast]);

  const handleSkipTour = useCallback(() => {
    markWorkspaceTourCompleted(repoLabel);
    setTourOpen(false);
    restoreMobilePanelsAfterTour();
  }, [repoLabel, restoreMobilePanelsAfterTour]);

  const fetchOnboardingDoc = useCallback(() => {
    const sid = analysisState.sessionId ?? sessionId;
    if (!sid) return;
    setOnboardingLoading(true);
    setOnboardingError(null);
    api
      .getOnboardingDoc(sid)
      .then((res) => {
        if (res?.markdown) {
          setOnboardingDoc(res.markdown);
        } else {
          setOnboardingError("The onboarding generator returned an empty document.");
        }
      })
      .catch((err) => {
        setOnboardingError(
          err instanceof Error
            ? err.message
            : "Failed to generate the Code Wiki for this repository.",
        );
      })
      .finally(() => {
        setOnboardingLoading(false);
      });
  }, [analysisState.sessionId, sessionId]);

  // Auto-fetch GitDiagram pipeline diagram:
  // 1) Try our fast Cloudflare edge proxy (`/api/gitdiagram?repo=owner/name`) immediately (<200ms)
  // 2) Fall back to backend `/api/v1/sessions/{sid}/diagram` if edge misses
  useEffect(() => {
    const sid = analysisState.sessionId ?? sessionId;
    if (!isRepoReady) return;
    let cancelled = false;

    (async () => {
      try {
        const edgeRes = await api.getEdgeGitDiagram(repoLabel);
        if (!cancelled && edgeRes?.found && edgeRes.mermaid) {
          setPipelineDiagram({
            mermaid: edgeRes.mermaid,
            source: "gitdiagram",
            externalUrl: edgeRes.external_url || `https://gitdiagram.com/${repoLabel}`,
          });
          return;
        }
      } catch {
        // Ignore edge proxy error and fall through to backend
      }

      if (!sid || cancelled) return;
      try {
        const backendRes = await api.getSessionDiagram(sid);
        if (!cancelled && backendRes?.mermaid) {
          setPipelineDiagram({
            mermaid: backendRes.mermaid,
            source: backendRes.source,
            externalUrl: backendRes.external_url,
          });
        }
      } catch {
        // Non-fatal: client vertical AST diagram remains active
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [analysisState.sessionId, sessionId, isRepoReady, repoLabel]);

  // Auto-fetch onboarding doc as soon as repository indexing is ready
  useEffect(() => {
    const sid = analysisState.sessionId ?? sessionId;
    if (sid && isRepoReady && !onboardingDoc && !onboardingLoading) {
      if (!onboardingError || onboardingError.toLowerCase().includes("not yet indexed")) {
        setOnboardingError(null);
        fetchOnboardingDoc();
      }
    }
  }, [
    analysisState.sessionId,
    sessionId,
    isRepoReady,
    onboardingDoc,
    onboardingLoading,
    onboardingError,
    fetchOnboardingDoc,
  ]);

  // Responsive panel auto-collapse on tablet / mobile screens
  useEffect(() => {
    const handleResize = () => {
      if (window.innerWidth < 1024) {
        setExplorerCollapsed(true);
      }
      if (window.innerWidth < 768) {
        setCopilotCollapsed(true);
      }
    };
    handleResize();
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);

  // Kick off real analysis on mount (only when authenticated)
  useEffect(() => {
    if (!isAuthenticated) return;
    if (jobId && sessionId) {
      startAnalysis(repoUrl, { jobId, sessionId });
      setIsProcessingDone(true);
    } else {
      startAnalysis(repoUrl);
    }
  }, [isAuthenticated, repoUrl, jobId, sessionId, startAnalysis]);

  // When analysis completes, persist to repo history and open the studio
  useEffect(() => {
    if (analysisState.isComplete && analysisState.sessionId) {
      setIsProcessingDone(true);
      repoHistory.upsert({
        id: analysisState.sessionId,
        repoUrl,
        repoLabel,
        analyzedAt: new Date().toISOString(),
        status: "complete",
        meta: analysisState.repoMeta
          ? {
              stars: analysisState.repoMeta.stars,
              files: analysisState.repoMeta.files,
              sizeKb: analysisState.repoMeta.sizeKb,
              languages: analysisState.repoMeta.languages,
            }
          : undefined,
      });
    }
  }, [
    analysisState.isComplete,
    analysisState.sessionId,
    repoUrl,
    repoLabel,
    analysisState.repoMeta,
  ]);

  // Available languages
  const languages = useMemo(() => {
    if (analysisState.repoMeta?.languages) {
      return Object.keys(analysisState.repoMeta.languages);
    }
    return ["TypeScript", "JavaScript", "Python", "Rust"];
  }, [analysisState.repoMeta]);

  // Export handlers
  const handleExport = useCallback(
    (format: "json" | "mermaid" | "plantuml" | "share") => {
      if (format === "share") {
        const url = `${window.location.origin}/dashboard?repo=${encodeURIComponent(repoUrl)}`;
        navigator.clipboard.writeText(url);
        showToast("✓ Studio share link copied to clipboard");
        return;
      }

      if (format === "json") {
        const dataStr =
          "data:text/json;charset=utf-8," +
          encodeURIComponent(generateJsonExport(analysisState.graphData));
        const downloadAnchor = document.createElement("a");
        downloadAnchor.setAttribute("href", dataStr);
        downloadAnchor.setAttribute("download", `${repoLabel.replace(/\//g, "-")}-graph.json`);
        document.body.appendChild(downloadAnchor);
        downloadAnchor.click();
        downloadAnchor.remove();
        showToast("✓ Architecture JSON downloaded");
        return;
      }

      if (format === "mermaid") {
        const sid = analysisState.sessionId ?? sessionId;
        if (sid) {
          api
            .exportGraph(sid, "mermaid")
            .then((mermaidStr) => {
              navigator.clipboard.writeText(mermaidStr);
              showToast("✓ Mermaid diagram copied to clipboard");
            })
            .catch(() => {
              const mermaidStr = generateMermaidDiagram(analysisState.graphData?.edges ?? []);
              navigator.clipboard.writeText(mermaidStr);
              showToast("✓ Mermaid diagram copied to clipboard");
            });
          return;
        }

        const mermaidStr = generateMermaidDiagram(analysisState.graphData?.edges ?? []);
        navigator.clipboard.writeText(mermaidStr);
        showToast("✓ Mermaid diagram copied to clipboard");
        return;
      }

      if (format === "plantuml") {
        const sid = analysisState.sessionId ?? sessionId;
        if (sid) {
          api
            .exportGraph(sid, "plantuml")
            .then((pumlStr) => {
              navigator.clipboard.writeText(pumlStr);
              showToast("✓ PlantUML diagram copied to clipboard");
            })
            .catch(() => {
              const pumlStr = generatePlantUmlDiagram(
                analysisState.graphData?.edges ?? [],
                repoLabel,
              );
              navigator.clipboard.writeText(pumlStr);
              showToast("✓ PlantUML diagram copied to clipboard");
            });
          return;
        }

        const pumlStr = generatePlantUmlDiagram(analysisState.graphData?.edges ?? [], repoLabel);
        navigator.clipboard.writeText(pumlStr);
        showToast("✓ PlantUML diagram copied to clipboard");
      }
    },
    [repoUrl, repoLabel, analysisState.graphData, analysisState.sessionId, sessionId, showToast],
  );

  // Real file tree, modules, and entry points only (no fabricated mock data)
  const displayFiles = useMemo(() => {
    return analysisState.filesData?.tree ?? [];
  }, [analysisState.filesData]);

  const displayModules = useMemo(() => {
    return analysisState.filesData?.modules ?? [];
  }, [analysisState.filesData]);

  const displayEntryPoints = useMemo(() => {
    return analysisState.filesData?.entry_points ?? [];
  }, [analysisState.filesData]);

  // Real dynamic graph metrics calculated from active ingested data
  const graphStats = useMemo(() => {
    const nodes = analysisState.graphData?.nodes ?? [];
    const edges = analysisState.graphData?.edges ?? [];
    const nodeCount = nodes.length;
    const edgeCount = edges.length;

    const outDegrees = new Map<string, number>();
    edges.forEach(([u]) => {
      outDegrees.set(u, (outDegrees.get(u) ?? 0) + 1);
    });
    let maxFanOut = 0;
    outDegrees.forEach((deg) => {
      if (deg > maxFanOut) maxFanOut = deg;
    });

    const totalComp = nodes.reduce((acc, n) => acc + (n.complexity ?? 1), 0);
    const avgComp = nodes.length > 0 ? (totalComp / nodes.length).toFixed(1) : "0.0";
    const cyclesList = analysisState.graphData?.meta?.cycles ?? [];

    return {
      nodeCount,
      edgeCount,
      maxFanOut,
      avgComp,
      cycles: cyclesList.length,
      cycleDetails: cyclesList,
    };
  }, [analysisState.graphData]);

  // Guard unauthenticated access — show GitHub Auth Gate
  if (!isAuthenticated) {
    return <GitHubAuthGate repoUrl={repoUrl} onClose={onClose} />;
  }

  // Show Ingest Telemetry Modal while analyzing
  if (!isProcessingDone && !analysisState.isComplete) {
    return (
      <TelemetryModal
        repoUrl={repoUrl}
        steps={analysisState.steps}
        progressPct={analysisState.progressPct}
        repoMeta={analysisState.repoMeta}
        jobId={analysisState.jobId}
        isQueued={analysisState.isQueued}
        statusMessage={analysisState.statusMessage}
        error={analysisState.error}
        onRetry={() => startAnalysis(repoUrl)}
        onCancel={onClose}
      />
    );
  }

  return (
    <div
      data-theme={theme}
      data-lenis-prevent="true"
      data-scroll-prevent="true"
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 50,
        backgroundColor: isLight ? "#fbfbfe" : "#08080a",
        color: isLight ? "#09090b" : "#f4f4f5",
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
      }}
    >
      {/* Studio Topbar */}
      <StudioTopbar
        repoUrl={repoUrl}
        branch={branch}
        onBranchChange={setBranch}
        activeTab={activeTab}
        onTabChange={setActiveTab}
        languages={languages}
        selectedLang={selectedLang}
        onSelectLang={setSelectedLang}
        onExport={handleExport}
        onClose={onClose}
        theme={theme}
        onToggleTheme={toggleTheme}
        onStartTour={handleStartTour}
      />

      {/* 3-Pane Studio Workspace Layout */}
      <div className="dx-studio-workspace-panes" style={{ flex: 1, display: "flex", overflow: "hidden", position: "relative" }}>
        {/* Mobile Backdrop when side rails are open on small screens */}
        {(!explorerCollapsed || !copilotCollapsed) && (
          <div
            className="dx-mobile-pane-backdrop"
            onClick={() => {
              if (typeof window !== "undefined" && window.innerWidth < 768) {
                setExplorerCollapsed(true);
                setCopilotCollapsed(true);
              }
            }}
          />
        )}

        {/* Left Explorer Rail */}
        <ExplorerRail
          files={displayFiles}
          modules={displayModules}
          entryPoints={displayEntryPoints}
          activeFile={activeFile}
          onSelectFile={(path) => {
            setActiveFile(path);
            setActiveTab("architecture");
          }}
          collapsed={explorerCollapsed}
          onToggleCollapse={() => setExplorerCollapsed((v) => !v)}
          width={explorerWidth}
          theme={theme}
        />

        {/* Panel Resizer: Left (Explorer) */}
        {!explorerCollapsed && (
          <div className="dx-studio-resizer">
            <PanelResizer
              side="left"
              currentWidth={explorerWidth}
              onResize={handleResizeExplorer}
              onReset={handleResetExplorerWidth}
              theme={theme}
            />
          </div>
        )}

        {/* Center Stage: Architecture | Code Flow | Drift Timeline | Onboarding Doc */}
        <main
          className="dx-workspace-center-stage"
          data-tour="studio-canvas"
          style={
            isCenterFullscreen
              ? {
                  position: "fixed",
                  inset: 0,
                  zIndex: 1200,
                  width: "100vw",
                  height: "100vh",
                  overflow: "hidden",
                  backgroundColor: isLight ? "#f8f8fa" : "#08080a",
                }
              : { flex: 1, position: "relative", overflow: "hidden", minWidth: 0 }
          }
        >
          <AnimatePresence mode="wait">
            <motion.div
              key={activeTab}
              initial={{ opacity: 0, scale: 0.995 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.995 }}
              transition={{ duration: 0.18, ease: "easeOut" }}
              style={{ width: "100%", height: "100%", position: "relative" }}
            >
              {activeTab === "architecture" && (
                <ArchitectureCanvas
                  graphData={analysisState.graphData}
                  sessionId={analysisState.sessionId ?? sessionId}
                  repoLabel={repoLabel}
                  onboardingMarkdown={onboardingDoc}
                  pipelineDiagram={pipelineDiagram}
                  preferredLayoutMode={canvasLayoutRequest.mode}
                  preferredLayoutNonce={canvasLayoutRequest.nonce}
                  isFullscreen={isCenterFullscreen}
                  onToggleFullscreen={() => setIsCenterFullscreen((v) => !v)}
                  activeFile={activeFile}
                  onSelectNode={(_id, path) => setActiveFile(path)}
                  onAskCopilotAboutFile={(path) => {
                    chat.sendMessage(`Explain the role, dependencies, and blast radius of ${path}`);
                  }}
                  theme={theme}
                />
              )}

              {activeTab === "flow" && (
                <CodeFlowStepper
                  graphData={analysisState.graphData}
                  onAskCopilot={(prompt) => chat.sendMessage(prompt)}
                  onSelectFile={(path) => {
                    setActiveFile(path);
                    setActiveTab("architecture");
                  }}
                  theme={theme}
                />
              )}

              {activeTab === "drift" && (
                <DriftTimelineView
                  sessionId={analysisState.sessionId ?? sessionId}
                  repoLabel={repoLabel}
                  graphData={analysisState.graphData}
                  onSelectFile={(path) => {
                    setActiveFile(path);
                    setActiveTab("architecture");
                  }}
                  onAskCopilot={(prompt) => chat.sendMessage(prompt)}
                  theme={theme}
                />
              )}

              {activeTab === "doc" && (
                <OnboardingDocView
                  repoLabel={repoLabel}
                  markdownContent={onboardingDoc}
                  pipelineDiagram={pipelineDiagram}
                  graphData={analysisState.graphData}
                  isLoading={onboardingLoading}
                  isAnalyzingRepo={!isRepoReady}
                  error={onboardingError}
                  onRetry={fetchOnboardingDoc}
                  onSelectFile={(path) => {
                    setActiveFile(path);
                    setActiveTab("architecture");
                  }}
                  onAskCopilot={(prompt) => {
                    setCopilotCollapsed(false);
                    chat.sendMessage(prompt);
                  }}
                  onOpenDiagramOnCanvas={() => {
                    setCanvasLayoutRequest((curr) => ({
                      mode: "diagram",
                      nonce: curr.nonce + 1,
                    }));
                    setActiveTab("architecture");
                  }}
                  theme={theme}
                />
              )}
            </motion.div>
          </AnimatePresence>
        </main>

        {/* Panel Resizer: Right (Copilot) */}
        {!copilotCollapsed && (
          <div className="dx-studio-resizer">
            <PanelResizer
              side="right"
              currentWidth={copilotWidth}
              onResize={handleResizeCopilot}
              onReset={handleResetCopilotWidth}
              theme={theme}
            />
          </div>
        )}

        {/* Right Copilot Rail */}
        <CopilotRail
          repoLabel={repoLabel}
          messages={chat.messages}
          isStreaming={chat.isStreaming}
          onSendMessage={(msg) => chat.sendMessage(msg)}
          onClearChat={chat.clearMessages}
          onSelectFile={(path) => {
            setActiveFile(path);
            setActiveTab("architecture");
          }}
          collapsed={copilotCollapsed}
          onToggleCollapse={() => setCopilotCollapsed((v) => !v)}
          graphData={analysisState.graphData}
          activeFile={activeFile}
          width={copilotWidth}
          theme={theme}
        />
      </div>

      {/* Bottom Architecture Health & Telemetry Strip */}
      <footer
        className="dx-studio-footer"
        data-tour="studio-footer"
        style={{
          minHeight: 32,
          borderTop: isLight
            ? "1px solid rgba(0, 0, 0, 0.08)"
            : "1px solid rgba(255, 255, 255, 0.1)",
          backgroundColor: isLight ? "#f4f4f7" : "#09090b",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "0 16px",
          fontFamily: "var(--mf-mono, monospace)",
          fontSize: "0.6875rem",
          color: isLight ? "rgba(0, 0, 0, 0.65)" : "rgba(255, 255, 255, 0.5)",
          flexShrink: 0,
          zIndex: 30,
          overflowX: "auto",
          gap: 12,
        }}
      >
        <div className="dx-studio-footer-left" style={{ display: "flex", alignItems: "center", gap: 14, flexShrink: 0 }}>
          <span style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
            <span
              style={{
                width: 6,
                height: 6,
                borderRadius: "50%",
                background: graphStats.cycles === 0 ? (isLight ? "#09090b" : "#ffffff") : "#ef4444",
              }}
            />
            <span>
              {graphStats.cycles === 0
                ? "0 CIRCLES [DAG STABLE]"
                : `${graphStats.cycles} CYCLE${graphStats.cycles > 1 ? "S" : ""}`}
            </span>
          </span>
          <span className="dx-footer-secondary" style={{ color: isLight ? "rgba(0,0,0,0.2)" : "rgba(255,255,255,0.2)" }}>/</span>
          <span className="dx-footer-secondary">MAX FAN-OUT: {graphStats.maxFanOut}</span>
          <span className="dx-footer-secondary" style={{ color: isLight ? "rgba(0,0,0,0.2)" : "rgba(255,255,255,0.2)" }}>/</span>
          <span className="dx-footer-secondary">AVG MCCABE: {graphStats.avgComp}</span>
        </div>

        <div className="dx-studio-footer-right" style={{ display: "flex", alignItems: "center", gap: 12, flexShrink: 0 }}>
          <span>
            INDEX: {graphStats.nodeCount} MODULES ({graphStats.edgeCount} EDGES)
          </span>
          <span className="dx-footer-secondary" style={{ color: isLight ? "rgba(0,0,0,0.2)" : "rgba(255,255,255,0.2)" }}>/</span>
          <span className="dx-footer-secondary" style={{ color: isLight ? "rgba(0,0,0,0.85)" : "rgba(255,255,255,0.7)" }}>
            FASTAPI + AST
          </span>
        </div>
      </footer>

      {/* First-Run & On-Demand Guided Workspace Tour */}
      <WorkspaceTour
        open={tourOpen}
        repoLabel={repoLabel}
        theme={theme}
        onSyncStepState={handleSyncTourStepState}
        onComplete={handleCompleteTour}
        onSkip={handleSkipTour}
      />

      {/* Floating Monoform Action Toast */}
      <AnimatePresence>
        {toastMessage && (
          <motion.div
            role="status"
            aria-live="polite"
            initial={{ opacity: 0, y: 16, x: "-50%" }}
            animate={{ opacity: 1, y: 0, x: "-50%" }}
            exit={{ opacity: 0, y: 12, x: "-50%" }}
            transition={{ type: "spring", stiffness: 450, damping: 30 }}
            style={{
              position: "fixed",
              bottom: 48,
              left: "50%",
              backgroundColor: "#ffffff",
              color: "#000000",
              fontFamily: "var(--mf-mono, monospace)",
              fontSize: "0.75rem",
              fontWeight: 500,
              letterSpacing: "0.02em",
              padding: "8px 18px",
              borderRadius: 999,
              boxShadow: "0 12px 32px rgba(0, 0, 0, 0.45)",
              zIndex: 100,
              display: "flex",
              alignItems: "center",
              gap: 8,
              pointerEvents: "none",
            }}
          >
            <span>{toastMessage}</span>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
