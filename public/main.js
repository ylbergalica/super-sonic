// Mach Scope — FDTD build (Option D).
//
// This build simulates nothing analytically. It integrates the 2D acoustic wave
// equation  d^2p/dt^2 = c^2 (d^2p/dx^2 + d^2p/dy^2)  on a grid with a leapfrog
// stencil, drives a moving point source into it, and reads the pressure at the
// listener cell. The Mach cone, the shock pile-up and the boom all self-form in
// the field because the grid genuinely propagates and superposes the wavefronts.
// No asin(1/M), no cone geometry, no coincidence counting — just the PDE.
//
// The honest cost of that purity: audio comes off the listener cell at the FDTD
// step rate (a few hundred Hz), so it is a low-frequency reconstruction — a boom
// "whump" that swells as the cone crosses, not a crisp high-rate crack. That is
// the documented trade-off of reading audio straight from a real-time field.

const FALLBACK_CONFIG = {
  waveSpeed: 150,
  maxAge: 7.0,
  defaults: { mach: 0.5, rate: 15, reach: 900, mode: 'h', trails: true, paused: true, sound: true, soundKind: 'boom' },
  limits: {
    mach: { min: 0, max: 2.6, step: 0.01 },
    rate: { min: 1, max: 120, step: 1 },
    reach: { min: 200, max: 2500, step: 50 }
  }
};

async function loadConfig(){
  try{
    const res = await fetch('/api/config', { cache: 'no-store' });
    if(!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  }catch(err){
    console.warn('Config fetch failed, using fallback defaults.', err);
    return FALLBACK_CONFIG;
  }
}

function start(config){
  const canvas=document.getElementById('c'), ctx=canvas.getContext('2d');
  const readout=document.getElementById('readout');
  const machSlider=document.getElementById('mach'), machVal=document.getElementById('machval');
  const freqSlider=document.getElementById('rate'), freqVal=document.getElementById('rateval');
  const dampSlider=document.getElementById('reach'), dampVal=document.getElementById('reachval');
  const playBtn=document.getElementById('play'), soundBtn=document.getElementById('sound');
  const axisBtn=document.getElementById('axis'), trailsBtn=document.getElementById('trails');
  const resetBtn=document.getElementById('reset');
  const voiceBtns=document.querySelectorAll('.voice');

  // The Spawn/Reach sliders are repurposed for this build: Spawn -> source pitch,
  // Reach -> boundary absorption. Relabel and rerange them so the UI stays honest.
  document.querySelectorAll('.controls .srow label')[1].textContent='Pitch';
  document.querySelectorAll('.controls .srow label')[2].textContent='Absorb';
  machSlider.min=config.limits.mach.min; machSlider.max=config.limits.mach.max; machSlider.step=config.limits.mach.step;
  freqSlider.min=4;  freqSlider.max=60;  freqSlider.step=1;   // source wavelength control
  dampSlider.min=0;  dampSlider.max=100; dampSlider.step=1;   // edge absorption %
  machSlider.value=config.defaults.mach;
  freqSlider.value=32;
  dampSlider.value=70;

  const C2=0.5;                          // Courant number squared (leapfrog stability: <= 0.5)
  const WAVE_CELLS=Math.sqrt(C2);        // numerical wave speed, cells per FDTD step
  const SUBSTEPS=4;                      // FDTD steps advanced per animation frame
  const GW=220;                          // grid width in cells (height derived from aspect)

  let mach=parseFloat(machSlider.value);
  let pitch=parseInt(freqSlider.value);  // source cycles set indirectly via wavelength
  let absorb=parseInt(dampSlider.value);
  let mode=config.defaults.mode;
  let playing=!config.defaults.paused, soundOn=config.defaults.sound, glowOn=config.defaults.trails;
  let soundKind=config.defaults.soundKind || 'boom';

  let W=0,H=0,DPR=1, GH=0;
  // FDTD fields (flat Float32Arrays, size GW*GH): p=now, pPrev=previous, pNext=next.
  let p=null, pPrev=null, pNext=null, damp=null;
  let off=null, offCtx=null, img=null;      // offscreen grid-sized canvas for rendering
  let src={x:0,y:0}, dir={x:1,y:0}, phase=0, stepCount=0;
  let listener={x:0,y:0}, listenerCustom=false, dragging=false;
  let probe=0, probePeak=0;                  // latest listener-cell pressure + running peak

  const idx=(i,j)=>j*GW+i;

  function allocGrid(){
    GH=Math.max(80,Math.round(GW*H/Math.max(W,1)));
    const N=GW*GH;
    p=new Float32Array(N); pPrev=new Float32Array(N); pNext=new Float32Array(N);
    damp=new Float32Array(N);
    // Absorbing sponge: cells within `margin` of an edge lose energy each step so
    // wavefronts leave the grid instead of reflecting back in.
    const margin=18;
    const edgeLoss=0.02+0.10*(absorb/100);   // how hard the border bites
    for(let j=0;j<GH;j++){
      for(let i=0;i<GW;i++){
        const d=Math.min(i,j,GW-1-i,GH-1-j);
        let f=1;
        if(d<margin){ const t=1-d/margin; f=1-edgeLoss*t*t; }
        damp[idx(i,j)]=f;
      }
    }
    off=document.createElement('canvas'); off.width=GW; off.height=GH;
    offCtx=off.getContext('2d'); img=offCtx.createImageData(GW,GH);
  }

  function resize(){
    DPR=Math.min(window.devicePixelRatio||1,2);
    const r=canvas.getBoundingClientRect();
    W=r.width; H=r.height;
    canvas.width=Math.round(W*DPR); canvas.height=Math.round(H*DPR);
    ctx.setTransform(DPR,0,0,DPR,0,0);
    ctx.imageSmoothingEnabled=true;
    allocGrid();
    placeListener();
  }
  window.addEventListener('resize',resize);

  function placeListener(){
    if(listenerCustom){
      listener.x=Math.max(0,Math.min(W,listener.x));
      listener.y=Math.max(0,Math.min(H,listener.y));
      return;
    }
    if(mode==='h'){ listener.x=W*0.72; listener.y=H*0.60; }
    else          { listener.x=W*0.64; listener.y=H*0.72; }
  }

  function reset(){
    if(p) { p.fill(0); pPrev.fill(0); pNext.fill(0); }
    phase=0; stepCount=0; probePeak=0;
    if(mode==='h'){ dir={x:1,y:0}; src.x=GW*0.06; src.y=GH*0.5; }
    else          { dir={x:0,y:1}; src.x=GW*0.5;  src.y=GH*0.06; }
    placeListener();
  }

  // Source wavelength in cells (Pitch slider). Longer wavelength => rings farther
  // apart. Phase advances so one wavelength is emitted per (wavelength / waveSpeed)
  // steps, i.e. the source radiates at the grid wave speed like everything else.
  function sourceStep(){
    const wavelength=freqSlider.max+4-pitch;        // 4..60 slider -> ~4..60 cell spacing
    const cyclesPerStep=WAVE_CELLS/wavelength;
    phase+=2*Math.PI*cyclesPerStep;
    const amp=(soundKind==='crack')?1.2:(soundKind==='thud')?0.7:0.9;
    return amp*Math.sin(phase);
  }

  // One FDTD leapfrog step: update the interior, absorb at the border, inject the
  // moving source, advance it, then rotate the buffers.
  function fdtdStep(){
    for(let j=1;j<GH-1;j++){
      const row=j*GW;
      for(let i=1;i<GW-1;i++){
        const k=row+i;
        const lap=p[k+1]+p[k-1]+p[k+GW]+p[k-GW]-4*p[k];
        pNext[k]=(2*p[k]-pPrev[k]+C2*lap)*damp[k];
      }
    }

    // Soft (additive) source spread over a 3x3 footprint to keep the grid quiet.
    const s=sourceStep();
    const si=Math.round(src.x), sj=Math.round(src.y);
    for(let dj=-1;dj<=1;dj++){
      for(let di=-1;di<=1;di++){
        const i=si+di, j=sj+dj;
        if(i>0&&i<GW-1&&j>0&&j<GH-1){
          const w=(di===0&&dj===0)?1:0.5;
          pNext[idx(i,j)]+=s*w*0.5;
        }
      }
    }

    // Advance the source; loop it back once it leaves the grid.
    if(playing){
      const speed=mach*WAVE_CELLS;             // cells per step; source outruns waves when mach>1
      src.x+=dir.x*speed; src.y+=dir.y*speed;
      if(src.x>GW*1.05||src.y>GH*1.05) reset();
    }

    // Read the listener cell, then rotate buffers (pPrev<-p<-pNext).
    const li=Math.max(1,Math.min(GW-2,Math.round(listener.x/W*GW)));
    const lj=Math.max(1,Math.min(GH-2,Math.round(listener.y/H*GH)));
    probe=pNext[idx(li,lj)];
    if(Math.abs(probe)>probePeak) probePeak=Math.abs(probe);
    const tmp=pPrev; pPrev=p; p=pNext; pNext=tmp;
    stepCount++;
  }

  // ---- audio: read straight from the listener cell. The FDTD produces samples at
  // the step rate (~SUBSTEPS*fps Hz), far below audio rate, so a ScriptProcessor
  // reconstructs them by sample-and-hold + smoothing — a faithful but low-frequency
  // rendering of the real field pressure. The boom is the pressure surge itself.
  let actx=null, sp=null, AUDIO_GAIN=6;
  function ensureAudio(){
    if(actx){ if(actx.state==='suspended') actx.resume(); return; }
    actx=new (window.AudioContext||window.webkitAudioContext)();
    sp=actx.createScriptProcessor(2048,0,1);
    let smooth=0;
    sp.onaudioprocess=(e)=>{
      const out=e.outputBuffer.getChannelData(0);
      for(let n=0;n<out.length;n++){
        const target=soundOn?probe*AUDIO_GAIN:0;
        smooth+=0.03*(target-smooth);          // one-pole reconstruction filter
        out[n]=Math.tanh(smooth);              // shock saturates, never clips harshly
      }
    };
    sp.connect(actx.destination);
    if(actx.state==='suspended') actx.resume();
  }

  let lastT=performance.now();
  function frame(now){
    let dt=(now-lastT)/1000; lastT=now;
    if(dt>0.05) dt=0.05;
    for(let s=0;s<SUBSTEPS;s++) fdtdStep();
    draw();
    requestAnimationFrame(frame);
  }

  // Map the pressure field to colour: teal for compression, amber for rarefaction,
  // magnitude by |p|. This is the raw field — the cone appears because it is there.
  function draw(){
    const data=img.data, glow=glowOn?1.35:1.0, scale=4.5*glow;
    for(let k=0,px=0;k<GW*GH;k++,px+=4){
      const v=p[k]*scale;
      const mag=Math.min(1,Math.abs(v));
      if(v>=0){ data[px]=63*mag+10; data[px+1]=214*mag+20; data[px+2]=196*mag+24; }
      else    { data[px]=255*mag+10; data[px+1]=179*mag+20; data[px+2]=71*mag+24; }
      data[px+3]=255;
    }
    offCtx.putImageData(img,0,0);
    ctx.drawImage(off,0,0,GW,GH,0,0,W,H);

    // baseline path guide
    ctx.strokeStyle='rgba(140,190,185,0.25)'; ctx.lineWidth=1; ctx.setLineDash([4,8]);
    ctx.beginPath();
    if(mode==='h'){ ctx.moveTo(0,src.y/GH*H); ctx.lineTo(W,src.y/GH*H); }
    else          { ctx.moveTo(src.x/GW*W,0); ctx.lineTo(src.x/GW*W,H); }
    ctx.stroke(); ctx.setLineDash([]);

    const supersonic=mach>1;
    // listener
    ctx.beginPath(); ctx.arc(listener.x,listener.y,7,0,Math.PI*2);
    ctx.fillStyle=supersonic?'#ffb347':'#3fd6c4'; ctx.fill();
    ctx.beginPath(); ctx.arc(listener.x,listener.y,12,0,Math.PI*2);
    ctx.strokeStyle=supersonic?'rgba(255,179,71,0.5)':'rgba(63,214,196,0.5)'; ctx.lineWidth=1.5; ctx.stroke();
    ctx.font='10px monospace'; ctx.fillStyle='#cfe6e3'; ctx.textAlign='center';
    ctx.fillText('LISTENER',listener.x,listener.y+26);

    // source craft
    ctx.save(); ctx.translate(src.x/GW*W,src.y/GH*H); ctx.rotate(Math.atan2(dir.y,dir.x));
    ctx.beginPath(); ctx.moveTo(10,0); ctx.lineTo(-7,5); ctx.lineTo(-3,0); ctx.lineTo(-7,-5); ctx.closePath();
    ctx.fillStyle='#ffffff'; ctx.fill(); ctx.restore();

    updateReadout(supersonic);
  }

  function updateReadout(supersonic){
    const regime=supersonic?'SUPERSONIC':(mach>0.98?'TRANSONIC':'SUBSONIC');
    const cls=supersonic?'sup-r':'sub-r';
    // field level at the listener, as a rough dB relative to the running peak
    const lvl=probePeak>1e-6?Math.abs(probe)/probePeak:0;
    const bars='█'.repeat(Math.round(lvl*10)).padEnd(10,'·');
    readout.innerHTML=
      `<div class="regime ${cls}">${regime}</div>`+
      `<div><span class="k">solver  </span><span class="v">FDTD ${GW}×${GH}</span></div>`+
      `<div><span class="k">source  </span><span class="v">${(mach*WAVE_CELLS).toFixed(2)} cell/step</span></div>`+
      `<div><span class="k">waves   </span><span class="v">${WAVE_CELLS.toFixed(2)} cell/step</span></div>`+
      `<div><span class="k">steps   </span><span class="v">${(SUBSTEPS*60)}/s</span></div>`+
      `<div><span class="k">field   </span><span class="v">${bars}</span></div>`;
  }

  // Click a readout number to type an exact value.
  function makeEditable(display, slider){
    display.classList.add('editable');
    display.addEventListener('click',()=>{
      if(display.querySelector('input')) return;
      const prev=display.textContent;
      const input=document.createElement('input');
      input.type='text'; input.inputMode='decimal'; input.className='sval-edit';
      input.value=slider.value;
      display.textContent=''; display.appendChild(input);
      input.focus(); input.select();
      let done=false;
      const commit=()=>{
        if(done) return; done=true;
        let v=parseFloat(input.value);
        const min=parseFloat(slider.min), max=parseFloat(slider.max);
        if(isNaN(v)){ display.textContent=prev; return; }
        v=Math.min(max,Math.max(min,v));
        slider.value=v;
        slider.dispatchEvent(new Event('input',{bubbles:true}));
      };
      input.addEventListener('blur',commit);
      input.addEventListener('keydown',(e)=>{
        if(e.key==='Enter'){ e.preventDefault(); input.blur(); }
        else if(e.key==='Escape'){ e.preventDefault(); done=true; display.textContent=prev; }
      });
    });
  }

  machSlider.addEventListener('input',()=>{
    mach=parseFloat(machSlider.value);
    machVal.textContent=mach.toFixed(2); machVal.classList.toggle('sup',mach>1);
  });
  freqSlider.addEventListener('input',()=>{
    pitch=parseInt(freqSlider.value); freqVal.textContent=pitch+'';
  });
  dampSlider.addEventListener('input',()=>{
    absorb=parseInt(dampSlider.value); dampVal.textContent=absorb+'%';
    allocGrid();                         // rebuild the sponge with the new strength
  });

  const ICON={
    play:'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>',
    pause:'<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="5" width="4" height="14"/><rect x="14" y="5" width="4" height="14"/></svg>',
    reset:'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 6V3L8 7l4 4V8a4 4 0 1 1-4 4H6a6 6 0 1 0 6-6z"/></svg>',
    soundOn:'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4z"/><path d="M15.5 8.5a4 4 0 0 1 0 7" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
    soundOff:'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4z"/><path d="M16 9.5l5 5M21 9.5l-5 5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>'
  };
  function updatePlayIcon(){
    playBtn.innerHTML=playing?ICON.pause:ICON.play;
    playBtn.classList.toggle('on',playing); playBtn.title=playing?'Pause':'Play';
  }
  function updateSoundIcon(){
    soundBtn.innerHTML=soundOn?ICON.soundOn:ICON.soundOff;
    soundBtn.classList.toggle('on',soundOn); soundBtn.title=soundOn?'Sound on':'Sound off';
  }

  playBtn.addEventListener('click',()=>{
    playing=!playing; if(playing && soundOn) ensureAudio(); updatePlayIcon();
  });
  soundBtn.addEventListener('click',()=>{
    soundOn=!soundOn; if(soundOn) ensureAudio(); updateSoundIcon();
  });
  voiceBtns.forEach(btn=>{
    btn.addEventListener('click',()=>{
      soundKind=btn.dataset.sound;                 // shapes source amplitude in sourceStep()
      voiceBtns.forEach(b=>b.classList.toggle('on',b===btn));
    });
  });
  axisBtn.addEventListener('click',()=>{
    mode = mode==='h' ? 'v' : 'h';
    axisBtn.textContent='Axis: '+(mode==='h'?'Horiz':'Vert');
    reset();
  });
  trailsBtn.addEventListener('click',()=>{
    glowOn=!glowOn; trailsBtn.textContent='Glow: '+(glowOn?'on':'off'); trailsBtn.classList.toggle('on',glowOn);
  });
  resetBtn.innerHTML=ICON.reset; resetBtn.title='Reset';
  resetBtn.addEventListener('click',reset);

  // ---- drag the listener ----
  function pointerPos(e){
    const r=canvas.getBoundingClientRect();
    return { x:e.clientX-r.left, y:e.clientY-r.top };
  }
  const LISTENER_HIT=18;
  let grabOffset={x:0,y:0};
  function overListener(pt){ return Math.hypot(pt.x-listener.x,pt.y-listener.y)<=LISTENER_HIT; }
  function grab(e){
    const pt=pointerPos(e);
    if(!overListener(pt)) return;
    dragging=true; listenerCustom=true; canvas.classList.add('grabbing');
    grabOffset.x=listener.x-pt.x; grabOffset.y=listener.y-pt.y;
    if(canvas.setPointerCapture && e.pointerId!=null) canvas.setPointerCapture(e.pointerId);
    e.preventDefault();
  }
  function moveP(e){
    const pt=pointerPos(e);
    if(!dragging){ canvas.style.cursor = overListener(pt) ? 'grab' : 'default'; return; }
    listener.x=Math.max(0,Math.min(W,pt.x+grabOffset.x));
    listener.y=Math.max(0,Math.min(H,pt.y+grabOffset.y));
    e.preventDefault();
  }
  function release(){ dragging=false; canvas.classList.remove('grabbing'); }
  canvas.addEventListener('pointerdown',grab);
  canvas.addEventListener('pointermove',moveP);
  canvas.addEventListener('pointerup',release);
  canvas.addEventListener('pointercancel',release);

  // reflect initial control state
  trailsBtn.textContent='Glow: '+(glowOn?'on':'off'); trailsBtn.classList.toggle('on',glowOn);
  axisBtn.textContent='Axis: '+(mode==='h'?'Horiz':'Vert');

  makeEditable(machVal, machSlider);
  makeEditable(freqVal, freqSlider);
  makeEditable(dampVal, dampSlider);
  updatePlayIcon(); updateSoundIcon();
  voiceBtns.forEach(b=>b.classList.toggle('on',b.dataset.sound===soundKind));

  resize(); reset();
  machVal.textContent=mach.toFixed(2); machVal.classList.toggle('sup',mach>1);
  freqVal.textContent=pitch+'';
  dampVal.textContent=absorb+'%';
  requestAnimationFrame(frame);
}

loadConfig().then(start);
