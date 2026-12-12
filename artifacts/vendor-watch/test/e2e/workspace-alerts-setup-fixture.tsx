import { useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import WorkspaceAlertsSetupGuide from "../../src/components/WorkspaceAlertsSetupGuide";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: false },
  },
});

const rootElement = document.getElementById("root");
if (!rootElement) {
  throw new Error("Workspace alerts setup fixture root element is missing");
}

function WorkspaceAlertsSetupFixture() {
  const [workspaceId, setWorkspaceId] = useState("workspace-a");

  return (
    <main>
      <h1>Administrator overview fixture</h1>
      <nav aria-label="Workspace selector">
        {["workspace-a", "workspace-b"].map((id) => (
          <button
            key={id}
            type="button"
            data-testid={`button-select-${id}`}
            aria-pressed={workspaceId === id}
            onClick={() => setWorkspaceId(id)}
          >
            {id}
          </button>
        ))}
      </nav>
      <WorkspaceAlertsSetupGuide key={workspaceId} workspaceId={workspaceId} />
    </main>
  );
}

createRoot(rootElement).render(
  <QueryClientProvider client={queryClient}>
    <WorkspaceAlertsSetupFixture />
  </QueryClientProvider>,
);
