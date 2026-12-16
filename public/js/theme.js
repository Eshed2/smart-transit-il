// Light / dark mode. Default follows the system setting; the header switch stores an explicit choice.
// The same logic runs inline in <head> of index.html (before CSS) so the page never flashes the wrong theme.
const KEY = 'stil-theme';
const META = { light: '#0a5cff', dark: '#163a8a' };
const mq = window.matchMedia('(prefers-color-scheme: dark)');

const stored = () => {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' ? v : null;
  } catch {
    return null;
  }
};
export const currentTheme = () => stored() || (mq.matches ? 'dark' : 'light');

function apply(theme, btn) {
  const root = document.documentElement;
  if (stored()) root.dataset.theme = theme;
  else delete root.dataset.theme; // no choice yet: let CSS follow the system
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', META[theme]);
  if (btn) {
    const dark = theme === 'dark';
    btn.setAttribute('aria-checked', String(dark));
    btn.title = dark ? 'עבור למצב בהיר' : 'עבור למצב כהה';
  }
}

export function initTheme(btn) {
  apply(currentTheme(), btn);
  btn?.addEventListener('click', () => {
    const next = currentTheme() === 'dark' ? 'light' : 'dark';
    try {
      localStorage.setItem(KEY, next);
    } catch {
      /* private mode: the choice just won't persist */
    }
    apply(next, btn);
  });
  // follow live system changes until the user picks a theme themselves
  mq.addEventListener?.('change', () => {
    if (!stored()) apply(currentTheme(), btn);
  });
}
