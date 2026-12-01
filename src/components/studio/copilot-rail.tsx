import { useState, useRef, useEffect, useMemo } from "react";
import { motion, AnimatePresence } from "motion/react";
import type { ChatMessage } from "@/hooks/useChat";
import type { GraphData } from "./studio-types";

export const SLASH_COMMANDS = [
  {
    cmd: "/blast",
    label: "/blast",
    desc: "Calculate blast radius and ripple impact of a module",
    requiresFile: true,
  },
  {
    cmd: "/cycles",
    label: "/cycles",
    desc: "Detect circular import dependency cycles in the architecture graph",
    requiresFile: false,
  },
  {
    cmd: "/explain",
    label: "/explain",
    desc: "Explain architecture, responsibilities, callers, and complexity",
    requiresFile: true,
  },
  {
    cmd: "/test",
    label: "/test",
    desc: "Generate unit test specifications covering functions & classes",
    requiresFile: true,
  },
  {
    cmd: "/onboarding",
    label: "/onboarding",
    desc: "Overview of key architectural entry points and execution flows",
    requiresFile: false,
  },
];

interface CopilotRailProps {
  repoLabel: string;
  messages: ChatMessage[];
  isStreaming: boolean;
  onSendMessage: (msg: string) => void;
  onClearChat: () => void;
  onSelectFile: (path: string) => void;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  graphData?: GraphData | null;
  activeFile?: string | null;
  width?: number;
  theme?: "dark" | "light";
}

export function CopilotRail({
  repoLabel,
  messages,
  isStreaming,
  onSendMessage,
  onClearChat,
  onSelectFile,
  collapsed = false,
  onToggleCollapse,
  graphData,
  activeFile,
  width = 340,
  theme = "light",
}: CopilotRailProps) {
  const isLight = theme === "light";
  const [input, setInput] = useState("");
  const [atQuery, setAtQuery] = useState<string | null>(null);
  const [selectedMentionIndex, setSelectedMentionIndex] = useState(0);
  const [slashQuery, setSlashQuery] = useState<string | null>(null);
  const [selectedSlashIndex, setSelectedSlashIndex] = useState(0);
  const [copiedCodeIdx, setCopiedCodeIdx] = useState<string | null>(null);

  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Global keyboard shortcut: ⌘J or Ctrl+J focuses Copilot prompt
  useEffect(() => {
    const handleGlobalKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "j") {
        e.preventDefault();
        if (collapsed && onToggleCollapse) {
          onToggleCollapse();
        }
        setTimeout(() => inputRef.current?.focus(), 60);
      }
    };
    window.addEventListener("keydown", handleGlobalKey);
    return () => window.removeEventListener("keydown", handleGlobalKey);
  }, [collapsed, onToggleCollapse]);

  // Export Chat notes as Markdown
  const handleExportNotes = () => {
    if (messages.length === 0) return;
    const md = [
      `# DevLens Architectural Notes: ${repoLabel}`,
      `*Generated on ${new Date().toLocaleString()} via DevLens*\n`,
      ...messages.map((m) => {
        const role = m.role === "user" ? "### Inquiry" : "### Analysis & Citations";
        const sources =
          m.sources && m.sources.length > 0
            ? `\n\n**Cited Sources:**\n${m.sources.map((s) => `- \`${s}\``).join("\n")}`
            : "";
        return `${role}\n\n${m.content}${sources}\n\n---\n`;
      }),
    ].join("\n");

    const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${repoLabel.replace(/\//g, "-")}-copilot-notes.md`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  // Auto-scroll on new messages or streaming deltas
  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages, isStreaming]);

  // Dynamic context-aware suggested questions derived from actual repository graph
  const suggestions = useMemo(() => {
    const list: string[] = [];
    const nodes = graphData?.nodes || [];
    const cycles = graphData?.meta?.cycles || [];

    // 1. Cycle inquiry if cycles exist
    if (cycles.length > 0) {
      list.push(`Where are the circular dependency cycles?`);
    }

    // 2. High blast radius inquiry from top coupling node
    if (nodes.length > 0) {
      const topCoupled = [...nodes].sort((a, b) => (b.coupling || 0) - (a.coupling || 0))[0];
      if (topCoupled && (topCoupled.coupling || 0) > 0.1) {
        list.push(`What is the blast radius of ${topCoupled.label || topCoupled.id}?`);
      }
    }

    // 3. Entry point inquiry
    const entryNode = nodes.find((n) => n.is_entry);
    if (entryNode) {
      list.push(`Explain entry point: ${entryNode.label || entryNode.id}`);
    }

    // 4. Complexity inquiry
    const complexNode = [...nodes].sort((a, b) => (b.complexity || 0) - (a.complexity || 0))[0];
    if (complexNode && (complexNode.complexity || 0) > 3) {
      list.push(`Why is ${complexNode.label || complexNode.id} high complexity?`);
    }

    // 5. General architecture inquiry
    list.push(`Explain the core architecture of ${repoLabel.split("/").pop() || repoLabel}`);

    return list.slice(0, 4);
  }, [graphData, repoLabel]);

  // Autocomplete file matches when user types @
  const allFiles = useMemo(() => {
    if (!graphData?.nodes) return [];
    return graphData.nodes.map((n) => n.id);
  }, [graphData]);

  const matchingFiles = useMemo(() => {
    if (atQuery === null) return [];
    const q = atQuery.toLowerCase();
    return allFiles.filter((f) => f.toLowerCase().includes(q)).slice(0, 6);
  }, [atQuery, allFiles]);

  const matchingSlashCommands = useMemo(() => {
    if (slashQuery === null) return [];
    const q = slashQuery.toLowerCase();
    return SLASH_COMMANDS.filter((s) => s.cmd.slice(1).toLowerCase().startsWith(q));
  }, [slashQuery]);

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = e.target.value;
    setInput(val);

    // Handle @ mentions
    const lastAt = val.lastIndexOf("@");
    if (lastAt !== -1 && lastAt === val.length - 1) {
      setAtQuery("");
      setSelectedMentionIndex(0);
      setSlashQuery(null);
    } else if (lastAt !== -1 && !val.slice(lastAt).includes(" ")) {
      setAtQuery(val.slice(lastAt + 1));
      setSelectedMentionIndex(0);
      setSlashQuery(null);
    } else {
      setAtQuery(null);
    }

    // Handle / slash commands
    if (val.startsWith("/") && !val.includes(" ")) {
      setSlashQuery(val.slice(1));
      setSelectedSlashIndex(0);
    } else {
      setSlashQuery(null);
    }
  };

  const handleSelectMention = (filePath: string) => {
    if (atQuery === null) return;
    const lastAt = input.lastIndexOf("@");
    if (lastAt !== -1) {
      const before = input.slice(0, lastAt);
      setInput(`${before}[[${filePath}]] `);
    }
    setAtQuery(null);
    inputRef.current?.focus();
  };

  const handleSelectSlashCommand = (cmd: (typeof SLASH_COMMANDS)[0]) => {
    if (cmd.requiresFile && activeFile) {
      setInput(`${cmd.cmd} ${activeFile}`);
    } else {
      setInput(`${cmd.cmd} `);
    }
    setSlashQuery(null);
    inputRef.current?.focus();
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (atQuery !== null && matchingFiles.length > 0) {
      handleSelectMention(matchingFiles[selectedMentionIndex]);
      return;
    }
    if (slashQuery !== null && matchingSlashCommands.length > 0) {
      handleSelectSlashCommand(matchingSlashCommands[selectedSlashIndex]);
      return;
    }
    const q = input.trim();
    if (!q || isStreaming) return;
    setInput("");
    setAtQuery(null);
    setSlashQuery(null);
    onSendMessage(q);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (atQuery !== null && matchingFiles.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSelectedMentionIndex((prev) => (prev + 1) % matchingFiles.length);
        return;
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelectedMentionIndex((prev) => (prev - 1 + matchingFiles.length) % matchingFiles.length);
        return;
      } else if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        handleSelectMention(matchingFiles[selectedMentionIndex]);
        return;
      } else if (e.key === "Escape") {
        setAtQuery(null);
        return;
      }
    }

    if (slashQuery !== null && matchingSlashCommands.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSelectedSlashIndex((prev) => (prev + 1) % matchingSlashCommands.length);
        return;
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelectedSlashIndex(
          (prev) => (prev - 1 + matchingSlashCommands.length) % matchingSlashCommands.length,
        );
        return;
      } else if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        handleSelectSlashCommand(matchingSlashCommands[selectedSlashIndex]);
        return;
      } else if (e.key === "Escape") {
        setSlashQuery(null);
        return;
      }
    }
  };

  const handleCopyCode = (id: string, code: string) => {
    navigator.clipboard.writeText(code);
    setCopiedCodeIdx(id);
    setTimeout(() => setCopiedCodeIdx(null), 1500);
  };

  // Helper to render inline file citations [[path/file]] or `[[path/file]]` as clickable pills
  const renderFormattedText = (text: string) => {
    const parts = text.split(/(`\[\[.*?\]\]`|\[\[.*?\]\])/g);
    return parts.map((part, idx) => {
      const cleanToken =
        part.startsWith("`") && part.endsWith("`") && part.length >= 2 ? part.slice(1, -1) : part;
      if (cleanToken.startsWith("[[") && cleanToken.endsWith("]]")) {
        const filePath = cleanToken.slice(2, -2).trim();
        return (
          <button
            key={idx}
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onSelectFile(filePath);
            }}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
              padding: "1px 6px",
              margin: "0 2px",
              borderRadius: 4,
              backgroundColor: isLight ? "rgba(0, 0, 0, 0.06)" : "rgba(255, 255, 255, 0.12)",
              border: `1px solid ${isLight ? "rgba(0, 0, 0, 0.15)" : "rgba(255, 255, 255, 0.25)"}`,
              color: isLight ? "#09090b" : "#ffffff",
              fontFamily: "var(--mf-mono, monospace)",
              fontSize: "0.75rem",
              cursor: "pointer",
              verticalAlign: "baseline",
              transition: "all 0.15s",
            }}
            title={`Inspect ${filePath}`}
            onMouseEnter={(e) => {
              e.currentTarget.style.backgroundColor = isLight ? "#09090b" : "#ffffff";
              e.currentTarget.style.color = isLight ? "#ffffff" : "#000000";
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.backgroundColor = isLight
                ? "rgba(0, 0, 0, 0.06)"
                : "rgba(255, 255, 255, 0.12)";
              e.currentTarget.style.color = isLight ? "#09090b" : "#ffffff";
            }}
          >
            <span style={{ opacity: 0.6 }}>↳</span>
            <span>{filePath.split("/").pop()}</span>
          </button>
        );
      }
      return part;
    });
  };

  // Helper to parse blocks of markdown: headers, lists, code fences
  const renderMessageContent = (content: string, msgIndex: number, isLastAssistant: boolean) => {
    if (!content && isLastAssistant && isStreaming) {
      return (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            color: isLight ? "rgba(9, 9, 11, 0.65)" : "rgba(255,255,255,0.6)",
            fontSize: "0.8125rem",
          }}
        >
          <div style={{ display: "flex", gap: 3, alignItems: "center" }}>
            {[0, 1, 2].map((dot) => (
              <motion.span
                key={dot}
                animate={{ y: [0, -4, 0] }}
                transition={{
                  repeat: Infinity,
                  duration: 0.65,
                  delay: dot * 0.15,
                  ease: "easeInOut",
                }}
                style={{
                  width: 4,
                  height: 4,
                  borderRadius: "50%",
                  backgroundColor: isLight ? "#09090b" : "#ffffff",
                  display: "inline-block",
                }}
              />
            ))}
          </div>
          <span style={{ fontFamily: "var(--mf-mono, monospace)", fontSize: "0.75rem" }}>
            Retrieving AST chunks & graph context...
          </span>
        </div>
      );
    }

    // Anti-slop client-side sanitizer: strip em dashes (R-02) and chatbot closers
    const cleanContent = content
      .replace(/—/g, ", ")
      .replace(/–/g, "-")
      .replace(
        /(?:\n\s*|\.\s+)(?:I\s+)?(?:hope\s+this\s+helps!?|(?:please\s+)?let\s+me\s+know\s+if\s+you\s+(?:have\s+(?:any\s+)?questions|need\s+(?:any(?:thing| more help| further assistance)|help))!?|feel\s+free\s+to\s+ask(?:\s+(?:if\s+you\s+have\s+questions|any\s+follow-up\s+questions))!?|happy\s+coding!?|hope\s+that\s+(?:clears\s+things\s+up|helps|makes\s+sense)!?)\s*$/i,
        "",
      )
      .trim();

    // Split on code fences ```lang ... ```
    const codeFenceRegex = /```([a-zA-Z0-9_\-\.]*)\n([\s\S]*?)```/g;
    const elements = [];
    let lastIndex = 0;
    let match: RegExpExecArray | null;

    let segmentIdx = 0;
    while ((match = codeFenceRegex.exec(cleanContent)) !== null) {
      if (match.index > lastIndex) {
        const textSegment = cleanContent.slice(lastIndex, match.index);
        elements.push(
          <div key={`txt-${segmentIdx++}`} style={{ whiteSpace: "pre-wrap" }}>
            {renderFormattedText(textSegment)}
          </div>,
        );
      }

      const lang = match[1] || "text";
      const code = match[2];
      const codeId = `${msgIndex}-${segmentIdx++}`;
      const isCopied = copiedCodeIdx === codeId;

      elements.push(
        <div
          key={`code-${codeId}`}
          style={{
            margin: "8px 0",
            backgroundColor: isLight ? "#f8f8fa" : "#050507",
            border: `1px solid ${isLight ? "rgba(0, 0, 0, 0.12)" : "rgba(255, 255, 255, 0.15)"}`,
            borderRadius: 6,
            overflow: "hidden",
          }}
        >
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              padding: "4px 8px",
              backgroundColor: isLight ? "#f1f1f5" : "rgba(255,255,255,0.04)",
              borderBottom: `1px solid ${isLight ? "rgba(0, 0, 0, 0.08)" : "rgba(255,255,255,0.08)"}`,
              fontFamily: "var(--mf-mono, monospace)",
              fontSize: "0.625rem",
              color: isLight ? "rgba(9, 9, 11, 0.55)" : "rgba(255,255,255,0.5)",
              textTransform: "uppercase",
            }}
          >
            <span>{lang}</span>
            <button
              type="button"
              onClick={() => handleCopyCode(codeId, code)}
              style={{
                background: "transparent",
                border: "none",
                color: isCopied
                  ? isLight
                    ? "#09090b"
                    : "#ffffff"
                  : isLight
                  ? "rgba(9, 9, 11, 0.6)"
                  : "rgba(255,255,255,0.6)",
                cursor: "pointer",
                fontFamily: "inherit",
                fontSize: "0.625rem",
              }}
            >
              {isCopied ? "✓ Copied" : "Copy"}
            </button>
          </div>
          <pre
            className="devlens-scroll"
            style={{
              margin: 0,
              padding: "8px 10px",
              fontFamily: "var(--mf-mono, monospace)",
              fontSize: "0.75rem",
              lineHeight: 1.45,
              overflowX: "auto",
              color: isLight ? "#09090b" : "rgba(255,255,255,0.9)",
            }}
          >
            <code>{code}</code>
          </pre>
        </div>,
      );

      lastIndex = match.index + match[0].length;
    }

    if (lastIndex < cleanContent.length) {
      const remaining = cleanContent.slice(lastIndex);
      elements.push(
        <div key={`txt-${segmentIdx++}`} style={{ whiteSpace: "pre-wrap" }}>
          {renderFormattedText(remaining)}
          {isLastAssistant && isStreaming && (
            <span
              style={{
                display: "inline-block",
                width: 6,
                height: 12,
                backgroundColor: isLight ? "#09090b" : "#ffffff",
                marginLeft: 4,
                verticalAlign: "middle",
                animation: "mf-pulse 0.8s infinite",
              }}
            />
          )}
        </div>,
      );
    }

    return elements;
  };

  if (collapsed) {
    return (
      <aside
        className="dx-copilot-rail is-collapsed"
        data-tour="studio-copilot"
        style={{
          width: 44,
          borderLeft: `1px solid ${isLight ? "rgba(0, 0, 0, 0.08)" : "rgba(255, 255, 255, 0.1)"}`,
          backgroundColor: isLight ? "#f8f8fa" : "#0d0d10",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          padding: "16px 0",
          gap: 16,
          flexShrink: 0,
          transition: "background-color 0.2s ease, border-color 0.2s ease",
        }}
      >
        <button
          type="button"
          onClick={onToggleCollapse}
          style={{
            background: "transparent",
            border: `1px solid ${isLight ? "rgba(0,0,0,0.12)" : "rgba(255,255,255,0.12)"}`,
            borderRadius: 6,
            color: isLight ? "rgba(9, 9, 11, 0.7)" : "rgba(255, 255, 255, 0.7)",
            width: 28,
            height: 28,
            display: "grid",
            placeItems: "center",
            cursor: "pointer",
            fontSize: "0.75rem",
          }}
          title="Expand Copilot"
        >
          «
        </button>

        <div
          onClick={onToggleCollapse}
          style={{
            writingMode: "vertical-rl",
            transform: "rotate(180deg)",
            fontFamily: "var(--mf-mono, monospace)",
            fontSize: "0.6875rem",
            letterSpacing: "0.08em",
            textTransform: "uppercase",
            color: isLight ? "rgba(9, 9, 11, 0.6)" : "rgba(255, 255, 255, 0.6)",
            cursor: "pointer",
            marginTop: 8,
            display: "flex",
            alignItems: "center",
            gap: 8,
          }}
        >
          <span
            style={{
              width: 6,
              height: 6,
              borderRadius: "50%",
              backgroundColor: isStreaming
                ? isLight ? "#09090b" : "#ffffff"
                : isLight ? "rgba(0, 0, 0, 0.3)" : "rgba(255, 255, 255, 0.4)",
            }}
          />
          <span>Code Q&A</span>
        </div>

        {messages.length > 0 && (
          <span
            style={{
              marginTop: "auto",
              fontFamily: "var(--mf-mono, monospace)",
              fontSize: "0.625rem",
              background: isLight ? "rgba(0,0,0,0.06)" : "rgba(255,255,255,0.1)",
              borderRadius: 999,
              padding: "2px 6px",
              color: isLight ? "#09090b" : "#ffffff",
            }}
          >
            {messages.length}
          </span>
        )}
      </aside>
    );
  }

  return (
    <aside
      className="dx-copilot-rail"
      data-tour="studio-copilot"
      style={{
        width,
        borderLeft: `1px solid ${isLight ? "rgba(0, 0, 0, 0.08)" : "rgba(255, 255, 255, 0.1)"}`,
        backgroundColor: isLight ? "#ffffff" : "#0c0c0f",
        display: "flex",
        flexDirection: "column",
        fontFamily: "var(--mf-font, 'Geist', sans-serif)",
        flexShrink: 0,
        overflow: "hidden",
        transition: "background-color 0.2s ease, border-color 0.2s ease",
      }}
    >
      {/* Copilot Header */}
      <div
        style={{
          padding: "12px 14px",
          borderBottom: `1px solid ${isLight ? "rgba(0, 0, 0, 0.06)" : "rgba(255, 255, 255, 0.08)"}`,
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          backgroundColor: isLight ? "#f8f8fa" : "#08080a",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <span
            style={{
              width: 7,
              height: 7,
              borderRadius: "50%",
              backgroundColor: isStreaming
                ? isLight ? "#09090b" : "#ffffff"
                : isLight ? "rgba(0, 0, 0, 0.3)" : "rgba(255, 255, 255, 0.4)",
            }}
          />
          <span
            style={{
              fontFamily: "var(--mf-mono, monospace)",
              fontSize: "0.75rem",
              textTransform: "uppercase",
              letterSpacing: "0.08em",
              color: isLight ? "#09090b" : "#ffffff",
              fontWeight: 500,
            }}
          >
            Code Q&A
          </span>
          <span
            style={{
              fontFamily: "var(--mf-mono, monospace)",
              fontSize: "0.5625rem",
              backgroundColor: isLight ? "rgba(0, 0, 0, 0.06)" : "rgba(255,255,255,0.08)",
              border: `1px solid ${isLight ? "rgba(0, 0, 0, 0.12)" : "rgba(255,255,255,0.12)"}`,
              borderRadius: 4,
              padding: "1px 5px",
              color: isLight ? "rgba(9, 9, 11, 0.65)" : "rgba(255,255,255,0.6)",
              textTransform: "uppercase",
            }}
          >
            AST Citations
          </span>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          {messages.length > 0 && (
            <>
              <button
                type="button"
                onClick={handleExportNotes}
                style={{
                  background: "transparent",
                  border: "none",
                  color: isLight ? "rgba(9, 9, 11, 0.65)" : "rgba(255,255,255,0.6)",
                  fontFamily: "var(--mf-mono, monospace)",
                  fontSize: "0.6875rem",
                  cursor: "pointer",
                  padding: "2px 6px",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 3,
                }}
                title="Export Q&A as Markdown file"
              >
                <span>Export</span>
              </button>
              <button
                type="button"
                onClick={onClearChat}
                style={{
                  background: "transparent",
                  border: "none",
                  color: isLight ? "rgba(9, 9, 11, 0.55)" : "rgba(255,255,255,0.45)",
                  fontFamily: "var(--mf-mono, monospace)",
                  fontSize: "0.6875rem",
                  cursor: "pointer",
                  padding: "2px 6px",
                }}
                title="Clear message history"
              >
                Clear
              </button>
            </>
          )}

          {onToggleCollapse && (
            <button
              type="button"
              onClick={onToggleCollapse}
              style={{
                background: "transparent",
                border: `1px solid ${isLight ? "rgba(0, 0, 0, 0.14)" : "rgba(255,255,255,0.12)"}`,
                borderRadius: 4,
                color: isLight ? "rgba(9, 9, 11, 0.7)" : "rgba(255,255,255,0.6)",
                width: 22,
                height: 22,
                display: "grid",
                placeItems: "center",
                cursor: "pointer",
                fontSize: "0.75rem",
              }}
              title="Collapse Copilot"
            >
              »
            </button>
          )}
        </div>
      </div>

      {/* Suggested Inquiries (Dynamically Grounded in Repo) */}
      <div
        style={{
          padding: "10px 14px",
          borderBottom: `1px solid ${isLight ? "rgba(0, 0, 0, 0.08)" : "rgba(255, 255, 255, 0.08)"}`,
          backgroundColor: isLight ? "#fbfbfe" : "rgba(255,255,255,0.01)",
        }}
      >
        <div
          style={{
            fontFamily: "var(--mf-mono, monospace)",
            fontSize: "0.625rem",
            textTransform: "uppercase",
            color: isLight ? "rgba(9, 9, 11, 0.55)" : "rgba(255, 255, 255, 0.4)",
            marginBottom: 6,
            letterSpacing: "0.06em",
          }}
        >
          Suggested Inquiries
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
          {suggestions.map((q) => (
            <motion.button
              key={q}
              type="button"
              onClick={() => onSendMessage(q)}
              whileHover={{
                scale: 1.03,
                y: -1,
                backgroundColor: isLight ? "rgba(0, 0, 0, 0.08)" : "rgba(255,255,255,0.12)",
                color: isLight ? "#09090b" : "#ffffff",
              }}
              whileTap={{ scale: 0.96 }}
              transition={{ type: "spring", stiffness: 420, damping: 25 }}
              style={{
                background: isLight ? "rgba(0, 0, 0, 0.04)" : "rgba(255, 255, 255, 0.04)",
                border: `1px solid ${isLight ? "rgba(0, 0, 0, 0.12)" : "rgba(255, 255, 255, 0.1)"}`,
                borderRadius: 999,
                padding: "3px 9px",
                fontSize: "0.6875rem",
                color: isLight ? "rgba(9, 9, 11, 0.85)" : "rgba(255, 255, 255, 0.8)",
                cursor: "pointer",
                textAlign: "left",
              }}
            >
              {q}
            </motion.button>
          ))}
        </div>
      </div>

      {/* Chat Thread */}
      <div
        ref={scrollRef}
        className="devlens-scroll"
        style={{
          flex: 1,
          overflowY: "auto",
          padding: "14px",
          display: "flex",
          flexDirection: "column",
          gap: 14,
        }}
      >
        {messages.length === 0 ? (
          <div
            style={{
              textAlign: "center",
              padding: "40px 12px",
              color: isLight ? "rgba(9, 9, 11, 0.55)" : "rgba(255,255,255,0.4)",
            }}
          >
            <div
              style={{
                width: 38,
                height: 38,
                borderRadius: "50%",
                border: `1px solid ${isLight ? "rgba(0, 0, 0, 0.18)" : "rgba(255,255,255,0.18)"}`,
                display: "grid",
                placeItems: "center",
                margin: "0 auto 12px",
                fontFamily: "var(--mf-mono, monospace)",
                fontSize: "0.75rem",
                color: isLight ? "#09090b" : "#ffffff",
              }}
            >
              Q&A
            </div>
            <p style={{ fontSize: "0.8125rem", lineHeight: 1.5, margin: "0 0 8px", color: isLight ? "rgba(9, 9, 11, 0.8)" : "rgba(255,255,255,0.8)" }}>
              Ask anything about <strong style={{ color: isLight ? "#09090b" : "#ffffff" }}>{repoLabel}</strong>.
            </p>
            <p
              style={{
                fontSize: "0.6875rem",
                color: isLight ? "rgba(9, 9, 11, 0.55)" : "rgba(255,255,255,0.4)",
                margin: 0,
                fontFamily: "var(--mf-mono, monospace)",
              }}
            >
              Type @ to mention specific files, or ask about blast radius, entry points, or refactor
              risks.
            </p>
          </div>
        ) : (
          messages.map((m, i) => {
            const isUser = m.role === "user";
            const isLastAssistant = !isUser && i === messages.length - 1;

            return (
              <motion.div
                key={i}
                initial={{ opacity: 0, y: 10, scale: 0.98 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                transition={{ type: "spring", stiffness: 400, damping: 28 }}
                style={{
                  alignSelf: isUser ? "flex-end" : "flex-start",
                  maxWidth: "94%",
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                }}
              >
                <div
                  style={{
                    background: isUser
                      ? isLight
                        ? "#09090b"
                        : "#ffffff"
                      : isLight
                      ? "#f4f4f7"
                      : "rgba(255, 255, 255, 0.05)",
                    color: isUser
                      ? isLight
                        ? "#ffffff"
                        : "#000000"
                      : isLight
                      ? "#09090b"
                      : "#ffffff",
                    border: isUser
                      ? "none"
                      : isLight
                      ? "1px solid rgba(0, 0, 0, 0.08)"
                      : "1px solid rgba(255, 255, 255, 0.1)",
                    borderRadius: isUser ? "14px 14px 2px 14px" : "14px 14px 14px 2px",
                    padding: "10px 12px",
                    fontSize: "0.8125rem",
                    lineHeight: 1.5,
                    wordBreak: "break-word",
                  }}
                >
                  {isUser ? m.content : renderMessageContent(m.content, i, isLastAssistant)}
                </div>

                {/* Grounded Source Citations */}
                {!isUser && m.sources && m.sources.length > 0 && (
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 4, paddingLeft: 2 }}>
                    <span
                      style={{
                        fontFamily: "var(--mf-mono, monospace)",
                        fontSize: "0.5625rem",
                        color: isLight ? "rgba(9, 9, 11, 0.45)" : "rgba(255,255,255,0.4)",
                        textTransform: "uppercase",
                        display: "flex",
                        alignItems: "center",
                        marginRight: 2,
                      }}
                    >
                      Sources:
                    </span>
                    {m.sources.map((src) => (
                      <button
                        key={src}
                        type="button"
                        onClick={() => onSelectFile(src)}
                        style={{
                          background: isLight ? "rgba(0, 0, 0, 0.05)" : "rgba(255,255,255,0.06)",
                          border: `1px solid ${isLight ? "rgba(0, 0, 0, 0.12)" : "rgba(255,255,255,0.12)"}`,
                          borderRadius: 4,
                          padding: "2px 6px",
                          fontFamily: "var(--mf-mono, monospace)",
                          fontSize: "0.625rem",
                          color: isLight ? "#09090b" : "rgba(255,255,255,0.8)",
                          cursor: "pointer",
                          transition: "all 0.15s",
                        }}
                        onMouseEnter={(e) => {
                          e.currentTarget.style.backgroundColor = isLight
                            ? "#09090b"
                            : "rgba(255,255,255,0.16)";
                          e.currentTarget.style.color = isLight ? "#ffffff" : "#ffffff";
                        }}
                        onMouseLeave={(e) => {
                          e.currentTarget.style.backgroundColor = isLight
                            ? "rgba(0, 0, 0, 0.05)"
                            : "rgba(255,255,255,0.06)";
                          e.currentTarget.style.color = isLight
                            ? "#09090b"
                            : "rgba(255,255,255,0.8)";
                        }}
                        title={`Open ${src}`}
                      >
                        ↳ {src.split("/").pop()}
                      </button>
                    ))}
                  </div>
                )}
              </motion.div>
            );
          })
        )}
      </div>

      {/* Mention Autocomplete Popover */}
      {atQuery !== null && matchingFiles.length > 0 && (
        <div
          className="devlens-scroll"
          style={{
            maxHeight: 180,
            overflowY: "auto",
            backgroundColor: isLight ? "#ffffff" : "#111116",
            border: `1px solid ${isLight ? "rgba(0, 0, 0, 0.14)" : "rgba(255,255,255,0.2)"}`,
            borderBottom: "none",
            borderRadius: "6px 6px 0 0",
            margin: "0 14px",
            padding: "4px 0",
            boxShadow: isLight
              ? "0 -8px 24px rgba(0, 0, 0, 0.1)"
              : "0 -8px 24px rgba(0,0,0,0.5)",
          }}
        >
          <div
            style={{
              padding: "4px 10px",
              fontFamily: "var(--mf-mono, monospace)",
              fontSize: "0.5625rem",
              textTransform: "uppercase",
              color: isLight ? "rgba(9, 9, 11, 0.5)" : "rgba(255,255,255,0.4)",
            }}
          >
            Mention File (@)
          </div>
          {matchingFiles.map((file, idx) => (
            <div
              key={file}
              onClick={() => handleSelectMention(file)}
              style={{
                padding: "6px 10px",
                fontFamily: "var(--mf-mono, monospace)",
                fontSize: "0.75rem",
                color:
                  idx === selectedMentionIndex
                    ? isLight
                      ? "#09090b"
                      : "#ffffff"
                    : isLight
                    ? "rgba(9, 9, 11, 0.7)"
                    : "rgba(255,255,255,0.7)",
                backgroundColor:
                  idx === selectedMentionIndex
                    ? isLight
                      ? "rgba(0, 0, 0, 0.06)"
                      : "rgba(255,255,255,0.12)"
                    : "transparent",
                cursor: "pointer",
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
              }}
              onMouseEnter={() => setSelectedMentionIndex(idx)}
            >
              <span>{file}</span>
              <span style={{ fontSize: "0.625rem", opacity: 0.5 }}>Tab ↵</span>
            </div>
          ))}
        </div>
      )}

      {/* Slash Command Autocomplete Popover */}
      {slashQuery !== null && matchingSlashCommands.length > 0 && (
        <div
          className="devlens-scroll"
          style={{
            maxHeight: 200,
            overflowY: "auto",
            backgroundColor: isLight ? "#ffffff" : "#111116",
            border: `1px solid ${isLight ? "rgba(0, 0, 0, 0.14)" : "rgba(255,255,255,0.2)"}`,
            borderBottom: "none",
            borderRadius: "6px 6px 0 0",
            margin: "0 14px",
            padding: "4px 0",
            boxShadow: isLight
              ? "0 -8px 24px rgba(0, 0, 0, 0.1)"
              : "0 -8px 24px rgba(0,0,0,0.5)",
          }}
        >
          <div
            style={{
              padding: "4px 10px",
              fontFamily: "var(--mf-mono, monospace)",
              fontSize: "0.5625rem",
              textTransform: "uppercase",
              color: isLight ? "rgba(9, 9, 11, 0.5)" : "rgba(255,255,255,0.4)",
            }}
          >
            Slash Commands (/)
          </div>
          {matchingSlashCommands.map((cmd, idx) => (
            <div
              key={cmd.cmd}
              onClick={() => handleSelectSlashCommand(cmd)}
              style={{
                padding: "8px 10px",
                fontFamily: "var(--mf-mono, monospace)",
                fontSize: "0.75rem",
                color:
                  idx === selectedSlashIndex
                    ? isLight
                      ? "#09090b"
                      : "#ffffff"
                    : isLight
                    ? "rgba(9, 9, 11, 0.7)"
                    : "rgba(255,255,255,0.7)",
                backgroundColor:
                  idx === selectedSlashIndex
                    ? isLight
                      ? "rgba(0, 0, 0, 0.06)"
                      : "rgba(255,255,255,0.12)"
                    : "transparent",
                cursor: "pointer",
                display: "flex",
                flexDirection: "column",
                gap: 2,
              }}
              onMouseEnter={() => setSelectedSlashIndex(idx)}
            >
              <div
                style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}
              >
                <span
                  style={{
                    fontWeight: 600,
                    color: isLight ? "#09090b" : "#ffffff",
                  }}
                >
                  {cmd.label}
                </span>
                <span style={{ fontSize: "0.625rem", opacity: 0.5 }}>Tab ↵</span>
              </div>
              <span
                style={{
                  fontSize: "0.6875rem",
                  color: isLight ? "rgba(9, 9, 11, 0.55)" : "rgba(255,255,255,0.45)",
                }}
              >
                {cmd.desc}
              </span>
            </div>
          ))}
        </div>
      )}

      {/* Quick Slash Commands Toolbar */}
      <div
        className="devlens-tab-scroll"
        style={{
          display: "flex",
          gap: 6,
          overflowX: "auto",
          padding: "8px 14px 4px",
          backgroundColor: isLight ? "#f4f4f7" : "#09090b",
          borderTop: `1px solid ${isLight ? "rgba(0, 0, 0, 0.08)" : "rgba(255, 255, 255, 0.08)"}`,
        }}
      >
        {SLASH_COMMANDS.map((cmd) => (
          <button
            key={cmd.cmd}
            type="button"
            onClick={() => {
              if (cmd.requiresFile && activeFile) {
                onSendMessage(`${cmd.cmd} ${activeFile}`);
              } else if (!cmd.requiresFile) {
                onSendMessage(cmd.cmd);
              } else {
                setInput(`${cmd.cmd} `);
                inputRef.current?.focus();
              }
            }}
            title={cmd.desc}
            style={{
              fontFamily: "var(--mf-mono, monospace)",
              fontSize: "0.6875rem",
              color: isLight ? "#09090b" : "rgba(255, 255, 255, 0.75)",
              backgroundColor: isLight ? "rgba(0, 0, 0, 0.05)" : "rgba(255, 255, 255, 0.05)",
              border: `1px solid ${isLight ? "rgba(0, 0, 0, 0.12)" : "rgba(255, 255, 255, 0.12)"}`,
              borderRadius: 6,
              padding: "3px 8px",
              cursor: "pointer",
              whiteSpace: "nowrap",
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
              transition: "all 0.15s ease",
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.backgroundColor = isLight
                ? "rgba(0, 0, 0, 0.1)"
                : "rgba(255, 255, 255, 0.14)";
              e.currentTarget.style.color = isLight ? "#09090b" : "#ffffff";
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.backgroundColor = isLight
                ? "rgba(0, 0, 0, 0.05)"
                : "rgba(255, 255, 255, 0.05)";
              e.currentTarget.style.color = isLight ? "#09090b" : "rgba(255, 255, 255, 0.75)";
            }}
          >
            <span>{cmd.label}</span>
          </button>
        ))}
      </div>

      {/* Chat Input Bar */}
      <form
        onSubmit={handleSubmit}
        style={{
          padding: "10px 14px 12px",
          backgroundColor: isLight ? "#f8f8fa" : "#09090b",
          borderTop: `1px solid ${isLight ? "rgba(0, 0, 0, 0.06)" : "rgba(255, 255, 255, 0.08)"}`,
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            background: isLight ? "#ffffff" : "rgba(255, 255, 255, 0.05)",
            border: `1px solid ${isLight ? "rgba(0, 0, 0, 0.14)" : "rgba(255, 255, 255, 0.14)"}`,
            borderRadius: 999,
            padding: "4px 6px 4px 14px",
          }}
        >
          <input
            ref={inputRef}
            type="text"
            value={input}
            onChange={handleInputChange}
            onKeyDown={handleKeyDown}
            placeholder="Ask about architecture (type @ for files)..."
            disabled={isStreaming}
            style={{
              flex: 1,
              background: "transparent",
              border: "none",
              outline: "none",
              fontFamily: "var(--mf-font, 'Geist', sans-serif)",
              fontSize: "0.8125rem",
              color: isLight ? "#09090b" : "#ffffff",
            }}
          />
          <motion.button
            type="submit"
            disabled={!input.trim() || isStreaming}
            whileHover={input.trim() && !isStreaming ? { scale: 1.08 } : undefined}
            whileTap={input.trim() && !isStreaming ? { scale: 0.94 } : undefined}
            transition={{ type: "spring", stiffness: 450, damping: 25 }}
            style={{
              width: 30,
              height: 30,
              borderRadius: "50%",
              background:
                input.trim() && !isStreaming
                  ? isLight
                    ? "#09090b"
                    : "#ffffff"
                  : isLight
                  ? "rgba(0, 0, 0, 0.08)"
                  : "rgba(255, 255, 255, 0.15)",
              color:
                input.trim() && !isStreaming
                  ? isLight
                    ? "#ffffff"
                    : "#000000"
                  : isLight
                  ? "rgba(0, 0, 0, 0.3)"
                  : "rgba(255, 255, 255, 0.3)",
              border: "none",
              cursor: input.trim() && !isStreaming ? "pointer" : "default",
              display: "grid",
              placeItems: "center",
              fontSize: "0.8125rem",
              fontWeight: 600,
            }}
          >
            ↑
          </motion.button>
        </div>
      </form>
    </aside>
  );
}
