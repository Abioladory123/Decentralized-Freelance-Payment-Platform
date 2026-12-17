/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_URL?: string;
  readonly VITE_SENTRY_DSN?: string;
  readonly VITE_WEB_VITALS_ENDPOINT?: string;
  readonly VITE_WEB_VITALS_ENABLED?: string;
  readonly VITE_WEB_VITALS_SAMPLE_RATE?: string;
  readonly VITE_API_TIMING_ENDPOINT?: string;
  readonly VITE_API_TIMING_SAMPLE_RATE?: string;
}
