// Client-side waveform peak envelope computation + rendering. Basic, not
// audiophile-grade, per spec.
const Waveform = (() => {
  function computePeaks(audioBuffer, bucketCount) {
    const data = audioBuffer.getChannelData(0); // mono tracks only, per spec
    const len = data.length;
    const bucketSize = Math.max(1, Math.floor(len / bucketCount));
    const peaks = new Float32Array(bucketCount);
    for (let i = 0; i < bucketCount; i++) {
      const start = i * bucketSize;
      const end = Math.min(len, start + bucketSize);
      let max = 0;
      for (let j = start; j < end; j++) {
        const v = Math.abs(data[j]);
        if (v > max) max = v;
      }
      peaks[i] = max;
    }
    return peaks;
  }

  // Draws one clip's peaks at a specific horizontal pixel offset/width
  // within a (possibly much wider) canvas — does NOT clear the canvas
  // itself, since multiple clips can now share one track's lane canvas
  // (see "place more than one file (segment) of audio on any single
  // audio track") and each clip draws itself independently without
  // erasing its neighbors. Callers clear the canvas once up front, then
  // call this once per clip.
  function draw(ctx, peaks, xOffset, widthPx, height, color) {
    ctx.fillStyle = color || '#4e9af1';
    const mid = height / 2;
    const step = widthPx / peaks.length;
    for (let i = 0; i < peaks.length; i++) {
      const h = Math.max(1, peaks[i] * mid);
      ctx.fillRect(xOffset + i * step, mid - h, Math.max(1, step), h * 2);
    }
  }

  return { computePeaks, draw };
})();
