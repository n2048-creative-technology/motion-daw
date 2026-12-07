// Bottom mixer panel: one vertical fader per motion track with
// showAsFader=true, label with track name/color. Updates live during
// playback (curve value) or recording (live MIDI CC value).
const Mixer = (() => {
  const panel = () => document.getElementById('mixerPanel');

  function render(project) {
    const el = panel();
    el.innerHTML = '';
    if (!project) return;
    // ALL motion tracks are unconditionally shown on the mixer panel now
    // (the old per-track "Fader" showAsFader toggle was removed per
    // Mauricio's steer — every motion track is always on the fader
    // panel). showAsFader is left in the data model for backward
    // compatibility with existing saved project files but is no longer
    // read here.
    const tracks = project.motionTracks;
    for (const track of tracks) {
      const strip = document.createElement('div');
      strip.className = 'mixer-strip';
      strip.dataset.trackId = track.id;
      strip.innerHTML = `
        <div class="label" style="color:${track.color}">${escapeHtml(track.name)}</div>
        <div class="fader-track">
          <div class="fader-fill" style="background:${track.color};height:0%"></div>
        </div>
        <div class="value-label">–</div>
      `;
      el.appendChild(strip);
    }
  }

  function setValue(trackId, value, min, max) {
    const strip = panel().querySelector(`.mixer-strip[data-track-id="${trackId}"]`);
    if (!strip) return;
    const frac = Math.max(0, Math.min(1, (value - min) / ((max - min) || 1)));
    strip.querySelector('.fader-fill').style.height = (frac * 100) + '%';
    strip.querySelector('.value-label').textContent = value.toFixed(1);
  }

  // Cheap live label update for a single strip (e.g. on track rename),
  // without touching its current fader position/value — avoids a full
  // Mixer.render(project) round-trip just to refresh text.
  function updateLabel(trackId, name, color) {
    const strip = panel().querySelector(`.mixer-strip[data-track-id="${trackId}"]`);
    if (!strip) return;
    const label = strip.querySelector('.label');
    if (!label) return;
    label.textContent = name;
    if (color) label.style.color = color;
  }

  function setVisible(visible) {
    panel().classList.toggle('hidden', !visible);
  }

  function escapeHtml(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;');
  }

  return { render, setValue, setVisible, updateLabel };
})();
