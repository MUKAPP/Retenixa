// Apply the initial theme and layout state before CSS paints; embedded viewers follow the host.
(() => {
  const root = document.documentElement;
  const params = new URLSearchParams(location.search);
  const embedded = window.parent !== window && params.get('embedded') === '1';
  if (embedded) {
    root.dataset.embedded = 'true';
    const theme = params.get('theme');
    if (theme === 'light' || theme === 'dark') root.dataset.theme = theme;
  } else {
    try {
      const saved = localStorage.getItem('retenixa-theme');
      if (saved === 'light' || saved === 'dark') root.dataset.theme = saved;
    } catch {}
  }
  try {
    if (localStorage.getItem('retenixa-sidebar') === 'collapsed') {
      root.dataset.sidebar = 'collapsed';
    }
    const savedWidth = Number(localStorage.getItem('retenixa-list-width'));
    if (Number.isFinite(savedWidth) && savedWidth >= 240 && savedWidth <= 640) {
      root.style.setProperty('--list-width', `${Math.round(savedWidth)}px`);
    }
  } catch {}
})();
