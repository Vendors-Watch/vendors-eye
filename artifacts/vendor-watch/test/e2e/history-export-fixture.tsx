import { useState } from "react";
import { keepPreviousData, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import ChangeImpactPanel from "../../src/components/ChangeImpactPanel";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: false },
  },
});
for (const changeId of [42, 84]) {
  queryClient.setQueryDefaults([`/api/changes/${changeId}/impact/history`], {
    placeholderData: keepPreviousData,
  });
}

const rootElement = document.getElementById("root");
if (!rootElement) {
  throw new Error("History export fixture root element is missing");
}

function HistoryExportFixture() {
  const [changeId, setChangeId] = useState(42);

  return (
    <>
      <nav aria-label="Assessment fixture">
        {[42, 84].map((id) => (
          <button
            key={id}
            type="button"
            data-testid={`button-history-assessment-${id}`}
            aria-pressed={changeId === id}
            onClick={() => setChangeId(id)}
          >
            Assessment {id}
          </button>
        ))}
        <button
          type="button"
          data-testid="button-refresh-impact-history-fixture"
          onClick={() => {
            void queryClient.invalidateQueries({
              queryKey: [`/api/changes/${changeId}/impact/history`],
            });
          }}
        >
          Refresh history
        </button>
      </nav>
      <ChangeImpactPanel changeId={changeId} />
    </>
  );
}

createRoot(rootElement).render(
  <QueryClientProvider client={queryClient}>
    <HistoryExportFixture />
  </QueryClientProvider>,
);