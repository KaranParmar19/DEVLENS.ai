/**
 * DevLens AI — useAnalysis Hook
 * Manages the full repo analysis flow:
 * 1. POST /repos/analyze → get job_id + session_id
 * 2. Connect WebSocket /ws/jobs/{job_id} → stream progress steps
 * 3. On complete → fetch graph + files from /sessions/{id}/...
 *
 * Replaces the fake setTimeout-based step ticker in portal-transform.tsx.
 */

import { useState, useRef, useCallback, useEffect } from 'react';
import { api, wsUrls, type GraphData, type FilesResponse } from '@/lib/api';

export type StepStatus = 'pending' | 'active' | 'done';

export interface AnalysisStep {
  label: string;
  status: StepStatus;
}

export interface AnalysisState {
  jobId: string | null;
  sessionId: string | null;
  steps: AnalysisStep[];
  progressPct: number;
  isQueued: boolean;
  statusMessage: string | null;
  repoMeta: {
    stars: number;
    files: number;
    languages: Record<string, number>;
    sizeKb: number;
  } | null;
  graphData: GraphData | null;
  filesData: FilesResponse | null;
  isComplete: boolean;
  error: string | null;
}

const INITIAL_STEPS: AnalysisStep[] = [
  { label: 'Cloning repo', status: 'pending' },
  { label: 'Parsing file tree', status: 'pending' },
  { label: 'Building dependency graph', status: 'pending' },
  { label: 'Generating architecture map', status: 'pending' },
  { label: 'Indexing for Q&A', status: 'pending' },
];

const INITIAL_STATE: AnalysisState = {
  jobId: null,
  sessionId: null,
  steps: INITIAL_STEPS,
  progressPct: 0,
  isQueued: false,
  statusMessage: null,
  repoMeta: null,
  graphData: null,
  filesData: null,
  isComplete: false,
  error: null,
};

export function useAnalysis() {
  const [state, setState] = useState<AnalysisState>(INITIAL_STATE);
  const wsRef = useRef<WebSocket | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const runIdRef = useRef<number>(0);
  const completedRef = useRef<boolean>(false);

  const stopConnections = useCallback(() => {
    if (wsRef.current) {
      wsRef.current.onmessage = null;
      wsRef.current.onerror = null;
      wsRef.current.onclose = null;
      wsRef.current.close();
      wsRef.current = null;
    }
    if (pollTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      runIdRef.current += 1;
      stopConnections();
    };
  }, [stopConnections]);

  const reset = useCallback(() => {
    runIdRef.current += 1;
    completedRef.current = false;
    stopConnections();
    setState(INITIAL_STATE);
  }, [stopConnections]);

  const startAnalysis = useCallback(
    async (repoUrl: string, existingJob?: { jobId: string; sessionId: string }) => {
      const currentRunId = ++runIdRef.current;
      completedRef.current = false;
      stopConnections();
      setState({ ...INITIAL_STATE, steps: INITIAL_STEPS.map((s) => ({ ...s })) });

      const finalizeSuccess = async (sid: string) => {
        if (completedRef.current || runIdRef.current !== currentRunId) return;
        completedRef.current = true;
        stopConnections();
        try {
          const [graphData, filesData] = await Promise.all([
            api.getGraph(sid),
            api.getFiles(sid),
          ]);
          if (runIdRef.current !== currentRunId) return;
          setState((prev) => ({
            ...prev,
            sessionId: sid,
            graphData,
            filesData,
            isQueued: false,
            statusMessage: null,
            steps: prev.steps.map((s) => ({ ...s, status: 'done' as StepStatus })),
            progressPct: 100,
            isComplete: true,
            error: null,
          }));
        } catch (err) {
          if (runIdRef.current !== currentRunId) return;
          setState((prev) => ({
            ...prev,
            isQueued: false,
            error:
              err instanceof Error
                ? `Analysis completed, but loading graph failed: ${err.message}`
                : 'Analysis completed, but loading workspace data failed.',
          }));
        }
      };

      try {
        let job_id = existingJob?.jobId;
        let session_id = existingJob?.sessionId;

        if (!job_id || !session_id) {
          // Step 1: Submit repo (backend returns instant cache hit or deduplicated active job)
          const result = await api.analyze(repoUrl);
          if (runIdRef.current !== currentRunId) return;
          job_id = result.job_id;
          session_id = result.session_id;
        }

        setState((prev) => ({ ...prev, jobId: job_id, sessionId: session_id }));

        // Step 2: Open WebSocket for real-time progress
        const ws = new WebSocket(wsUrls.jobProgress(job_id));
        wsRef.current = ws;

        ws.onmessage = async (event) => {
          if (runIdRef.current !== currentRunId) return;
          const msg = JSON.parse(event.data) as Record<string, unknown>;

          if (msg.type === 'heartbeat') {
            return;
          }

          if (msg.type === 'queued') {
            setState((prev) => ({
              ...prev,
              isQueued: true,
              statusMessage: (msg.message as string) || 'Queued for available analysis worker...',
            }));
            return;
          }

          if (msg.type === 'step_start') {
            const idx = msg.step_index as number;
            setState((prev) => ({
              ...prev,
              isQueued: false,
              statusMessage: (msg.step as string) || null,
              steps: prev.steps.map((s, i) => ({
                ...s,
                status: i === idx ? 'active' : i < idx ? 'done' : 'pending',
              })),
              progressPct: Math.max(prev.progressPct, Math.round((idx / INITIAL_STEPS.length) * 100)),
            }));
          }

          if (msg.type === 'step_done') {
            const idx = msg.step_index as number;
            const meta = (msg.meta ?? {}) as Record<string, unknown>;
            const sizeKb =
              typeof meta.size_kb === 'number'
                ? meta.size_kb
                : typeof meta.size_mb === 'number'
                  ? Math.round((meta.size_mb as number) * 1024)
                  : 0;

            setState((prev) => ({
              ...prev,
              isQueued: false,
              steps: prev.steps.map((s, i) => ({
                ...s,
                status: i <= idx ? 'done' : s.status,
              })),
              progressPct: Math.max(
                prev.progressPct,
                Math.round(((idx + 1) / INITIAL_STEPS.length) * 100),
              ),
              ...(idx === 0 && meta
                ? {
                    repoMeta: {
                      stars: (meta.stars as number) ?? 0,
                      files: (meta.files as number) ?? 0,
                      languages: prev.repoMeta?.languages ?? {},
                      sizeKb,
                    },
                  }
                : {}),
              ...(idx === 1 && meta?.languages
                ? {
                    repoMeta: prev.repoMeta
                      ? { ...prev.repoMeta, languages: meta.languages as Record<string, number> }
                      : {
                          stars: 0,
                          files: (meta.indexable_files as number) ?? 0,
                          languages: meta.languages as Record<string, number>,
                          sizeKb: 0,
                        },
                  }
                : {}),
            }));
          }

          if (msg.type === 'complete') {
            const sid = (msg.session_id as string) || session_id;
            await finalizeSuccess(sid);
          }

          if (msg.type === 'error') {
            completedRef.current = true;
            stopConnections();
            setState((prev) => ({
              ...prev,
              isQueued: false,
              error: (msg.message as string) || 'Repository analysis failed.',
            }));
          }
        };

        // Do not immediately fail UI on WebSocket hiccup: the HTTP status poller below
        // keeps tracking progress and transitions cleanly into Studio on completion.
        ws.onerror = () => {
          if (runIdRef.current !== currentRunId || completedRef.current) return;
          setState((prev) => ({
            ...prev,
            statusMessage: prev.statusMessage || 'Syncing live job status...',
          }));
        };

        // Step 3: Resilient HTTP status polling fallback every 4 seconds
        // Guarantees completion even if a reverse proxy silently closes an idle WebSocket.
        if (typeof window !== 'undefined') {
          let consecutivePollErrors = 0;
          const pollOnce = async () => {
            if (completedRef.current || runIdRef.current !== currentRunId || !job_id || !session_id) {
              return;
            }
            try {
              const status = await api.getJobStatus(job_id);
              if (runIdRef.current !== currentRunId || completedRef.current) return;
              consecutivePollErrors = 0;

              if (status.status === 'complete') {
                await finalizeSuccess(session_id);
                return;
              }

              if (status.status === 'failed') {
                completedRef.current = true;
                stopConnections();
                setState((prev) => ({
                  ...prev,
                  isQueued: false,
                  error: status.error_message || 'Repository analysis failed.',
                }));
                return;
              }

              if (status.status === 'queued') {
                setState((prev) => ({
                  ...prev,
                  isQueued: true,
                  statusMessage: prev.statusMessage || 'Queued for available analysis worker...',
                }));
                return;
              }

              if (status.status === 'running') {
                const idx = Math.max(0, Math.min(INITIAL_STEPS.length - 1, status.current_step_index ?? 0));
                setState((prev) => ({
                  ...prev,
                  isQueued: false,
                  statusMessage: status.current_step || prev.statusMessage,
                  progressPct: Math.max(prev.progressPct, status.progress_pct ?? 0),
                  steps: prev.steps.map((s, i) => ({
                    ...s,
                    status: i < idx ? 'done' : i === idx ? 'active' : s.status,
                  })),
                }));
              }
            } catch {
              consecutivePollErrors += 1;
              if (consecutivePollErrors >= 6 && (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN)) {
                completedRef.current = true;
                stopConnections();
                setState((prev) => ({
                  ...prev,
                  isQueued: false,
                  error: 'Lost connection to the analysis server. Please retry.',
                }));
              }
            }
          };

          pollTimerRef.current = window.setInterval(pollOnce, 4000);
        }
      } catch (err) {
        if (runIdRef.current !== currentRunId) return;
        setState((prev) => ({
          ...prev,
          isQueued: false,
          error: err instanceof Error ? err.message : 'Analysis failed.',
        }));
      }
    },
    [stopConnections],
  );

  return { state, startAnalysis, reset };
}
