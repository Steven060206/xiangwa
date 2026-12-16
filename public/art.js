// Original ink drawings. Only the printed tile id determines the furniture.
const furniture = {
  hall: 'M31 7h38v11H31z M35 9v7h30V9z M46 11h8 M73 8h18v35H73z M77 13h10v23H77z M80 39h4 M9 66h14v23H9z M12 69h8v17h-8z M78 62h12v27H78z M81 67h6v16h-6z M29 33h41v46H29z M32 36h35v40H32z M31 43h-2m3 4h-3m3 4h-3m3 4h-3m3 4h-3m3 4h-3',
  study: 'M5 5h21v49H5z M9 8v42M16 8v42M21 8v42M5 13h21M5 36h21M5 42h21M5 47h21 M73 40v9 M69 64h26v31H69z M71 66h21v8H71z M71 78h22v15H71z M71 82h22M5 69h29v25H5z M12 69v25M27 69v25M18 75v11M22 75v11 M42 76h18v13H42z M45 78h12v9H45z',
  bathroom: 'M7 65Q7 60 13 60H37Q42 60 42 66V87Q42 93 36 93H13Q7 93 7 86Z M11 69Q11 65 16 65H33Q38 65 38 70V83Q38 89 33 89H16Q11 89 11 83Z M34 74v6 M69 65h25v28H69z M71 68h21v4H71z M75 83a7 7 0 1 0 14 0a7 7 0 1 0 -14 0 M7 6h18v6H7z M9 12q-2 16 7 16t7-16 M75 5h18v26H75z M79 10q-4 16 5 16t5-16z',
  dining: 'M33 19Q23 19 23 32V62Q23 76 36 76H64Q77 76 77 62V32Q77 19 65 19Z M35 22Q27 22 27 34V61Q27 72 37 72H63Q73 72 73 61V34Q73 22 64 22Z M34 15V9h12v6z M54 15V9h12v6z M18 34H11V23h7z M18 62H11V51h7z M82 34h7V23h-7z M82 62h7V51h-7z M37 80v7h10v-7zM55 80v7h10v-7z M6 76h23v18H6zM10 80h15v11H10z',
  upstairs: 'M56 5h37v22H56zM59 7h23v18H59z M77 7v18 M90 9v14h-6V9z M9 6h16v20H9z M14 9v15M18 9v15M21 9v15 M72 69l9-5 9 5v20l-9 5-9-5z M81 65v26 M9 70h13v22H9z M12 74h7v14h-7z M33 39h30v32H33z M35 41h26v28H35z',
  basement: 'M5 18a13 13 0 1 0 26 0a13 13 0 1 0-26 0 M8 18a10 10 0 1 0 20 0a10 10 0 1 0-20 0 M33 8l16 2-2 15-16-2z M33 8l14 17M31 23l18-13 M63 9h30v24H63z M68 9v24M87 9v24M72 9V6h10v3 M6 66h29v27H6z M6 66l29 27M6 93l29-27 M40 77h17v15H40zM40 77l17 15M40 92l17-15 M69 42h21v15H69zM73 42v15M85 42v15',
  children: 'M5 6h29v26H5z M9 8v22M29 8v22M17 10v18M21 10v18 M64 10h28v20H64z M69 10v20 M87 10v20 M7 56h26v38H7z M10 59h20v22H10z M10 76h20M12 84h16v7H12z M52 78l6-6 6 6-6 6zM65 82h7v7h-7z M76 61a8 8 0 1 0 16 0a8 8 0 1 0-16 0 M84 53v16 M76 61h16 M34 42Q50 25 66 42M34 60Q50 77 66 60',
  storage: 'M6 37h15v36H6z M9 41h9v12H9zM9 54h9v12H9z M6 73h53v21H6zM11 77h43v13H11z M37 73v21 M73 69h21v24H73z M76 72h15v17H76zM77 76v7 M72 35h22v25H72zM72 35l22 25 M72 60l22-25 M27 6h17v17H27zM27 6l17 17M44 6L27 23',
  living: 'M17 13Q17 8 23 8H77Q83 8 83 13V32H17Z M23 15h54v15H23zM41 15v15M59 15v15M17 17h6M77 17h6 M24 39h52v31H24z M27 42h46v25H27z M7 81a12 12 0 1 0 24 0a12 12 0 1 0-24 0 M13 81a6 6 0 1 0 12 0a6 6 0 1 0-12 0 M68 72h26v22H68z M71 82a8 8 0 1 0 16 0a8 8 0 1 0-16 0M90 75v11l-4 3',
};

const drawings = {
  walkie_talkie: 'M8 9V2h2v7M6 9h19v20H6z M9 12h13v6H9z M10 21h8m-8 3h8m-8 3h8 M19 9V6h4v3 M22 22v3 M14 3q4 1 4 4',
  spirit_pen: 'M7 25l3-7L23 3l5 4-14 15z M10 18l4 4 M21 6l4 4 M6 26l-2 2q4-2 7 0t10-1 M17 16l5-6',
  ventriloquist_doll: 'M8 13Q5 2 16 2T24 13 M10 8q-2 9 6 10 7-1 6-10 M9 10q6 0 7-5 4 5 7 4 M13 12h.2 M19 12h.2 M14 15h4 M12 17L6 27q10 5 20 0l-6-10 M13 19l3 3 3-3M9 20l-6 4m20-4 6 4',
  stethoscope: 'M9 4H5v7q0 7 6 7t6-7V4h-4 M4 10q7 4 14 0 M11 18v4q0 7 7 7t7-7v-4 M21 14a4 4 0 1 0 8 0a4 4 0 1 0-8 0 M24 14h2',
  nightmare_letter: 'M3 10h26v17H3z M3 10l11 8m15-8-11 8 M3 27l9-9m17 9-9-9 M13 18a3 3 0 1 0 6 0a3 3 0 1 0-6 0 M7 10l9-7 9 7',
  shrine_bell: 'M13 8Q10 3 16 3t3 5 M7 19c3-2 0-11 9-11s6 9 9 11l2 3H5Z M9 16h14 M13 23a3 3 0 0 0 6 0 M16 26v4 M5 8l-2-2 M27 8l2-2',
  relic_ring: 'M6 19a10 10 0 1 0 20 0a10 10 0 1 0-20 0 M9 19a7 7 0 1 0 14 0a7 7 0 1 0-14 0 M10 7l3-4h6l3 4-6 6z M10 7h12 M16 3v9',
  smartphone: 'M10 2h12q3 0 3 3v22q0 3-3 3H10q-3 0-3-3V5q0-3 3-3Z M7 7h18M7 24h18M14 5h4m-3 22h2 M10 17l4-5m-2 8 7-9',
  suitcase: 'M4 10h24v17H4z M11 10V6h10v4 M9 10v17M23 10v17M4 16h24M14 15v4h4v-4z M6 27v2m20-2v2',
  dowsing_rod: 'M4 6l10 13v10h4V19L28 6l-2-2-10 12L6 4z M4 17q2 6 7 7m17-7q-2 6-7 7 M13 6l3-4 3 4-3 4z',
  deduction: 'M4 13a9 9 0 1 0 18 0a9 9 0 1 0-18 0 M19 20l8 9 3-3-9-8 M8 14l3 3 6-7',
  night_vision: 'M3 20a6 6 0 1 0 12 0a6 6 0 1 0-12 0 M17 20a6 6 0 1 0 12 0a6 6 0 1 0-12 0 M4 17L8 7h5l2 11 M28 17L24 7h-5l-2 11 M14 12h4 M14 17h4 M6 20l2-2m12 2 2-2',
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

export function furnish(id) {
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('class', 'furniture');
  path.setAttribute('d', furniture[id]);
  path.setAttribute('aria-hidden', 'true');
  return path;
}

export function emblem(id) {
  return drawing(drawings[id] || drawings.inventory, 'ink-icon', '0 0 32 32');
}

export function illustrateCard(details, id) {
  const summary = details.querySelector('summary');
  const stamp = document.createElement('span');
  stamp.className = 'item-stamp';
  stamp.append(emblem(id));
  summary.prepend(stamp);
}
