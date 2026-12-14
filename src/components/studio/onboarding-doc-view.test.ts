import { describe, it, expect } from "vitest";
import {
  computeCursorZoomTransform,
  computeFitTransform,
  DIAGRAM_MAX_ZOOM,
  DIAGRAM_MIN_ZOOM,
  parseMermaidEdgeEndpoints,
  parseSvgNaturalDimensions,
  resolveDiagramFilePath,
  sanitizeMermaidSyntax,
} from "./mermaid-diagram";
import {
  extractHeadings,
  extractHeroSplit,
  extractPrimaryMermaidDiagram,
  buildClientMermaidFallback,
  buildCompleteVerticalGitDiagram,
  parseBracketCitation,
  hasMermaidEdges,
  stripRawHtmlTags,
} from "./onboarding-doc-view";

describe("Code Wiki OnboardingDocView helpers", () => {
  const sampleWiki = `# acme/sdk: Onboarding Guide

## 1. Project Overview & Architecture
\`\`\`mermaid
graph TD
    Client --> Transports
    Transports --> Server
\`\`\`

The SDK separates client session management from server request dispatch.

- Supports stdio and Streamable HTTP transports.
- Validates payloads against typed schemas.

## 2. How It Works
Calls enter via \`ClientSession\` in [[src/client.py]].

### Client-Side Development
Clients manage OAuth2 refresh and caching in [[src/client.py]].

## 3. Quick Start
- Install: \`pip install -e .\`
`;

  it("extracts headings cleanly while ignoring headings inside code fences", () => {
    const withFence = `${sampleWiki}\n\`\`\`bash\n## not-a-heading\n\`\`\`\n`;
    const headings = extractHeadings(withFence);
    expect(headings.map((h) => h.title)).toEqual([
      "1. Project Overview & Architecture",
      "2. How It Works",
      "Client-Side Development",
      "3. Quick Start",
    ]);
    expect(headings.map((h) => h.level)).toEqual([2, 2, 3, 2]);
  });

  it("extracts Hero Split mermaid diagram and narrative prose cleanly", () => {
    const hero = extractHeroSplit(sampleWiki);
    expect(hero).not.toBeNull();
    expect(hero?.headingTitle).toBe("1. Project Overview & Architecture");
    expect(hero?.mermaidCode).toContain("Client --> Transports");
    expect(hero?.proseMarkdown).toContain("The SDK separates client session management");
    expect(hero?.proseMarkdown).toContain("- Supports stdio and Streamable HTTP transports.");
    expect(hero?.restMarkdown.trimStart().startsWith("## 2. How It Works")).toBe(true);
  });

  it("returns null for Hero Split when Section 1 has no mermaid diagram", () => {
    const noDiagram = `# acme/plain\n\n## 1. Overview\nJust prose here.\n\n## 2. Quick Start\nRun tests.`;
    expect(extractHeroSplit(noDiagram)).toBeNull();
  });

  it("builds client-side fallback mermaid diagram when graphData has nodes and edges", () => {
    const fallback = buildClientMermaidFallback({
      nodes: [
        { id: "1", label: "App.tsx", path: "src/App.tsx" },
        { id: "2", label: "client.ts", path: "src/client.ts" },
      ],
      edges: [["1", "2"]],
    });
    expect(fallback).not.toBeNull();
    expect(fallback).toContain("graph TD");
    expect(fallback).toContain("App.tsx");
    expect(fallback).toContain("-->|\"imports\"|");
  });

  it("returns null fallback diagram when graphData is null or empty", () => {
    expect(buildClientMermaidFallback(null)).toBeNull();
    expect(buildClientMermaidFallback({ nodes: [], edges: [] })).toBeNull();
  });

  it("filters out dotfiles and config noise and builds connected subgraphs for multi-package repos", () => {
    const fallback = buildClientMermaidFallback({
      nodes: [
        { id: ".gitignore", label: ".gitignore", path: ".gitignore" },
        { id: "README.md", label: "README.md", path: "README.md" },
        { id: ".dockerignore", label: ".dockerignore", path: ".dockerignore" },
        { id: "Dockerfile", label: "Dockerfile", path: "Dockerfile" },
        { id: "package.json", label: "package.json", path: "package.json" },
        { id: "collector/src/index.js", label: "index.js", path: "collector/src/index.js", is_entry: true },
        { id: "collector/src/routes/ingest.js", label: "ingest.js", path: "collector/src/routes/ingest.js" },
        { id: "dashboard/src/app/demo/page.jsx", label: "page.jsx", path: "dashboard/src/app/demo/page.jsx", is_entry: true },
        { id: "dashboard/src/app/projects/page.jsx", label: "page.jsx", path: "dashboard/src/app/projects/page.jsx" },
        { id: "dashboard/src/components/EndpointsTable.jsx", label: "EndpointsTable.jsx", path: "dashboard/src/components/EndpointsTable.jsx" },
      ],
      edges: [
        ["collector/src/index.js", "collector/src/routes/ingest.js"],
        ["dashboard/src/app/demo/page.jsx", "dashboard/src/components/EndpointsTable.jsx"],
        ["dashboard/src/app/projects/page.jsx", "dashboard/src/components/EndpointsTable.jsx"],
      ],
    });

    expect(fallback).not.toBeNull();
    expect(fallback).not.toContain(".gitignore");
    expect(fallback).not.toContain("README.md");
    expect(fallback).not.toContain("Dockerfile");
    expect(fallback).toContain('subgraph SG_0["collector/"]');
    expect(fallback).toContain('subgraph SG_1["dashboard/"]');
    expect(fallback).toContain("demo/page.jsx");
    expect(fallback).toContain("projects/page.jsx");
    expect(hasMermaidEdges(fallback!)).toBe(true);
  });

  it("parses bare, backtick-wrapped, line-range, and dynamic-route bracket citations cleanly", () => {
    expect(parseBracketCitation("[[collector/src/index.js]]")).toEqual({
      filePath: "collector/src/index.js",
      lineRange: undefined,
      displayLabel: "collector/src/index.js",
    });

    expect(parseBracketCitation("`[[collector/src/seed.js]]`")).toEqual({
      filePath: "collector/src/seed.js",
      lineRange: undefined,
      displayLabel: "collector/src/seed.js",
    });

    expect(parseBracketCitation("[[dashboard/src/app/projects/[id]/page.jsx:12-40]]")).toEqual({
      filePath: "dashboard/src/app/projects/[id]/page.jsx",
      lineRange: "12-40",
      displayLabel: "projects/[id]/page.jsx:12-40",
    });

    expect(parseBracketCitation("`npm run dev`")).toBeNull();
  });

  it("strips raw HTML README tags while converting strong/em and preserving inline code", () => {
    expect(stripRawHtmlTags('<h1 align="center">Lantern APM</h1>')).toBe("Lantern APM");
    expect(
      stripRawHtmlTags("<strong>Lightweight, self-hosted APM for Node.js</strong>"),
    ).toBe("**Lightweight, self-hosted APM for Node.js**");
    expect(stripRawHtmlTags("Renders `<div>` via `React.FC<Props>` cleanly.")).toBe(
      "Renders `<div>` via `React.FC<Props>` cleanly.",
    );
  });

  it("resolves clickable GitDiagram node labels to verified repository file paths", () => {
    const known = [
      "client/src/App.jsx",
      "client/src/context/AuthContext.jsx",
      "client/src/pages/Room.jsx",
      "server/routes/auth.js",
      "server/models/User.js",
    ];
    expect(resolveDiagramFilePath("App Router [App.jsx]", known)).toBe("client/src/App.jsx");
    expect(resolveDiagramFilePath("Auth Context [AuthContext.jsx]", known)).toBe(
      "client/src/context/AuthContext.jsx",
    );
    expect(resolveDiagramFilePath("Auth Routes [routes/auth.js]", known)).toBe(
      "server/routes/auth.js",
    );
    expect(resolveDiagramFilePath("User / Client", known)).toBeNull();
    expect(resolveDiagramFilePath("MongoDB Atlas", known)).toBeNull();
  });

  it("extracts primary Mermaid diagram from markdown or falls back to graphData", () => {
    const fromMd = extractPrimaryMermaidDiagram(sampleWiki, null);
    expect(fromMd).toContain("Client --> Transports");

    const fromGraph = extractPrimaryMermaidDiagram(undefined, {
      nodes: [
        { id: "a", label: "App.jsx", path: "client/src/App.jsx", is_entry: true },
        { id: "b", label: "Room.jsx", path: "client/src/Room.jsx" },
      ],
      edges: [["a", "b"]],
    });
    expect(fromGraph).toBeTruthy();
    expect(hasMermaidEdges(fromGraph!)).toBe(true);
  });

  it("repairs unquoted bracket labels and unicode arrows in LLM Mermaid syntax", () => {
    const broken = `flowchart TD\r\n    USER(("User"))\r\n    subgraph SG_0["Frontend Shell"]\r\n        direction TB\r\n        FE[Frontend Shell<br/>[src/routes/]]\r\n    end\r\n    API[Backend API<br/>[backend/app/main.py]]\r\n    FE ~~~ API\r\n    USER →|"opens"| FE\r\n    FE →|"calls"| API\r\n    click FE "https://github.com/org/repo/blob/main/src/routes/"`;
    const fixed = sanitizeMermaidSyntax(broken);
    expect(fixed).toContain('FE["Frontend Shell<br/>[src/routes/]"]');
    expect(fixed).toContain('API["Backend API<br/>[backend/app/main.py]"]');
    expect(fixed).toContain('USER -->|"opens"| FE');
    expect(fixed).not.toContain("→");
    expect(fixed).not.toContain("click FE");
    expect(fixed).not.toContain("direction TB");
    expect(fixed).not.toContain("~~~");
    expect(fixed).not.toContain("\r");
  });

  it("builds a complete vertical GitDiagram without border-clipping subgraph directions and replaces sparse LLM stubs", () => {
    const richGraph = {
      nodes: [
        { id: "n0", label: "main.tsx", path: "src/main.tsx", is_entry: true },
        { id: "n1", label: "dashboard.tsx", path: "src/routes/dashboard.tsx", is_entry: true },
        { id: "n2", label: "api.ts", path: "src/lib/api.ts" },
        { id: "n3", label: "studio-workspace.tsx", path: "src/components/studio/studio-workspace.tsx" },
        { id: "n4", label: "onboarding-doc-view.tsx", path: "src/components/studio/onboarding-doc-view.tsx" },
        { id: "n5", label: "mermaid-diagram.tsx", path: "src/components/studio/mermaid-diagram.tsx" },
        { id: "n6", label: "main.py", path: "backend/app/main.py", is_entry: true },
        { id: "n7", label: "repos.py", path: "backend/app/api/routes/repos.py" },
        { id: "n8", label: "repo_tasks.py", path: "backend/app/tasks/repo_tasks.py" },
        { id: "n9", label: "vector_store.py", path: "backend/app/rag/vector_store.py" },
      ],
      edges: [
        ["n0", "n1"],
        ["n1", "n2"],
        ["n1", "n3"],
        ["n3", "n4"],
        ["n4", "n5"],
        ["n6", "n7"],
        ["n7", "n8"],
        ["n8", "n9"],
      ] as [string, string][],
    };

    const vertical = buildCompleteVerticalGitDiagram(richGraph);
    expect(vertical).toBeTruthy();
    expect(vertical).toContain("flowchart TD");
    expect(vertical).not.toContain("direction TB");
    expect(vertical).not.toContain("direction LR");
    expect(vertical).not.toContain("~~~");
    expect(vertical).toContain('subgraph SG_0["Frontend Shell and Routing"]');
    expect(vertical).toContain('subgraph SG_1["Pages and Views"]');
    expect(vertical).toContain('subgraph SG_2["Components, State and Data"]');
    expect(vertical).toContain('subgraph SG_3["Backend API and Services"]');
    expect(vertical).toContain('subgraph SG_4["Core Logic and Data Layer"]');

    const sparseStubMd = `## 1. Overview\n\`\`\`mermaid\nflowchart TD\n    USER(("User"))\n    FE[Shell<br/>[src/]]\n    API[API<br/>[main.py]]\n    USER --> FE\n    FE --> API\n\`\`\``;
    const upgraded = extractPrimaryMermaidDiagram(sparseStubMd, richGraph);
    expect(upgraded).toContain('subgraph SG_0["Frontend Shell and Routing"]');
    expect(upgraded).not.toContain("direction TB");
    expect(upgraded).not.toContain("~~~");
  });

  it("parses Mermaid v11 edge data-ids including underscore node IDs for hover route highlighting", () => {
    const ids = new Set([
      "USER",
      "N0",
      "N14",
      "DB_MONGO",
      "CACHE_REDIS",
      "node_app_router",
      "node_home_landing",
    ]);
    expect(parseMermaidEdgeEndpoints("L_USER_N0_0", ids)).toEqual(["USER", "N0"]);
    expect(parseMermaidEdgeEndpoints("L_N14_DB_MONGO_0", ids)).toEqual(["N14", "DB_MONGO"]);
    expect(parseMermaidEdgeEndpoints("L_CACHE_REDIS_N0_2", ids)).toEqual(["CACHE_REDIS", "N0"]);
    expect(
      parseMermaidEdgeEndpoints("L_node_app_router_node_home_landing_0", ids),
    ).toEqual(["node_app_router", "node_home_landing"]);
    expect(parseMermaidEdgeEndpoints("L-USER-N0-0", ids)).toEqual(["USER", "N0"]);
    expect(parseMermaidEdgeEndpoints("L_UNKNOWN_N0_0", ids)).toBeNull();
  });

  it("computes centered auto-fit and cursor-pinned 2D zoom transforms for full-canvas diagrams", () => {
    // Wide 2800x700 GitDiagram inside a 1400x800 viewport fits cleanly and centers horizontally
    const fitted = computeFitTransform(1400, 800, 2800, 700);
    expect(fitted.zoom).toBeGreaterThanOrEqual(DIAGRAM_MIN_ZOOM);
    expect(fitted.zoom).toBeLessThan(0.6);
    expect(fitted.x).toBeGreaterThanOrEqual(48);
    expect(fitted.y).toBeGreaterThanOrEqual(76);

    // Zooming at cursor (600, 320) keeps the world point directly under the cursor pinned
    const start = { x: 100, y: 80, zoom: 1 };
    const anchorX = 600;
    const anchorY = 320;
    const worldXBefore = (anchorX - start.x) / start.zoom;
    const worldYBefore = (anchorY - start.y) / start.zoom;

    const zoomed = computeCursorZoomTransform(start, 2, anchorX, anchorY);
    expect(zoomed.zoom).toBe(2);
    expect((anchorX - zoomed.x) / zoomed.zoom).toBeCloseTo(worldXBefore, 2);
    expect((anchorY - zoomed.y) / zoomed.zoom).toBeCloseTo(worldYBefore, 2);

    // Clamps zoom safely within min/max bounds
    expect(computeCursorZoomTransform(start, 99, anchorX, anchorY).zoom).toBe(DIAGRAM_MAX_ZOOM);
    expect(computeCursorZoomTransform(start, 0.01, anchorX, anchorY).zoom).toBe(DIAGRAM_MIN_ZOOM);

    // Parses Mermaid root SVG viewBox dimensions reliably (never defaulting to 300x150)
    expect(
      parseSvgNaturalDimensions('<svg id="m1" viewBox="0 0 2005.7 2459.5" width="100%"></svg>'),
    ).toEqual({ w: 2006, h: 2460 });
    expect(
      parseSvgNaturalDimensions('<svg width="1600px" height="900px"></svg>'),
    ).toEqual({ w: 1600, h: 900 });
  });
});
