import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { getCurrentDictionary } from './i18n';
import { installPreloadErrorHandler } from './lib/preloadError';
import { applyStandaloneViewport } from './lib/standalone';
import { applyTheme, storedTheme } from './lib/theme';
import './styles.css';

installPreloadErrorHandler();
applyTheme(storedTheme());
applyStandaloneViewport();
const root = document.getElementById('root');
if (root === null) throw new Error(getCurrentDictionary().shell.rootMissing);
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
