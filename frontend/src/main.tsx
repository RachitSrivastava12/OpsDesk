import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { SessionProvider } from './lib/session.tsx';
import { applyStoredTheme } from './lib/theme.ts';
import { ToastProvider } from './lib/ui.tsx';
import { ErrorBoundary } from './lib/ErrorBoundary.tsx';
import './styles.css';

applyStoredTheme();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <SessionProvider>
      <ToastProvider>
        <ErrorBoundary scope="app">
          <App />
        </ErrorBoundary>
      </ToastProvider>
    </SessionProvider>
  </StrictMode>,
);
