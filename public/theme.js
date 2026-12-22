// Apply the saved palette before the stylesheets paint, including on sign-in pages.
(() => {
  const key = 'yolo-auto-community.theme';
  const root = document.documentElement;
  let toggle;

  function apply(value) {
    const light = value === 'light';
    root.dataset.theme = light ? 'light' : 'dark';
    if (!toggle) return;
    const label = light ? 'Switch to dark mode' : 'Switch to light mode';
    toggle.title = label;
    toggle.setAttribute('aria-label', label);
    toggle.querySelector('use').setAttribute('href', light ? '#moon' : '#sun');
  }

  try {
    apply(localStorage.getItem(key));
  } catch {
    // Storage may be disabled. The page still supports switching modes.
  }
  window.addEventListener('storage', event => {
    if (event.key === key || event.key === null) apply(event.newValue);
  });
  document.addEventListener('DOMContentLoaded', () => {
    toggle = document.getElementById('theme-toggle');
    apply(root.dataset.theme);
    toggle.addEventListener('click', () => {
      apply(root.dataset.theme === 'dark' ? 'light' : 'dark');
      try {
        localStorage.setItem(key, root.dataset.theme);
      } catch {
        // Keep the choice for this page when storage is unavailable.
      }
    });
  });
})();
