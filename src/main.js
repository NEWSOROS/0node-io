import { Buffer } from 'buffer';
window.Buffer = Buffer;

import { initNavigation } from './modules/navigation.js';
import { initStaking } from './modules/staking.js';
import { initValidatorStats } from './modules/validator.js';

initNavigation();
initStaking();
initValidatorStats();
registerServiceWorker();

function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch(err => {
        console.warn('SW registration failed:', err);
      });
    });
  }
}
