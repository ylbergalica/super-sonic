// Mach Scope client. Physics constants come from the server (/api/config); if
// that request fails we fall back to these baked-in defaults so the sim still
// runs fully offline.
const FALLBACK_CONFIG = {
  waveSpeed: 150,
  maxAge: 7.0,
  defaults: { mach: 0.5, rate: 15, reach: 900, mode: 'h', trails: true, paused: true, sound: true, soundKind: 'thud' },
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
  const rateSlider=document.getElementById('rate'), rateVal=document.getElementById('rateval');
  const reachSlider=document.getElementById('reach'), reachVal=document.getElementById('reachval');
  const playBtn=document.getElementById('play'), soundBtn=document.getElementById('sound');
  const axisBtn=document.getElementById('axis'), trailsBtn=document.getElementById('trails');
  const resetBtn=document.getElementById('reset');
  const voiceBtns=document.querySelectorAll('.voice');

  // apply server-provided limits + defaults to the controls
  machSlider.min=config.limits.mach.min; machSlider.max=config.limits.mach.max; machSlider.step=config.limits.mach.step;
  rateSlider.min=config.limits.rate.min; rateSlider.max=config.limits.rate.max; rateSlider.step=config.limits.rate.step;
  reachSlider.min=config.limits.reach.min; reachSlider.max=config.limits.reach.max; reachSlider.step=config.limits.reach.step;
  machSlider.value=config.defaults.mach;
  rateSlider.value=config.defaults.rate;
  reachSlider.value=config.defaults.reach;

  const WAVE_SPEED=config.waveSpeed;   // px/s — ring expansion speed
  let reach=parseInt(reachSlider.value);  // px — max radius a wavefront reaches before culling
  let maxAge=reach/WAVE_SPEED;            // s before a ring is culled (derived from reach)
  let mach=parseFloat(machSlider.value);
  let rate=parseInt(rateSlider.value);     // circles per second
  let emitInterval=1/rate;
  let mode=config.defaults.mode;           // 'h' horizontal, 'v' vertical
  let playing=!config.defaults.paused, soundOn=config.defaults.sound, trailsOn=config.defaults.trails;
  let soundKind=config.defaults.soundKind || 'boom';

  let W=0,H=0,DPR=1;
  let source={x:0,y:0}, listener={x:0,y:0}, dir={x:1,y:0};
  let wavefronts=[], lastEmit=0, simTime=0;
  let listenerCustom=false, dragging=false;

  function resize(){
    DPR=Math.min(window.devicePixelRatio||1,2);
    const r=canvas.getBoundingClientRect();
    W=r.width; H=r.height;
    canvas.width=Math.round(W*DPR); canvas.height=Math.round(H*DPR);
    ctx.setTransform(DPR,0,0,DPR,0,0);
    placeListener();
  }
  window.addEventListener('resize',resize);

  function placeListener(){
    if(listenerCustom){                                // user placed it — keep, just clamp on screen
      listener.x=Math.max(0,Math.min(W,listener.x));
      listener.y=Math.max(0,Math.min(H,listener.y));
      return;
    }
    if(mode==='h'){
      listener.x=W*0.72; listener.y=H*0.40+H*0.20;   // ahead + offset below path
    }else{
      listener.x=W*0.44+W*0.20; listener.y=H*0.72;    // ahead + offset to side
    }
  }

  function reset(){
    wavefronts=[]; simTime=0; lastEmit=0;
    if(mode==='h'){ dir={x:1,y:0}; source.x=W*0.05; source.y=H*0.40; }
    else          { dir={x:0,y:1}; source.x=W*0.44; source.y=H*0.05; }
    placeListener();
  }

  // ---- audio: the listener hears the actual pressure field of the moving
  // source, reconstructed by an AudioWorklet directly from the exact retarded-
  // time solution of the wave equation (see retarded-worklet.js). Nothing keys
  // off a "boom" condition and no Mach-angle formula is used: the boom emerges
  // because the convective amplification 1/|1 - M_r| blows up at the cone, and
  // because a supersonic source arrives along two retarded times at once. We
  // only feed the worklet raw geometry — source-to-listener vector, velocity,
  // wave speed — and it does the physics per audio sample.
  let actx=null, node=null, master=null, audioReady=false;
  const VOICES={
    thud:  {noiseMix:0.35, toneHz:70},
    boom:  {noiseMix:0.60, toneHz:130},
    crack: {noiseMix:0.85, toneHz:320}
  };
  async function ensureAudio(){
    if(audioReady){ if(actx.state==='suspended') actx.resume(); return; }
    if(actx) return;                                   // init already in flight
    actx=new (window.AudioContext||window.webkitAudioContext)();
    await actx.audioWorklet.addModule('/retarded-worklet.js');
    node=new AudioWorkletNode(actx,'retarded-field');
    master=actx.createGain();
    node.connect(master); master.connect(actx.destination);
    audioReady=true;
    applyMute(); sendVoice(); sendGeo();
    if(actx.state==='suspended') actx.resume();
  }
  // The worklet always synthesises; the sound toggle just mutes the output.
  function applyMute(){ if(audioReady) master.gain.value = soundOn ? 0.9 : 0; }
  // Push current geometry to the worklet. Velocity is zero while paused so the
  // listener just hears the source sitting still (steady, delayed tone).
  function sendGeo(){
    if(!audioReady) return;
    const speed=playing?mach*WAVE_SPEED:0;
    node.port.postMessage({type:'geo',
      rx:listener.x-source.x, ry:listener.y-source.y,
      vx:dir.x*speed, vy:dir.y*speed, c:WAVE_SPEED});
  }
  function sendVoice(){
    if(!audioReady) return;
    const v=VOICES[soundKind]||VOICES.boom;
    node.port.postMessage({type:'voice', noiseMix:v.noiseMix, toneHz:v.toneHz});
  }

  // Diagnostics for the readout: the same retarded-time solve the worklet runs,
  // so the UI can show the boom emerging (amplification spiking, the root count
  // splitting to the N-wave, the silent zone ahead of the cone).
  function fieldAt(){
    const rx=listener.x-source.x, ry=listener.y-source.y;
    const speed=playing?mach*WAVE_SPEED:0;
    const vx=dir.x*speed, vy=dir.y*speed, c=WAVE_SPEED;
    const a=vx*vx+vy*vy-c*c, b=2*(rx*vx+ry*vy), k=rx*rx+ry*ry;
    const roots=[];
    if(Math.abs(a)<1e-6){ if(Math.abs(b)>1e-9){ const d=-k/b; if(d>0) roots.push(d); } }
    else { const disc=b*b-4*a*k; if(disc>=0){ const s=Math.sqrt(disc);
      const d1=(-b-s)/(2*a), d2=(-b+s)/(2*a); if(d1>0)roots.push(d1); if(d2>0)roots.push(d2); } }
    let amp=0;
    for(const d of roots){ const wx=rx+vx*d, wy=ry+vy*d, wl=Math.hypot(wx,wy)||1e-6;
      const Mr=(vx*wx+vy*wy)/(c*wl); const f=1/Math.max(Math.abs(1-Mr),0.03); if(f>amp)amp=f; }
    return {roots:roots.length, amp};
  }

  let lastT=performance.now();
  function frame(now){
    let dt=(now-lastT)/1000; lastT=now;
    if(dt>0.05) dt=0.05;

    if(playing){
      // Advance the source across the whole frame, but emit each wavefront at the
      // interpolated position the source actually occupied at its emission time —
      // not at the end-of-frame position. Stamping every ring at the frame-end spot
      // bunches them (worse the faster the source moves, i.e. at high Mach or high
      // spawn rate) and warps the cone geometry.
      const prevTime=simTime, prevX=source.x, prevY=source.y;
      simTime+=dt;
      const sourceSpeed=mach*WAVE_SPEED;
      const nextX=source.x+dir.x*sourceSpeed*dt, nextY=source.y+dir.y*sourceSpeed*dt;
      while(lastEmit+emitInterval<=simTime){
        lastEmit+=emitInterval;
        const alpha=dt>0 ? (lastEmit-prevTime)/dt : 1;   // fraction into the frame this ring was emitted
        wavefronts.push({x:prevX+(nextX-prevX)*alpha,y:prevY+(nextY-prevY)*alpha,tEmit:lastEmit,arrived:false});
      }
      source.x=nextX; source.y=nextY;
      if(source.x>W*1.05 || source.y>H*1.05) reset();
    }

    wavefronts=wavefronts.filter(w=>simTime-w.tEmit<maxAge);

    // Rings are now purely a visualization of where wavefronts were emitted; the
    // audio comes entirely from the worklet's field solution. Feed it fresh
    // geometry every frame so listener drags and Mach changes take effect (and
    // so it re-syncs the exactly-integrated source position).
    sendGeo();

    draw();
    requestAnimationFrame(frame);
  }

  function draw(){
    if(trailsOn){ ctx.fillStyle='rgba(10,20,24,0.28)'; ctx.fillRect(0,0,W,H); }
    else { ctx.fillStyle='#0a1418'; ctx.fillRect(0,0,W,H); }

    // baseline path
    ctx.strokeStyle='rgba(28,51,60,0.9)'; ctx.lineWidth=1; ctx.setLineDash([4,8]);
    ctx.beginPath();
    if(mode==='h'){ ctx.moveTo(0,source.y); ctx.lineTo(W,source.y); }
    else          { ctx.moveTo(source.x,0); ctx.lineTo(source.x,H); }
    ctx.stroke(); ctx.setLineDash([]);

    for(const w of wavefronts){
      const age=simTime-w.tEmit, rad=WAVE_SPEED*age, fade=Math.max(0,1-age/maxAge);
      ctx.beginPath(); ctx.arc(w.x,w.y,rad,0,Math.PI*2);
      ctx.strokeStyle=`rgba(63,214,196,${0.06+0.30*fade})`; ctx.lineWidth=1.2; ctx.stroke();
    }

    // Mach cone: the shock envelope tangent to every ring. Bare circles only make
    // the pile-up obvious at exactly Mach 1 (where it collapses to a cusp); above
    // Mach 1 the eye needs the tangent lines drawn explicitly. Half-angle μ=asin(1/M),
    // apex at the source, trailing backward along −travel. Opacity ramps in over
    // Mach 1.00→1.15 so the transonic→supersonic transition reads as a smooth reveal
    // instead of a wall snapping on at exactly Mach 1.
    if(mach>=1){
      const coneAlpha=Math.min(1,Math.max(0,(mach-1)/0.15));
      if(coneAlpha>0){
        const mu=Math.asin(1/mach), len=Math.hypot(W,H);
        ctx.save();
        ctx.translate(source.x,source.y); ctx.rotate(Math.atan2(dir.y,dir.x));
        ctx.strokeStyle=`rgba(255,179,71,${(0.75*coneAlpha).toFixed(3)})`; ctx.lineWidth=2;
        ctx.beginPath();
        ctx.moveTo(0,0); ctx.lineTo(-Math.cos(mu)*len, Math.sin(mu)*len);
        ctx.moveTo(0,0); ctx.lineTo(-Math.cos(mu)*len,-Math.sin(mu)*len);
        ctx.stroke();
        ctx.restore();
      }
    }

    const supersonic=mach>1;
    ctx.beginPath(); ctx.arc(listener.x,listener.y,7,0,Math.PI*2);
    ctx.fillStyle=supersonic?'#ffb347':'#3fd6c4'; ctx.fill();
    ctx.beginPath(); ctx.arc(listener.x,listener.y,12,0,Math.PI*2);
    ctx.strokeStyle=supersonic?'rgba(255,179,71,0.4)':'rgba(63,214,196,0.4)'; ctx.lineWidth=1.5; ctx.stroke();
    ctx.font='10px monospace'; ctx.fillStyle='#8fb3b0'; ctx.textAlign='center';
    ctx.fillText('LISTENER',listener.x,listener.y+26);
    if(!listenerCustom){ ctx.fillStyle='rgba(143,179,176,0.55)'; }

    // source craft, pointed along travel
    ctx.save(); ctx.translate(source.x,source.y); ctx.rotate(Math.atan2(dir.y,dir.x));
    ctx.beginPath(); ctx.moveTo(10,0); ctx.lineTo(-7,5); ctx.lineTo(-3,0); ctx.lineTo(-7,-5); ctx.closePath();
    ctx.fillStyle='#e8f4f2'; ctx.fill(); ctx.restore();

    updateReadout(supersonic);
  }

  function updateReadout(supersonic){
    const regime=supersonic?'SUPERSONIC':(mach>0.98?'TRANSONIC':'SUBSONIC');
    const cls=supersonic?'sup-r':'sub-r';
    let coneLine = supersonic
      ? `<div><span class="k">mach angle </span><span class="v">${(Math.asin(1/mach)*180/Math.PI).toFixed(1)}°</span></div>`
      : `<div><span class="k">mach angle </span><span class="v">— none —</span></div>`;
    // Live field readout: amplification is the boom emerging; roots==2 is the
    // N-wave; roots==0 while supersonic is the silent zone ahead of the cone.
    const {roots, amp} = fieldAt();
    const gainStr = amp>0 ? `${amp.toFixed(1)}×` : '—';
    const arrivalStr = supersonic && roots===0 ? 'silent zone'
      : roots===2 ? '2 (N-wave)'
      : roots===1 ? '1' : '—';
    readout.innerHTML=
      `<div class="regime ${cls}">${regime}</div>`+
      `<div><span class="k">source  </span><span class="v">${(mach*WAVE_SPEED).toFixed(0)} px/s</span></div>`+
      `<div><span class="k">waves   </span><span class="v">${WAVE_SPEED} px/s</span></div>`+
      `<div><span class="k">spawn   </span><span class="v">${rate}/s</span></div>`+
      coneLine+
      `<div><span class="k">amplify </span><span class="v">${gainStr}</span></div>`+
      `<div><span class="k">retarded </span><span class="v">${arrivalStr}</span></div>`;
  }

  // Click a readout number to type an exact value. Commits on Enter/blur,
  // cancels on Escape, and clamps to the slider's own min/max.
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
        slider.dispatchEvent(new Event('input',{bubbles:true}));  // repaints the label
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
  rateSlider.addEventListener('input',()=>{
    rate=parseInt(rateSlider.value); emitInterval=1/rate; rateVal.textContent=rate+'/s';
  });
  reachSlider.addEventListener('input',()=>{
    reach=parseInt(reachSlider.value); maxAge=reach/WAVE_SPEED; reachVal.textContent=reach+'px';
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
    soundOn=!soundOn; if(soundOn) ensureAudio(); applyMute(); updateSoundIcon();
  });
  voiceBtns.forEach(btn=>{
    btn.addEventListener('click',()=>{
      soundKind=btn.dataset.sound;
      voiceBtns.forEach(b=>b.classList.toggle('on',b===btn));
      sendVoice();                                  // retune the live source timbre
    });
  });
  axisBtn.addEventListener('click',()=>{
    mode = mode==='h' ? 'v' : 'h';
    axisBtn.textContent='Axis: '+(mode==='h'?'Horiz':'Vert');
    reset();
  });
  trailsBtn.addEventListener('click',()=>{
    trailsOn=!trailsOn; trailsBtn.textContent='Trails: '+(trailsOn?'on':'off'); trailsBtn.classList.toggle('on',trailsOn);
  });
  resetBtn.innerHTML=ICON.reset; resetBtn.title='Reset';
  resetBtn.addEventListener('click',reset);

  // ---- drag the observer (mouse + touch, unified pointer events) ----
  function pointerPos(e){
    const r=canvas.getBoundingClientRect();
    return { x:e.clientX-r.left, y:e.clientY-r.top };
  }
  const LISTENER_HIT=18;                        // px grab radius around the listener
  let grabOffset={x:0,y:0};
  function overListener(p){ return Math.hypot(p.x-listener.x,p.y-listener.y)<=LISTENER_HIT; }
  function grab(e){
    const p=pointerPos(e);
    if(!overListener(p)) return;                // must actually grab the listener
    dragging=true; listenerCustom=true; canvas.classList.add('grabbing');
    grabOffset.x=listener.x-p.x; grabOffset.y=listener.y-p.y;   // drag from where you grabbed
    if(canvas.setPointerCapture && e.pointerId!=null) canvas.setPointerCapture(e.pointerId);
    e.preventDefault();
  }
  function moveP(e){
    const p=pointerPos(e);
    if(!dragging){
      canvas.style.cursor = overListener(p) ? 'grab' : 'default';   // hint when hovering it
      return;
    }
    listener.x=Math.max(0,Math.min(W,p.x+grabOffset.x));
    listener.y=Math.max(0,Math.min(H,p.y+grabOffset.y));
    e.preventDefault();
  }
  function release(){ dragging=false; canvas.classList.remove('grabbing'); }
  canvas.addEventListener('pointerdown',grab);
  canvas.addEventListener('pointermove',moveP);
  canvas.addEventListener('pointerup',release);
  canvas.addEventListener('pointercancel',release);

  // reflect initial control state
  trailsBtn.textContent='Trails: '+(trailsOn?'on':'off'); trailsBtn.classList.toggle('on',trailsOn);
  axisBtn.textContent='Axis: '+(mode==='h'?'Horiz':'Vert');

  makeEditable(machVal, machSlider);
  makeEditable(rateVal, rateSlider);
  makeEditable(reachVal, reachSlider);
  updatePlayIcon(); updateSoundIcon();
  voiceBtns.forEach(b=>b.classList.toggle('on',b.dataset.sound===soundKind));

  resize(); reset();
  machVal.textContent=mach.toFixed(2); machVal.classList.toggle('sup',mach>1);
  rateVal.textContent=rate+'/s';
  reachVal.textContent=reach+'px';
  requestAnimationFrame(frame);
}

loadConfig().then(start);
