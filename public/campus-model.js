import {
  ACESFilmicToneMapping, DirectionalLight, HemisphereLight, OrthographicCamera, PCFShadowMap,
  Scene, Vector3, WebGLRenderer
} from './vendor/three/three.module.min.js';
import { createCampus } from './campus-architecture.js';

const homeBearing = 0.37;
const homeElevation = 0.43;
const orbitRadius = 27;
const turnStep = Math.PI / 4;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

export function mountCampusModel(host, onUnavailable) {
  const canvas = document.createElement('canvas');
  canvas.setAttribute('aria-hidden', 'true');
  const context = canvas.getContext('webgl2', { alpha: true, antialias: true, powerPreference: 'low-power' });
  if (!context) throw new Error('WebGL 2 is unavailable');

  const renderer = new WebGLRenderer({ canvas, context, alpha: true });
  renderer.setClearColor(0x000000, 0);
  renderer.toneMapping = ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.16;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = PCFShadowMap;
  renderer.shadowMap.autoUpdate = false;
  renderer.shadowMap.needsUpdate = true;

  const model = createCampus();
  const scene = new Scene();
  const camera = new OrthographicCamera(-10, 10, 6, -6, 0.1, 90);
  const centre = new Vector3(0, 1.6, 0);
  scene.add(model.campus, new HemisphereLight('#faf0ff', '#685279', 2.12));
  const sun = new DirectionalLight('#fff0df', 3.05);
  sun.position.set(-9, 15, 8);
  sun.castShadow = true;
  sun.shadow.mapSize.set(1024, 1024);
  Object.assign(sun.shadow.camera, { left: -12, right: 12, top: 11, bottom: -11, near: 1, far: 40 });
  sun.shadow.camera.updateProjectionMatrix();
  sun.shadow.bias = -0.0004;
  sun.shadow.normalBias = 0.025;
  scene.add(sun);
  const rim = new DirectionalLight('#c5b3ff', 1.35);
  rim.position.set(7, 9, -9);
  scene.add(rim);

  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  const controls = host.querySelector('.campus-model-controls');
  let bearing = homeBearing;
  let elevation = homeElevation;
  let goal = bearing;
  let animation = 0;
  let drag;
  let aspect = 1;

  function draw() {
    const halfHeight = Math.max(6.15 + Math.max(0, elevation - homeElevation) * 4, 9.9 / aspect);
    camera.left = -halfHeight * aspect;
    camera.right = halfHeight * aspect;
    camera.top = halfHeight;
    camera.bottom = -halfHeight;
    camera.updateProjectionMatrix();
    const horizontal = Math.cos(elevation) * orbitRadius;
    camera.position.set(Math.sin(bearing) * horizontal, Math.sin(elevation) * orbitRadius + centre.y,
      Math.cos(bearing) * horizontal);
    camera.lookAt(centre);
    renderer.render(scene, camera);
  }

  function animate() {
    animation = 0;
    bearing = Math.abs(goal - bearing) < 0.003 ? goal : bearing + (goal - bearing) * 0.22;
    try {
      draw();
    } catch {
      onUnavailable();
      return;
    }
    if (bearing !== goal) queueFrame();
  }

  function queueFrame() {
    if (!animation) animation = requestAnimationFrame(animate);
  }

  function sizeCanvas() {
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!width || !height) return;
    aspect = width / height;
    renderer.setPixelRatio(Math.min(devicePixelRatio, width < 450 ? 1 : 1.5));
    renderer.setSize(width, height, false);
  }

  canvas.addEventListener('pointerdown', event => {
    if (event.button !== 0 || drag) return;
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY };
    canvas.setPointerCapture(event.pointerId);
    canvas.classList.add('dragging');
  }, options);
  canvas.addEventListener('pointermove', event => {
    if (event.pointerId !== drag?.id) return;
    goal += (drag.x - event.clientX) * 0.012;
    bearing = goal;
    if (event.pointerType !== 'touch') {
      elevation = clamp(elevation + (event.clientY - drag.y) * 0.007, 0.24, 0.84);
    }
    drag.x = event.clientX;
    drag.y = event.clientY;
    queueFrame();
  }, options);
  canvas.addEventListener('lostpointercapture', () => {
    drag = null;
    canvas.classList.remove('dragging');
  }, options);
  canvas.addEventListener('webglcontextlost', onUnavailable, options);
  controls.querySelector('[data-turn=left]').addEventListener('click', () => {
    goal -= turnStep;
    queueFrame();
  }, options);
  controls.querySelector('[data-turn=right]').addEventListener('click', () => {
    goal += turnStep;
    queueFrame();
  }, options);

  const resize = new ResizeObserver(() => {
    sizeCanvas();
    queueFrame();
  });
  function dispose() {
    listeners.abort();
    resize.disconnect();
    cancelAnimationFrame(animation);
    controls.hidden = true;
    host.removeAttribute('data-model');
    model.dispose();
    sun.shadow.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
    canvas.remove();
  }

  try {
    host.prepend(canvas);
    sizeCanvas();
    draw();
    host.dataset.model = 'live';
    controls.hidden = false;
    resize.observe(host);
    return dispose;
  } catch (error) {
    dispose();
    throw error;
  }
}
