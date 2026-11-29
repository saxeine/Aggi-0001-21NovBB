import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import Toaster from './components/Toaster';
import { installNonBlockingAlert } from './services/notify';
import { LanguageProvider } from './contexts/LanguageContext';

// Global error handling to swallow harmless websocket/HMR connection exceptions inside iframe
if (typeof window !== 'undefined') {
  const isWebsocketError = (err: any) => {
    if (!err) return false;
    const msg = err.message || String(err);
    return msg.includes('WebSocket') || msg.includes('websocket') || msg.includes('HMR') || msg.includes('ws://') || msg.includes('wss://');
  };

  window.addEventListener('unhandledrejection', (event) => {
    if (isWebsocketError(event.reason)) {
      event.preventDefault();
      event.stopPropagation();
    }
  });

  window.addEventListener('error', (event) => {
    if (isWebsocketError(event.error) || isWebsocketError(event.message)) {
      event.preventDefault();
      event.stopPropagation();
    }
  });
}

// Replace blocking window.alert() with the toast bus before any component runs.
installNonBlockingAlert();

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error("Could not find root element to mount to");
}

const root = ReactDOM.createRoot(rootElement);
root.render(
  <React.StrictMode>
    <LanguageProvider>
      <App />
      <Toaster />
    </LanguageProvider>
  </React.StrictMode>
);