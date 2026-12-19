// Light/dark theme for every page. Loaded as a blocking same-origin script in
// <head>, so the page never flashes the wrong theme and the CSP needs neither
// 'unsafe-inline' nor another hash.
// Order: the visitor's saved choice, otherwise the system setting.
(() => {
  const KEY = '0node-theme';
  const root = document.documentElement;
  const system = matchMedia('(prefers-color-scheme: dark)');

  const saved = () => {
    try {
      const theme = localStorage.getItem(KEY);
      return theme === 'dark' || theme === 'light' ? theme : null;
    } catch {
      return null; // storage unavailable
    }
  };

  const apply = () => {
    const theme = saved() ?? (system.matches ? 'dark' : 'light');
    root.dataset.glass = theme;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = theme === 'dark' ? '#0a0a0b' : '#eef4fb';
    const toggle = document.getElementById('theme-btn');
    if (toggle) toggle.checked = theme === 'dark';
  };

  apply();
  system.addEventListener('change', apply);
  addEventListener('storage', apply); // another tab changed the theme
  addEventListener('pageshow', apply); // browsers restore form state on back/reload

  document.addEventListener('DOMContentLoaded', () => {
    apply();
    document.getElementById('theme-btn')?.addEventListener('change', (event) => {
      const theme = event.target.checked ? 'dark' : 'light';
      try {
        localStorage.setItem(KEY, theme);
      } catch { /* storage unavailable: the choice lasts until the page closes */ }
      root.dataset.glass = theme;
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.content = theme === 'dark' ? '#0a0a0b' : '#eef4fb';
    });
  });
})();
