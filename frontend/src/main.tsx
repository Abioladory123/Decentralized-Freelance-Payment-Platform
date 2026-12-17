import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./styles.css";
import { initSentry } from "./lib/monitoring";
import { initWebVitals } from "./lib/webVitals";

// Initialize Sentry error reporting if VITE_SENTRY_DSN is configured (issue #308).
initSentry();
// Start sampled, privacy-safe Web Vitals reporting (issue #560).
initWebVitals();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
