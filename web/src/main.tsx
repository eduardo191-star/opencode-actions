import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom"

import "./styles.css"
import { Shell } from "./Shell"
import { ApiError } from "./client"
import { ConfigView } from "./views/Config"
import { LaunchView } from "./views/Launch"
import { RunView } from "./views/Run"
import { OverviewView, RunsView } from "./views/Runs"

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // A 401 is not worth retrying: the session is gone and the answer will not
      // change until the person signs in. Anything else gets one retry, which
      // covers a cold Worker or a transient GitHub 502.
      retry: (count, error) => !(error instanceof ApiError && error.status === 401) && count < 1,
      refetchOnWindowFocus: false,
    },
  },
})

const root = document.getElementById("root")
if (!root) throw new Error("the index.html is missing #root")

createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <Routes>
          <Route element={<Shell />}>
            <Route index element={<OverviewView />} />
            <Route path="runs" element={<RunsView />} />
            <Route path="runs/:id" element={<RunView />} />
            <Route path="r/:owner/:name" element={<RunsView />} />
            <Route path="launch" element={<LaunchView />} />
            <Route path="config" element={<ConfigView />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Route>
        </Routes>
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
)
