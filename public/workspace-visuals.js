const svgNamespace = 'http://www.w3.org/2000/svg';

export function icon(name) {
  const svg = document.createElementNS(svgNamespace, 'svg');
  const use = document.createElementNS(svgNamespace, 'use');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  use.setAttribute('href', '/icons.svg#' + name);
  svg.append(use);
  return svg;
}

function connectScene(scene) {
  const lifecycle = new AbortController();
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  let visible = false;
  let loading = false;
  let failed = false;
  let dispose;

  function unload() {
    dispose?.();
    dispose = undefined;
  }

  function unavailable() {
    failed = true;
    unload();
  }

  const hasRoom = () => scene.clientWidth >= 220 && scene.clientHeight >= 130;
  const canRender = () => visible && !motion.matches && !failed && !lifecycle.signal.aborted && hasRoom();

  async function update() {
    if (motion.matches || !hasRoom()) unload();
    if (loading || dispose || !canRender()) return;
    loading = true;
    try {
      const { mountCampusModel } = await import('./campus-model.js');
      if (canRender()) dispose = mountCampusModel(scene, unavailable);
    } catch {
      unavailable();
    } finally {
      loading = false;
    }
  }

  const intersection = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    void update();
  });
  const resize = new ResizeObserver(() => void update());
  intersection.observe(scene);
  resize.observe(scene);
  motion.addEventListener('change', update, { signal: lifecycle.signal });
  return () => {
    lifecycle.abort();
    intersection.disconnect();
    resize.disconnect();
    unload();
  };
}

export function campusScene() {
  if (!customElements.get('campus-preview')) {
    customElements.define('campus-preview', class extends HTMLElement {
      #disconnect;
      connectedCallback() { this.#disconnect = connectScene(this); }
      disconnectedCallback() { this.#disconnect?.(); }
    });
  }
  return document.querySelector('#campus-scene').content.firstElementChild.cloneNode(true);
}
