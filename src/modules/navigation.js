// Phone menu. Smooth scrolling and the offset under the fixed bar are CSS
// (scroll-behavior, scroll-padding-top in style.css).
export function initNavigation() {
  const button = document.getElementById('hamburger');
  const links = document.getElementById('nav-links');
  if (!button || !links) return;

  const isOpen = () => links.classList.contains('open');
  const setOpen = (open) => {
    links.classList.toggle('open', open);
    button.setAttribute('aria-expanded', String(open));
  };

  button.addEventListener('click', () => setOpen(!isOpen()));
  links.addEventListener('click', (event) => {
    if (event.target.closest('a')) setOpen(false);
  });
  document.addEventListener('click', (event) => {
    if (isOpen() && !event.target.closest('#navbar')) setOpen(false);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !isOpen()) return;
    setOpen(false);
    button.focus();
  });
}
