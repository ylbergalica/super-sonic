// Retarded-time moving-source audio engine (Option C).
//
// The listener hears the pressure radiated by a point source that moves in a
// straight line at constant velocity, reconstructed sample-by-sample from the
// exact solution of the wave equation. Nothing about the "boom" is scripted:
//
//   * The convective amplification 1/|1 - M_r| diverges as the source's radial
//     speed toward the listener reaches the wave speed. That divergence IS the
//     transonic pile-up / shock.
//   * A supersonic source reaches the listener along TWO retarded times at once
//     (the two roots below) once the Mach cone has swept over it — that pair is
//     the N-wave. Before the cone arrives there are ZERO real roots: the honest
//     zone of silence.
//   * Doppler pitch-shift emerges for free because we read an emitted-signal
//     history through a delay that changes with the source's motion.
//
// The Mach angle asin(1/M) is never written anywhere; the cone is simply the
// locus where the two roots are born (discriminant = 0).

class RetardedFieldProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.sr = sampleRate;

    // Emitted-signal history, read back at retarded (delayed) times. Sized for
    // the longest propagation delay this canvas can produce (distance / c).
    this.bufLen = Math.ceil(this.sr * 10);
    this.buf = new Float32Array(this.bufLen);
    this.wp = 0; // write pointer — the emission "now"

    // Geometry, pushed from the main thread each frame and integrated exactly
    // between updates (the source moves at constant velocity, so this is not an
    // approximation). r = listener - sourcePosition (px); V = velocity (px/s).
    this.rx = 1; this.ry = 0;
    this.vx = 0; this.vy = 0;
    this.c = 150;

    // Source timbre (set by the "voice" buttons).
    this.noiseMix = 0.6;
    this.toneHz = 130;
    this.tonePhase = 0;
    this.lp = 0; // one-pole state colouring the noise

    this.port.onmessage = (e) => {
      const d = e.data;
      if (d.type === 'geo') {
        this.rx = d.rx; this.ry = d.ry;
        this.vx = d.vx; this.vy = d.vy;
        this.c = d.c;
      } else if (d.type === 'voice') {
        this.noiseMix = d.noiseMix;
        this.toneHz = d.toneHz;
      }
    };
  }

  // One emitted source sample: coloured broadband "rush" plus a faint carrier
  // tone that makes the Doppler shift audible.
  emit() {
    const white = Math.random() * 2 - 1;
    this.lp += 0.15 * (white - this.lp); // gentle low-pass
    this.tonePhase += (2 * Math.PI * this.toneHz) / this.sr;
    if (this.tonePhase > 2 * Math.PI) this.tonePhase -= 2 * Math.PI;
    const tone = Math.sin(this.tonePhase);
    return this.noiseMix * this.lp * 3 + (1 - this.noiseMix) * tone;
  }

  // Read the emitted history `delaySamples` in the past (linear interpolation).
  readDelayed(delaySamples) {
    let idx = this.wp - delaySamples;
    while (idx < 0) idx += this.bufLen;
    const i0 = Math.floor(idx);
    const frac = idx - i0;
    const a = this.buf[i0 % this.bufLen];
    const b = this.buf[(i0 + 1) % this.bufLen];
    return a + (b - a) * frac;
  }

  process(_inputs, outputs) {
    const out = outputs[0][0];
    const sr = this.sr, c = this.c, cc = c * c, dt = 1 / sr;

    for (let n = 0; n < out.length; n++) {
      this.buf[this.wp] = this.emit();

      // Solve for the delay d = t - tau >= 0 at which emitted sound reaches the
      // listener now:  |r + V d| = c d  =>
      //   (|V|^2 - c^2) d^2 + 2 (r·V) d + |r|^2 = 0
      const vx = this.vx, vy = this.vy, rx = this.rx, ry = this.ry;
      const a = vx * vx + vy * vy - cc;
      const b = 2 * (rx * vx + ry * vy);
      const k = rx * rx + ry * ry;

      let acc = 0;
      // Subsonic (a<0) yields exactly one positive root; supersonic (a>0) yields
      // two once the cone has arrived, and none before it (the silent zone).
      if (Math.abs(a) < 1e-6) {
        if (Math.abs(b) > 1e-9) acc += this.contribution(-k / b, rx, ry, vx, vy, c, sr);
      } else {
        const disc = b * b - 4 * a * k;
        if (disc >= 0) {
          const s = Math.sqrt(disc);
          acc += this.contribution((-b - s) / (2 * a), rx, ry, vx, vy, c, sr);
          acc += this.contribution((-b + s) / (2 * a), rx, ry, vx, vy, c, sr);
        }
      }

      // The summed pressure soft-saturates: a real shock steepens toward a
      // finite amplitude rather than growing without bound.
      out[n] = Math.tanh(acc * 0.9);

      // Advance the source geometry and the write head one sample.
      this.rx -= vx * dt; this.ry -= vy * dt;
      this.wp++; if (this.wp >= this.bufLen) this.wp = 0;
    }
    return true;
  }

  // Contribution of one retarded time d>0: the delayed emitted sample scaled by
  // 2D geometric spreading and the convective amplification 1/|1 - M_r|.
  contribution(d, rx, ry, vx, vy, c, sr) {
    if (!(d > 0)) return 0;
    const wx = rx + vx * d, wy = ry + vy * d;      // emission -> listener vector
    const wlen = Math.hypot(wx, wy) || 1e-6;        // == c*d by construction
    const Mr = (vx * wx + vy * wy) / (c * wlen);    // radial Mach at emission
    let denom = Math.abs(1 - Mr);
    if (denom < 0.03) denom = 0.03;                 // finite-amplitude shock cap
    const spread = 1 / Math.sqrt(Math.max(wlen, 12));
    return this.readDelayed(d * sr) * spread / denom;
  }
}

registerProcessor('retarded-field', RetardedFieldProcessor);
