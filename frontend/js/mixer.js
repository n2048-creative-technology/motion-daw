// Bottom mixer panel: one vertical fader per motion track with
// showAsFader=true, label with track name/color. Updates live during
// playback (curve value) or recording (live MIDI CC value).
const Mixer = (() => {
  const panel = () => document.getElementById('mixerPanel');

  function render(project) {
    const el = panel();
    el.innerHTML = '';
    if (!project) return;
    const tracks = project.motionTracks.filter((t) => t.showAsFader);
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

  function setVisible(visible) {
    panel().classList.toggle('hidden', !visible);
  }

  function escapeHtml(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;');
  }

  return { render, setValue, setVisible };
})();
