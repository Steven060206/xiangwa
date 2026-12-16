import { getLogicalRoomId } from '/shared/maps.mjs';
import { emblem } from './art.js';

const $ = id => document.getElementById(id);
const board = $('tile-board');
const viewport = $('board-viewport');
const setup = $('setup-view');

export function selectCategory(preferred) {
  const links = [...document.querySelectorAll('.action-category-nav a')];
  const current = links.find(link => link.hash === '#action-' + preferred) || links[0];
  for (const link of links) {
    const group = $(link.hash.slice(1));
    if (group) group.hidden = link !== current;
    link.setAttribute('aria-controls', link.hash.slice(1));
    link.setAttribute('aria-current', link === current ? 'true' : 'false');
  }
  return current?.hash.slice(8) || '';
}

// Only mark choices that the existing controls already offer this seat.
export function markTargets(category, browsing) {
  const rooms = new Set();
  const corners = new Set();
  const options = (id, targets) => {
    const select = $(id);
    if (!select) return;
    for (const option of select.options) if (option.value && !option.disabled) targets.add(option.value);
  };
  if (!browsing) {
    if (category === 'move') {
      for (const el of document.querySelectorAll('#action-move [data-room-id]')) rooms.add(el.dataset.roomId);
    } else if (category === 'peek') {
      for (const el of document.querySelectorAll('#action-peek [data-corner-id]')) corners.add(el.dataset.cornerId);
    } else if (category === 'weapon') options('weapon-corner-select', corners);
    for (const id of ['initial-room-select', 'hiding-room-select', 'ghost-hiding-room-select']) options(id, rooms);
    for (const id of ['remains-select', 'initial-hiding-select', 'hiding-select', 'ghost-hiding-select', 'forced-peek-target']) options(id, corners);
  }
  const tiles = [...board.querySelectorAll('.placed-tile')];
  const origin = category === 'move' && board.querySelector('.self-player')?.closest('.placed-tile');
  for (const tile of tiles) {
    const room = tile.querySelector('.room-shape').dataset.roomId;
    const eligible = rooms.has(getLogicalRoomId(room));
    let hasCorner = false;
    for (const mark of tile.querySelectorAll('.corner-location')) {
      const enabled = corners.has(mark.dataset.cornerId);
      mark.classList.toggle('available-corner', enabled);
      hasCorner ||= enabled;
    }
    tile.classList.toggle('available-room', eligible);
    tile.classList.toggle('muted-room', !!corners.size && !hasCorner);
    for (const door of tile.querySelectorAll('[data-door]')) door.classList.remove('route-door');
  }
  if (!origin || !rooms.size) return;
  const offsets = [[0,-1],[1,0],[0,1],[-1,0]];
  for (const tile of tiles.filter(cell => cell.classList.contains('available-room'))) {
    const direction = offsets.findIndex(([x, y]) => tile.dataset.x - origin.dataset.x === x && tile.dataset.y - origin.dataset.y === y);
    if (direction === -1) continue;
    const a = origin.querySelector('[data-door="' + direction + '"]');
    const b = tile.querySelector('[data-door="' + (direction + 2) % 4 + '"]');
    if (a && b) { a.classList.add('route-door'); b.classList.add('route-door'); }
  }
}

function zoomTo(size, x, y) {
  const cell = board.querySelector('.board-cell');
  if (!cell) return;
  const old = board.getBoundingClientRect();
  const u = (x - old.left) / old.width;
  const v = (y - old.top) / old.height;
  board.style.setProperty('--tile-size', Math.max(64, Math.min(290, size)) + 'px');
  const next = board.getBoundingClientRect();
  viewport.scrollBy(next.left + next.width * u - x, next.top + next.height * v - y);
}

function enableZoom() {
  const controls = document.createElement('div');
  controls.className = 'zoom-controls';
  const size = () => board.querySelector('.board-cell')?.getBoundingClientRect().width || 0;
  for (const [label, symbol, factor] of [['缩小地图', '−', .8], ['放大地图', '＋', 1.25]]) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.uiControl = '';
    button.textContent = symbol;
    button.setAttribute('aria-label', label);
    button.addEventListener('click', () => {
      const r = viewport.getBoundingClientRect();
      zoomTo(size() * factor, r.left + r.width / 2, r.top + r.height / 2);
    });
    controls.append(button);
  }
  $('fit-map').after(controls);
  // Single-finger panning stays native. Only a two-finger gesture inside the board zooms it.
  let pinch;
  const distance = (a, b) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
  viewport.addEventListener('touchstart', event => {
    if (event.touches.length === 2) pinch = { size: size(), distance: distance(...event.touches) };
  }, { passive: true });
  viewport.addEventListener('touchmove', event => {
    if (!pinch?.distance || event.touches.length !== 2 || !event.cancelable) return;
    event.preventDefault();
    const [a, b] = event.touches;
    zoomTo(pinch.size * distance(a, b) / pinch.distance, (a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2);
  }, { passive: false });
  const end = () => { pinch = null; };
  viewport.addEventListener('touchend', end);
  viewport.addEventListener('touchcancel', end);
}

export function setSheet(mode = 'auto') {
  setup.dataset.sheet = mode;
  const handle = $('sheet-handle');
  handle.setAttribute('aria-expanded', String(mode === 'large'));
  handle.setAttribute('aria-label', mode === 'large' ? '收起操作面板' : '展开操作面板');
}

function enableSheet() {
  const handle = $('sheet-handle');
  let start;
  handle.addEventListener('pointerdown', event => {
    start = event.clientY;
    handle.setPointerCapture(event.pointerId);
  });
  handle.addEventListener('pointercancel', () => { start = null; });
  handle.addEventListener('pointerup', event => {
    if (start === null) return;
    const diff = event.clientY - start;
    if (Math.abs(diff) > 16) setSheet(diff < 0 ? 'large' : 'small');
  });
  handle.addEventListener('click', event => {
    if (!event.detail || start !== null && Math.abs(event.clientY - start) <= 16) {
      setSheet(setup.dataset.sheet === 'large' ? 'auto' : 'large');
    }
    start = null;
  });
  handle.addEventListener('keydown', event => {
    if (['ArrowUp', 'ArrowDown', 'Escape'].includes(event.key)) {
      event.preventDefault();
      setSheet(({ ArrowUp: 'large', ArrowDown: 'small' })[event.key]);
    }
  });
}

// The drag image is decorative. A drop delegates to the same legal preview as a tap.
export function initTable(canDrag) {
  for (const tab of document.querySelectorAll('#game-navigation button')) tab.prepend(emblem(tab.dataset.view));
  enableZoom();
  enableSheet();
  let drag;
  function stop() {
    drag?.clone?.remove();
    drag?.over?.classList.remove('snap-target');
    drag = null;
  }
  function start(event) {
    if (!event.isPrimary || event.button || !canDrag()) return;
    const origin = event.target.closest('#drawn-preview, .legal-position.selected');
    if (!origin?.querySelector('svg')) return;
    drag = { origin, x: event.clientX, y: event.clientY, id: event.pointerId, cell: board.querySelector('.legal-position.selected') };
  }
  $('drawn-preview').addEventListener('pointerdown', start);
  board.addEventListener('pointerdown', start);
  document.addEventListener('pointermove', event => {
    if (!drag || drag.id !== event.pointerId) return;
    if (!canDrag() || !drag.cell?.isConnected) return stop();
    const x = event.clientX, y = event.clientY;
    if (!drag.clone) {
      if (Math.hypot(x - drag.x, y - drag.y) < 6) return;
      drag.origin.setPointerCapture(event.pointerId);
      drag.clone = drag.cell.querySelector('svg').cloneNode(true);
      drag.clone.setAttribute('aria-hidden', 'true');
      drag.clone.setAttribute('inert', '');
      drag.clone.classList.add('drag-image');
      document.body.append(drag.clone);
    }
    drag.over?.classList.remove('snap-target');
    drag.over = document.elementFromPoint(x, y)?.closest('.legal-position');
    const rect = drag.over?.getBoundingClientRect();
    const side = drag.cell.getBoundingClientRect().width;
    Object.assign(drag.clone.style, { width: side + 'px', height: side + 'px',
      left: (rect?.left ?? x - side / 2) + 'px', top: (rect?.top ?? y - side / 2) + 'px' });
    drag.over?.classList.add('snap-target');
  });
  document.addEventListener('pointerup', event => {
    if (!drag || drag.id !== event.pointerId) return;
    const target = drag.clone && document.elementFromPoint(event.clientX, event.clientY)?.closest('.legal-position');
    const valid = canDrag() && drag.cell?.isConnected && target && board.contains(target);
    stop();
    if (valid) target.click();
  });
  document.addEventListener('pointercancel', stop);
  window.addEventListener('blur', stop);
  return stop;
}
