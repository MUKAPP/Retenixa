// Apply the initial theme before CSS paints; embedded viewers follow the host.
(() => {
  const root = document.documentElement;
  const params = new URLSearchParams(location.search);
  const embedded = window.parent !== window && params.get('embedded') === '1';
  if (embedded) {
    root.dataset.embedded = 'true';
    const theme = params.get('theme');
    if (theme === 'light' || theme === 'dark') root.dataset.theme = theme;
    return;
  }
  try {
    const saved = localStorage.getItem('retenixa-theme');
    if (saved === 'light' || saved === 'dark') root.dataset.theme = saved;
  } catch {}
})();
