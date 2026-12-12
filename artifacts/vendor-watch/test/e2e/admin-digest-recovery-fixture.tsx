import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { Route, Router, Switch } from "wouter";
import AdminConsole from "../../src/components/admin/AdminConsole";
import HelpCenterPage from "../../src/components/HelpCenterPage";
import "../../src/index.css";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: false },
    mutations: { retry: false },
  },
});

const rootElement = document.getElementById("root");
if (!rootElement) {
  throw new Error("Admin digest recovery fixture root element is missing");
}

createRoot(rootElement).render(
  <QueryClientProvider client={queryClient}>
    <Router>
      <Switch>
        <Route path="/app/admin/:tab" component={AdminConsole} />
        <Route path="/app/help" component={HelpCenterPage} />
      </Switch>
    </Router>
  </QueryClientProvider>,
);
