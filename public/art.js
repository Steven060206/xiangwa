const drawings = {
  amulet: 'M9 8l7-6 7 6v18H9Z M12 11h8v10h-8zM16 26v4m-3-4-1 3m7-3 1 3 M14 5l4 4m0-4-4 4',
  key: 'M5 11a7 7 0 1 0 14 0a7 7 0 1 0-14 0 M16 17l11 11m-2-2 3-3m-7-1 3-3 M9 10h3',
  password: 'M6 3h20v26H6zM10 8h12M10 13h5 M19 13h3 M10 18h12 M10 23h6',
  power: 'M2 16Q16-3 30 16 16 35 2 16Z M10 16a6 6 0 1 0 12 0a6 6 0 1 0-12 0 M16 12v8 M16 2v3M16 27v3',
  action: 'M4 26L16 4l12 22-12-5z M16 4v17',
  map: 'M3 7l8-3 10 4 8-3v20l-8 3-10-4-8 3zM11 4v20M21 8v20',
  inventory: 'M4 11h24v16H4zM4 16h24M11 11V6h10v5 M14 15v4h4v-4z',
  public: 'M16 8Q9 4 3 6v20q6-2 13 2 7-4 13-2V6q-6-2-13 2zM16 8v20M7 12l5 1M20 13l5-1',
  chat: 'M3 6h26v17H15l-7 5v-5H3Z M9 14h1m5 0h1m5 0h1',
  move: 'M4 16h24m-9-9 9 9-9 9',
  peek: 'M2 16Q16-3 30 16 16 35 2 16Z M11 16a5 5 0 1 0 10 0a5 5 0 1 0-10 0',
  weapon: 'M16 3l11 5v7q0 10-11 14Q5 25 5 15V8Z M12 16l3 3 6-7',
};

function drawing(path, name, viewBox) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', name);
  svg.setAttribute('viewBox', viewBox);
  svg.setAttribute('aria-hidden', 'true');
  const ink = document.createElementNS(ns, 'path');
  ink.setAttribute('d', path);
  svg.append(ink);
  return svg;
}

// Only board ID and rotation affect the artwork. Rules, doors and labels are separate SVG layers.
const roomIndex = ['hall', 'study', 'bathroom', 'dining', 'upstairs', 'basement', 'children', 'storage', 'living'];
const atlas = () => document.documentElement.dataset.art === 'noir' ? '/manor.webp' : '/playrooms.webp';
export function furnish(id) {
  const cell = roomIndex.indexOf(id);
  const image = document.createElementNS('http://www.w3.org/2000/svg', 'image');
  for (const [name, value] of Object.entries({
    class: 'furniture', href: atlas(), x: -100 * (cell % 3), y: -100 * Math.floor(cell / 3),
    width: 300, height: 300, preserveAspectRatio: 'none', 'clip-path': 'url(#room-art-clip)', 'aria-hidden': 'true',
  })) image.setAttribute(name, value);
  return image;
}

export function paintPortrait(element, player) {
  if (!player) { delete element.dataset.face; return; }
  element.dataset.face = player.role === 'hako' ? 0 : player.seat + 1;
}

export function initArt() {
  const root = document.documentElement;
  const menu = document.querySelector('.art-choice').cloneNode(true);
  document.getElementById('room-art').append(menu);
  const controls = document.querySelectorAll('[data-art-choice]');
  const update = choice => {
    root.dataset.art = choice;
    for (const button of controls) button.setAttribute('aria-pressed', String(button.dataset.artChoice === choice));
    document.querySelector('meta[name="theme-color"]').content = choice === 'noir' ? '#10191c' : '#171c3b';
    for (const image of document.querySelectorAll('image.furniture')) image.setAttribute('href', atlas());
  };
  for (const button of controls) button.addEventListener('click', () => {
    update(button.dataset.artChoice);
    try { localStorage.setItem('hako.table.art', root.dataset.art); } catch { /* Session only. */ }
  });
  update(root.dataset.art);
}

export function emblem(id) {
  const ink = drawing(drawings[id] || drawings.inventory, 'ink-icon', '0 0 32 32');
  if (!['action', 'map', 'inventory', 'public', 'chat', 'move', 'peek', 'weapon', 'key', 'power'].includes(id)) return ink;
  const icon = document.createElement('span');
  icon.className = 'charm ' + id;
  icon.setAttribute('aria-hidden', 'true');
  icon.append(ink);
  return icon;
}

// Both 4 × 3 inventory atlases use the same cell for a skill, independent of deal order.
const equipment = [
  'walkie_talkie', 'spirit_pen', 'ventriloquist_doll', 'stethoscope',
  'nightmare_letter', 'shrine_bell', 'relic_ring', 'smartphone',
  'suitcase', 'dowsing_rod', 'deduction', 'night_vision',
];

export function illustrateCard(details, id) {
  const summary = details.querySelector('summary');
  const stamp = document.createElement('span');
  stamp.className = 'item-stamp';
  stamp.setAttribute('aria-hidden', 'true');
  const cell = equipment.indexOf(id);
  if (cell < 0) stamp.append(emblem(id));
  else {
    stamp.classList.add('equipment');
    stamp.style.backgroundPosition = (cell % 4) * 100 / 3 + '% ' + Math.floor(cell / 4) * 50 + '%';
  }
  summary.prepend(stamp);
}
