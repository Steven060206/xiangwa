const $ = id => document.getElementById(id);
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const motion = $('motion-enabled');
const sound = $('sound-enabled');
let audio;

function cue(notes) {
  if (!sound.checked || !audio || audio.state !== 'running' || document.hidden) return;
  for (const [index, frequency] of notes.entries()) {
    const oscillator = audio.createOscillator(), gain = audio.createGain();
    const t = audio.currentTime + index * .085;
    oscillator.type = 'sine';
    oscillator.frequency.setValueAtTime(frequency, t);
    gain.gain.setValueAtTime(0, t);
    gain.gain.linearRampToValueAtTime(.055, t + .009);
    gain.gain.exponentialRampToValueAtTime(.0001, t + .24);
    oscillator.connect(gain).connect(audio.destination);
    oscillator.start(t);
    oscillator.stop(t + .25);
  }
}

export function initMotion() {
  const refresh = () => {
    motion.disabled = reduced.matches;
    document.documentElement.classList.toggle('still-table', reduced.matches || !motion.checked);
  };
  for (const input of [motion, sound]) {
    const key = 'hako.table.' + input.id;
    let value;
    try { value = localStorage.getItem(key); } catch { /* Settings also work without storage. */ }
    input.checked = value == null ? input === motion : value === 'on';
    input.addEventListener('change', () => {
      try { localStorage.setItem(key, input.checked ? 'on' : 'off'); } catch { /* Session only. */ }
      refresh();
    });
  }
  const unlock = () => {
    if (!sound.checked || !window.AudioContext) return;
    try {
      audio ||= new AudioContext();
      if (audio.state === 'suspended') audio.resume().catch(() => {});
    } catch { sound.checked = false; }
  };
  sound.addEventListener('change', () => { unlock(); cue([440, 660]); });
  document.addEventListener('pointerdown', unlock, true);
  document.addEventListener('keydown', unlock, true);
  reduced.addEventListener('change', refresh);
  refresh();
  $('rotate-tile').addEventListener('click', () => {
    animate($('drawn-preview').firstElementChild, [{ rotate: '-90deg' }, { rotate: '0deg' }], 200);
    cue([285]);
  });
}

function animate(element, frames, duration = 320) {
  if (!element || !motion.checked || reduced.matches || document.hidden || !element.getClientRects().length) return;
  element.animate(frames, { duration, easing: 'cubic-bezier(.2,.7,.25,1)' });
}

const settle = [{ translate: '0 -8px', scale: '1.045', opacity: .45 }, { translate: '0 0', scale: '1', opacity: 1 }];

// Compare only this viewer's two consecutive server views. Don't replay on redraw or reconnect.
export function animateProgress(previous, next) {
  if (previous.code !== next.code || previous.you !== next.you || next.version !== previous.version + 1) return;
  const a = previous.setup, b = next.setup;
  if (b?.drawnTileId && a?.drawnTileId !== b.drawnTileId) {
    animate($('drawn-preview'), [{ transform: 'translateY(-14px) rotate(-5deg)', opacity: .2 }, { transform: 'none', opacity: 1 }]);
    cue([320, 480]);
  }
  if (a && b && b.placements.length === a.placements.length + 1) {
    animate(document.querySelector('.placed-tile[data-tile-id="' + b.placements.at(-1).tileId + '"]'), settle);
    cue([180, 130]);
  }
  const before = previous.round, round = next.round;
  if (!before || !round) return;
  const past = before.silent, now = round.silent;
  if (now && past && now.cycle === past.cycle) {
    const face = now.cards.find((card, i) => card.status === 'up' && past.cards[i]?.status !== 'up');
    if (face) {
      animate($('noise-count'), [{ transform: 'perspective(300px) rotateX(-85deg)' }, { transform: 'none' }]);
      animate(document.querySelector('.silent-card-cell.up [data-testid="silent-card-' + face.index + '"]'),
        [{ transform: 'perspective(220px) rotateY(86deg)' }, { transform: 'none' }]);
      cue([490, 365]);
      if (past.total <= 10 && now.total > 10) {
        animate($('room-view'), [{ boxShadow: 'inset 0 0 42px #b32c1eb0' }, { boxShadow: 'inset 0 0 0 transparent' }], 620);
        cue([165, 110]);
      }
    }
  }
  for (const visitor of round.visitors) {
    const old = before.visitors.find(person => person.id === visitor.id);
    if (!old) continue;
    const marker = [...$('tile-board').querySelectorAll('.map-player-marker')].find(el => el.dataset.playerId === visitor.id);
    if (old.status !== visitor.status) {
      animate(marker, [{ opacity: 0, scale: '1.7' }, { opacity: 1, scale: '1' }], 460);
      cue([196, 147, 110]);
    } else if (old.roomId && visitor.roomId && old.roomId !== visitor.roomId && !round.result) {
      const origin = [...$('tile-board').querySelectorAll('.room-label')].find(el => el.dataset.roomId === old.roomId);
      if (!marker || !origin) continue;
      const from = origin.getBoundingClientRect(), to = marker.getBoundingClientRect();
      // SVG local coordinates are independent of the current zoom.
      const scale = marker.getScreenCTM()?.a;
      if (scale) animate(marker, [{ translate: ((from.left + from.width / 2 - to.left - to.width / 2) / scale) + 'px ' +
        ((from.top + from.height / 2 - to.top - to.height / 2) / scale + 12) + 'px' }, { translate: '0 0' }], 390);
      cue([240]);
    }
  }
  const gained = ['tokens', 'items'].some(kind => round.inventory?.[kind]?.some(piece =>
    !before.inventory?.[kind]?.some(old => old.id === piece.id)));
  if (gained) {
    const tab = document.querySelector('#game-navigation [data-view="inventory"]');
    animate(tab, [{ background: '#c49750', color: '#fff' }, { background: '#c4975000' }], 700);
    const destination = tab.getBoundingClientRect();
    if (destination.width && motion.checked && !reduced.matches && !document.hidden) {
      const card = document.createElement('span');
      card.className = 'collected-card';
      card.setAttribute('aria-hidden', 'true');
      document.body.append(card);
      const to = 'translate(' + (destination.left + destination.width / 2 - innerWidth / 2) + 'px,' +
        (destination.top + destination.height / 2 - innerHeight / 2) + 'px) scale(.22)';
      const flight = card.animate([{ opacity: 0, transform: 'rotate(-12deg) scale(.75)' },
        { offset: .32, opacity: 1, transform: 'rotate(6deg)' }, { opacity: .1, transform: to }], { duration: 580 });
      flight.onfinish = flight.oncancel = () => card.remove();
    }
    cue([392, 523]);
  }
  if (round.result && !before.result) {
    animate($('tile-board'), [{ opacity: .3 }, { opacity: 1 }], 520);
    animate(document.querySelector('.game-result'), settle);
    cue([330, 440, 660]);
  }
}
