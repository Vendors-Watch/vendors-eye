import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import SlackIntegrationPage from "../../src/components/SlackIntegrationPage";
import { setCurrentClerkIdentity, setCurrentWorkspaceId } from "../../src/lib/mutation-identity";

const rootElement = document.getElementById("root");
if (!rootElement) throw new Error("Slack settings fixture root element is missing");

setCurrentClerkIdentity("fixture-admin");
setCurrentWorkspaceId("workspace-a");

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: false },
  },
});

createRoot(rootElement).render(
  <QueryClientProvider client={queryClient}>
    <SlackIntegrationPage />
  </QueryClientProvider>,
);
