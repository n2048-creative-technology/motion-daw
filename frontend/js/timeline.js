// Canvas-based multitrack timeline: audio waveform lanes + motion automation
// lanes with mouse point-editing (click-to-add, drag-to-move, per-segment
// interpolation dropdown via the point-editor popover in index.html).
//
// Automation curve editing model (v1, intentionally minimal per spec):
//   - Each motion track's curve.points[] is {id, t, v, interp}.
//   - `interp` describes the SEGMENT from this point to the next: linear
//     (default), ease (cosine in/out), or step (hold then jump).
//   - Click empty lane space -> adds a point at that time/value.
//   - Click+drag an existing point -> repositions it in time and value.
//   - Click a point without dragging -> opens the point editor popover for
//     numeric entry + interp selection + delete.
//   - No bezier handles / curve-shape-per-point beyond the 3 interp modes —
//     documented as the v1 scope boundary.
const Timeline = (() => {
  const PX_PER_SEC_DEFAULT = 80;
  let pxPerSec = PX_PER_SEC_DEFAULT;
  let durationSec = 60;
  let playheadSec = 0;

  let project = null; // current project doc (mutated locally, persisted via API calls from app.js)
  let onChange = null; // callback(trackType, trackId) when user edits something -> app.js persists + syncs
  let onSeek = null; // callback(timeSec) when user clicks ruler/marker to seek
  let draggingPoint = null; // {trackId, pointId}
  let liveValues = {}; // trackId -> current live value (recording / playback) for mixer sync (handled in app.js, not here)

  const container = () => document.getElementById('tracksContainer');
  const rulerCanvas = () => document.getElementById('rulerCanvas');

  function init({ getProject, changeCb, seekCb }) {
    onChange = changeCb;
    onSeek = seekCb;
    document.getElementById('zoomRange').addEventListener('input', (e) => {
      pxPerSec = Number(e.target.value);
      render();
    });
    rulerCanvas().addEventListener('click', (e) => {
      const rect = rulerCanvas().getBoundingClientRect();
      const x = e.clientX - rect.left + container().parentElement.scrollLeft;
      const t = x / pxPerSec;
      if (onSeek) onSeek(Math.max(0, t));
    });
  }

  function setProject(p) { project = p; }
  function setDuration(d) { durationSec = Math.max(10, d); render(); }
  function setPlayhead(t) {
    playheadSec = t;
    drawRuler();
    drawAllPlayheads();
  }

  function timeToX(t) { return t * pxPerSec; }
  function xToTime(x) { return x / pxPerSec; }

  function render() {
    if (!project) { container().innerHTML = ''; return; }
    const totalWidth = Math.max(800, timeToX(durationSec) + 200);
    rulerCanvas().width = totalWidth;
    container().innerHTML = '';
    container().style.width = totalWidth + 'px';

    project.audioTracks.forEach((track) => container().appendChild(renderAudioTrack(track, totalWidth)));
    project.motionTracks.forEach((track) => container().appendChild(renderMotionTrack(track, totalWidth)));

    drawRuler();
  }

  function drawRuler() {
    const canvas = rulerCanvas();
    const ctx = canvas.getContext('2d');
    const w = canvas.width, h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#1c1f26';
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = '#444';
    ctx.fillStyle = '#8b909c';
    ctx.font = '10px monospace';
    const step = pxPerSec > 150 ? 1 : pxPerSec > 40 ? 5 : 10;
    for (let t = 0; t <= durationSec + step; t += step) {
      const x = timeToX(t);
      ctx.beginPath();
      ctx.moveTo(x, h - 8);
      ctx.lineTo(x, h);
      ctx.stroke();
      ctx.fillText(formatTime(t), x + 2, h - 10);
    }
    // playhead
    ctx.strokeStyle = '#e15555';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(timeToX(playheadSec), 0);
    ctx.lineTo(timeToX(playheadSec), h);
    ctx.stroke();
    ctx.lineWidth = 1;
  }

  function formatTime(t) {
    const m = Math.floor(t / 60);
    const s = Math.floor(t % 60);
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  function drawAllPlayheads() {
    document.querySelectorAll('.lane-playhead').forEach((el) => {
      el.style.left = timeToX(playheadSec) + 'px';
    });
  }

  // ---- Audio track row ----
  function renderAudioTrack(track, totalWidth) {
    const row = document.createElement('div');
    row.className = 'track-row audio-track';
    row.dataset.trackId = track.id;

    const head = document.createElement('div');
    head.className = 'track-head';
    head.innerHTML = `
      <div class="row">
        <span class="track-color-dot" style="background:${track.color}"></span>
        <input type="text" value="${escapeAttr(track.name)}" data-field="name" style="flex:1" />
      </div>
      <div class="row">
        <input type="color" value="${track.color}" data-field="color" />
        <button data-action="replace">Replace file</button>
      </div>
      <div class="row" style="font-size:10px;color:#8b909c">${track.fileName ? escapeAttr(track.fileName) : '(no file)'}</div>
    `;
    head.querySelector('[data-field="name"]').addEventListener('change', (e) => {
      track.name = e.target.value;
      onChange('audio', track.id, { name: track.name });
    });
    head.querySelector('[data-field="color"]').addEventListener('change', (e) => {
      track.color = e.target.value;
      onChange('audio', track.id, { color: track.color });
      render();
    });
    head.querySelector('[data-action="replace"]').addEventListener('click', () => {
      window.__replaceAudioTrackId = track.id;
      document.getElementById('audioFileInput').click();
    });

    const lane = document.createElement('div');
    lane.className = 'track-lane';
    lane.style.width = totalWidth + 'px';

    const canvas = document.createElement('canvas');
    canvas.width = totalWidth;
    canvas.height = 90;
    lane.appendChild(canvas);

    const playheadEl = document.createElement('div');
    playheadEl.className = 'lane-playhead';
    playheadEl.style.cssText = 'position:absolute;top:0;bottom:0;width:1px;background:#e15555;pointer-events:none;';
    lane.appendChild(playheadEl);

    renderMarkers(lane, track, totalWidth, 'audio');

    if (track._peaks) {
      Waveform.draw(canvas.getContext('2d'), track._peaks, totalWidth, 90, track.color);
    }

    lane.addEventListener('dblclick', (e) => {
      const rect = lane.getBoundingClientRect();
      const t = xToTime(e.clientX - rect.left);
      const label = prompt('Marker label (optional):', '');
      if (label === null) return;
      onChange('audio-marker-add', track.id, { time: t, label });
    });

    row.appendChild(head);
    row.appendChild(lane);
    return row;
  }

  // ---- Motion track row ----
  function renderMotionTrack(track, totalWidth) {
    const row = document.createElement('div');
    row.className = 'track-row motion-track';
    row.dataset.trackId = track.id;

    const head = document.createElement('div');
    head.className = 'track-head';
    const bindingText = track.midiBinding
      ? `${track.midiBinding.device} ch${track.midiBinding.channel} CC${track.midiBinding.controller}`
      : '(unbound)';
    head.innerHTML = `
      <div class="row">
        <span class="track-color-dot" style="background:${track.color}"></span>
        <input type="text" value="${escapeAttr(track.name)}" data-field="name" style="flex:1" />
      </div>
      <div class="row">
        <input type="color" value="${track.color}" data-field="color" />
        <input type="number" value="${track.min}" data-field="min" style="width:50px" title="min" />
        <input type="number" value="${track.max}" data-field="max" style="width:50px" title="max" />
      </div>
      <div class="row">
        <button class="learn-btn" data-action="learn">Learn MIDI</button>
        <label style="font-size:11px"><input type="checkbox" data-field="showAsFader" ${track.showAsFader ? 'checked' : ''}/> Fader</label>
      </div>
      <div class="row" style="font-size:10px;color:#8b909c">${escapeAttr(bindingText)}</div>
      <div class="row">
        <select data-field="hwNode" style="width:50px" title="Node id (hardware target)">
          <option value="">–</option>
          ${[0,1,2,3,4,5,6,7,8].map((n) => `<option value="${n}" ${track.hardwareTarget && track.hardwareTarget.nodeId === n ? 'selected' : ''}>${n}</option>`).join('')}
        </select>
        <select data-field="hwAxis" style="width:60px">
          <option value="x" ${track.hardwareTarget && track.hardwareTarget.axis === 'x' ? 'selected' : ''}>x</option>
          <option value="y" ${track.hardwareTarget && track.hardwareTarget.axis === 'y' ? 'selected' : ''}>y</option>
          <option value="relay" ${track.hardwareTarget && track.hardwareTarget.axis === 'relay' ? 'selected' : ''}>relay</option>
        </select>
      </div>
      <div class="row">
        <button data-action="delete" style="font-size:11px;color:#e15555">Delete track</button>
      </div>
    `;
    head.querySelector('[data-field="name"]').addEventListener('change', (e) => { track.name = e.target.value; onChange('motion', track.id, { name: track.name }); });
    head.querySelector('[data-field="color"]').addEventListener('change', (e) => { track.color = e.target.value; onChange('motion', track.id, { color: track.color }); render(); });
    head.querySelector('[data-field="min"]').addEventListener('change', (e) => { track.min = Number(e.target.value); onChange('motion', track.id, { min: track.min }); render(); });
    head.querySelector('[data-field="max"]').addEventListener('change', (e) => { track.max = Number(e.target.value); onChange('motion', track.id, { max: track.max }); render(); });
    head.querySelector('[data-field="showAsFader"]').addEventListener('change', (e) => { track.showAsFader = e.target.checked; onChange('motion', track.id, { showAsFader: track.showAsFader }); });
    head.querySelector('[data-action="learn"]').addEventListener('click', (e) => {
      onChange('midi-learn-arm', track.id, {});
      e.target.classList.add('learning');
      e.target.textContent = 'Move a control…';
    });
    head.querySelector('[data-action="delete"]').addEventListener('click', () => {
      if (confirm(`Delete motion track "${track.name}"?`)) onChange('motion-delete', track.id, {});
    });
    const updateHwTarget = () => {
      const nodeVal = head.querySelector('[data-field="hwNode"]').value;
      const axis = head.querySelector('[data-field="hwAxis"]').value;
      const hardwareTarget = nodeVal === '' ? null : { nodeId: Number(nodeVal), axis };
      track.hardwareTarget = hardwareTarget;
      onChange('motion', track.id, { hardwareTarget });
    };
    head.querySelector('[data-field="hwNode"]').addEventListener('change', updateHwTarget);
    head.querySelector('[data-field="hwAxis"]').addEventListener('change', updateHwTarget);

    const lane = document.createElement('div');
    lane.className = 'track-lane';
    lane.style.width = totalWidth + 'px';

    const canvas = document.createElement('canvas');
    canvas.width = totalWidth;
    canvas.height = 110;
    lane.appendChild(canvas);

    const playheadEl = document.createElement('div');
    playheadEl.className = 'lane-playhead';
    playheadEl.style.cssText = 'position:absolute;top:0;bottom:0;width:1px;background:#e15555;pointer-events:none;';
    lane.appendChild(playheadEl);

    renderMarkers(lane, track, totalWidth, 'motion');
    drawMotionCurve(canvas, track);
    attachMotionMouseHandlers(canvas, lane, track);

    row.appendChild(head);
    row.appendChild(lane);
    return row;
  }

  function valueToY(v, track, height) {
    const frac = (v - track.min) / (track.max - track.min || 1);
    return height - frac * height;
  }
  function yToValue(y, track, height) {
    const frac = 1 - y / height;
    return track.min + frac * (track.max - track.min);
  }

  function drawMotionCurve(canvas, track) {
    const ctx = canvas.getContext('2d');
    const w = canvas.width, h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#1a1c22';
    ctx.fillRect(0, 0, w, h);

    const pts = [...(track.curve.points || [])].sort((a, b) => a.t - b.t);
    if (pts.length === 0) {
      ctx.fillStyle = '#555';
      ctx.font = '11px sans-serif';
      ctx.fillText('Click to add automation points, or use MIDI Learn + Record', 10, h / 2);
      return;
    }

    ctx.strokeStyle = track.color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (let i = 0; i < pts.length; i++) {
      const x = timeToX(pts[i].t);
      const y = valueToY(pts[i].v, track, h);
      if (i === 0) ctx.moveTo(x, y);
      if (i < pts.length - 1) {
        const next = pts[i + 1];
        const nx = timeToX(next.t);
        const ny = valueToY(next.v, track, h);
        const interp = pts[i].interp || track.curve.defaultInterp || 'linear';
        if (interp === 'step') {
          ctx.lineTo(nx, y);
          ctx.lineTo(nx, ny);
        } else if (interp === 'ease') {
          const steps = Math.max(2, Math.floor((nx - x) / 4));
          for (let s = 1; s <= steps; s++) {
            const frac = s / steps;
            const eased = 0.5 - 0.5 * Math.cos(Math.PI * frac);
            ctx.lineTo(x + (nx - x) * frac, y + (ny - y) * eased);
          }
        } else {
          ctx.lineTo(nx, ny);
        }
      }
    }
    ctx.stroke();

    // draw points
    for (const p of pts) {
      const x = timeToX(p.t);
      const y = valueToY(p.v, track, h);
      ctx.beginPath();
      ctx.arc(x, y, 5, 0, Math.PI * 2);
      ctx.fillStyle = track.color;
      ctx.fill();
      ctx.strokeStyle = '#000';
      ctx.stroke();
    }
  }

  function findPointNear(track, x, y, height) {
    const pts = track.curve.points || [];
    for (const p of pts) {
      const px = timeToX(p.t);
      const py = valueToY(p.v, track, height);
      if (Math.abs(px - x) < 8 && Math.abs(py - y) < 8) return p;
    }
    return null;
  }

  function attachMotionMouseHandlers(canvas, lane, track) {
    let dragState = null; // {point, moved}

    canvas.addEventListener('mousedown', (e) => {
      const rect = canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const hit = findPointNear(track, x, y, canvas.height);
      if (hit) {
        dragState = { point: hit, moved: false };
      } else {
        // add new point
        const t = Math.max(0, xToTime(x));
        const v = yToValue(y, track, canvas.height);
        const point = { id: 'local_' + Math.random().toString(36).slice(2), t, v, interp: track.curve.defaultInterp || 'linear' };
        track.curve.points.push(point);
        track.curve.points.sort((a, b) => a.t - b.t);
        drawMotionCurve(canvas, track);
        onChange('motion-point-add', track.id, point);
        dragState = { point, moved: true, isNew: true };
      }
    });

    canvas.addEventListener('mousemove', (e) => {
      if (!dragState) return;
      dragState.moved = true;
      const rect = canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = Math.max(0, Math.min(canvas.height, e.clientY - rect.top));
      dragState.point.t = Math.max(0, xToTime(x));
      dragState.point.v = yToValue(y, track, canvas.height);
      track.curve.points.sort((a, b) => a.t - b.t);
      drawMotionCurve(canvas, track);
    });

    window.addEventListener('mouseup', () => {
      if (!dragState) return;
      if (dragState.moved && !dragState.isNew) {
        onChange('motion-point-update', track.id, dragState.point);
      } else if (dragState.moved && dragState.isNew) {
        // already added via point-add; send a follow-up update with final pos
        onChange('motion-point-update', track.id, dragState.point);
      } else if (!dragState.moved) {
        openPointEditor(track, dragState.point, canvas);
      }
      dragState = null;
    });
  }

  function openPointEditor(track, point, canvas) {
    const pop = document.getElementById('pointEditor');
    pop.style.display = 'flex';
    const rect = canvas.getBoundingClientRect();
    pop.style.left = Math.min(window.innerWidth - 220, rect.left + timeToX(point.t) + 10) + 'px';
    pop.style.top = Math.max(10, rect.top + valueToY(point.v, track, canvas.height) - 50) + 'px';
    document.getElementById('peTime').value = point.t.toFixed(3);
    document.getElementById('peValue').value = point.v.toFixed(2);
    document.getElementById('peInterp').value = point.interp || 'linear';

    document.getElementById('peApply').onclick = () => {
      point.t = Number(document.getElementById('peTime').value);
      point.v = Number(document.getElementById('peValue').value);
      point.interp = document.getElementById('peInterp').value;
      track.curve.points.sort((a, b) => a.t - b.t);
      onChange('motion-point-update', track.id, point);
      pop.style.display = 'none';
      render();
    };
    document.getElementById('peDelete').onclick = () => {
      track.curve.points = track.curve.points.filter((p) => p.id !== point.id);
      onChange('motion-point-delete', track.id, point);
      pop.style.display = 'none';
      render();
    };
    document.getElementById('peClose').onclick = () => { pop.style.display = 'none'; };
  }

  function renderMarkers(lane, track, totalWidth, kind) {
    (track.markers || []).forEach((m) => {
      const flag = document.createElement('div');
      flag.className = 'marker-flag';
      flag.style.left = timeToX(m.time) + 'px';
      flag.dataset.label = m.label || '';
      flag.title = `${m.label || 'marker'} @ ${m.time.toFixed(2)}s (click to jump)`;
      flag.addEventListener('click', (e) => {
        e.stopPropagation();
        if (onSeek) onSeek(m.time);
      });
      lane.appendChild(flag);
    });
  }

  function escapeAttr(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  }

  function liveUpdateMotionValue(trackId, value) {
    // called by app.js during playback/recording to repaint the playhead
    // marker position live; full curve redraw happens on render().
  }

  return { init, setProject, setDuration, setPlayhead, render, drawMotionCurve };
})();
