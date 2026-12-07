/* A travelling letter retains its slot and glyph until it has painted a stroke. */
'use strict';
(() => {
  const canvas = document.getElementById('letter-field');
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const app = document.getElementById('app');
  const face = document.getElementById('avatar-wrap');
  const skinMount = document.getElementById('avatar-engine');
  const subtitles = document.getElementById('subtitles');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const themes = [
    { name: 'orbit', light: [108,221,187], dark: [7,24,23] },
    { name: 'loom', light: [242,179,100], dark: [33,23,15] },
    { name: 'glass', light: [189,161,248], dark: [24,20,36] }
  ];
  const alphabet = '01abcdefghijklmnopqrstuvwxyz', columns = 20, rows = 36;
  const pool = Array.from({length: columns*rows}, (_, id) => ({
    id, col: Math.floor(id/rows), row: id%rows, returning: null,
    glyph: alphabet[(11*(id%rows)+9*Math.floor(id/rows))%28], job: null
  }));
  const jobs = new Set(), captions = new Map(), masks = new Map(), bag = [];
  let style = 0, previous = 0, turn = 0, active = false, changedAt = -1000;
  let frame = 0, lastFrame = 0, formation = 0, width = 1, height = 1;
  let flown = 0, touches = 0, cuts = 0;
  const mix = (a,b,t) => a+(b-a)*t;
  const clamp = n => Math.min(1,Math.max(0,n));
  const ease = n => {const t=clamp(n); return t*t*(3-2*t);};
  const rgb = (a,b,t) => a.map((n,i)=>Math.round(mix(n,b[i],t))).join(',');
  const rect = (el, origin) => {
    const r=el.getBoundingClientRect();
    return {x:r.left-origin.left,y:r.top-origin.top,w:r.width,h:r.height};
  };
  function drawStyle() {
    if (!bag.length) {
      bag.push(0,1,2);
      for(let i=2;i>0;i--){const j=Math.floor(Math.random()*(i+1));[bag[i],bag[j]]=[bag[j],bag[i]];}
      if(bag[0]===style && turn){const j=1+Math.floor(Math.random()*2);[bag[0],bag[j]]=[bag[j],bag[0]];}
    }
    previous=style;style=bag.shift();changedAt=performance.now();turn++;
    app.dataset.letterStyle=themes[style].name;
  }
  function release(job) {
    const now=performance.now();
    for(const donor of job.donors){
      donor.p.job=null;
      if(donor.last)donor.p.returning={from:donor.last,at:now};
    }
    jobs.delete(job);
  }
  function showImmediately() {
    for(const job of jobs){job.el.classList.remove('letter-pending');release(job);}
  }
  function beginCall(){if(active)return;active=true;turn=0;bag.length=0;drawStyle();wake();}
  function nextRound(){if(!active)return;showImmediately();drawStyle();wake();}
  function interrupt(){if(active){showImmediately();cuts++;wake();}}
  function endCall(){active=false;showImmediately();formation=0;wake();}
  function slot(p,t) {
    const period=height+22, speed=(p.col%2?1:-1)*(12+(p.col*7)%10);
    const y=((p.row/rows*period+(p.col*13)%21+t*.001*speed)%period+period)%period;
    return {x:(p.col+.5)*width/columns,y:y-11};
  }
  function haloBounds(orb, origin) {
    const sphere = window.NightView?.sphereBounds();
    // Skins occupy their own inset mount. The sphere exposes its animated projection.
    const skin = sphere ? null : rect(skinMount, origin);
    const cx = sphere ? orb.x + sphere.x * orb.w : skin.x + skin.w / 2;
    const cy = sphere ? orb.y + sphere.y * orb.h : skin.y + skin.h / 2;
    const rx = sphere ? sphere.rx * orb.w : skin.w / 2;
    const ry = sphere ? sphere.ry * orb.h : skin.h / 2;
    return {cx, cy, rx: Math.min(orb.w * .465, rx + orb.w * .095),
      ry: Math.min(orb.h * .418, ry + orb.h * .058)};
  }
  function haloPose(p, t, which, halo) {
    // All styles share an angular phase so a shuffle can morph the paths continuously.
    const angle = (p.id * .618034 % 1) * Math.PI * 2 + t * .00030;
    const lane = Math.floor(p.id / 3) % 2 ? 1 : -1;
    const dx = Math.cos(angle), dy = Math.sin(angle);
    let x = dx, y = dy;
    if (which === 0) {
      y = dy * (1 + lane * .048) + dx * lane * .115;
    } else if (which === 1) {
      const weave = 1 + lane * .059 * Math.sin(3 * angle - t * .0008);
      x *= weave; y *= weave;
    } else {
      x *= .94 + .23 * dy * dy;
      y *= 1 + lane * .039;
    }
    return {x: halo.cx + halo.rx * x, y: halo.cy + halo.ry * y};
  }
  function path(from,to,k,which) {
    const s=ease(k), dx=to.x-from.x, dy=to.y-from.y;
    if(which===1)return {x:from.x+dx*ease((k-.34)/.66),y:from.y+dy*ease(k/.66)};
    const bow=Math.sin(s*Math.PI), side=from.x<width/2?1:-1;
    return {x:from.x+dx*s+side*bow*(which===0?24:34),y:from.y+dy*s+bow*(which===0?-20:18)};
  }
  function strokeSamples(ch) {
    if(masks.has(ch))return masks.get(ch);
    const surface=document.createElement('canvas');surface.width=surface.height=64;
    const a=surface.getContext('2d',{willReadFrequently:true});
    a.font='48px sans-serif';a.textAlign='center';a.textBaseline='middle';a.fillText(ch,32,32);
    const data=a.getImageData(0,0,64,64).data, dots=[];
    for(let y=2;y<62;y+=2)for(let x=2;x<62;x+=2)if(data[(64*y+x)*4+3]>100)dots.push([(x-32)/48,(y-32)/48]);
    if(!dots.length)dots.push([0,0]);
    if(masks.size>=384)masks.delete(masks.keys().next().value);
    masks.set(ch,dots);return dots;
  }
  function caption(el,text) {
    const chars=Array.from(text),old=captions.get(el)||[];
    let kept=0;
    while(el.dataset.letterTurn===String(turn) && kept<chars.length && kept<old.length && chars[kept]===old[kept].textContent && old[kept].parentNode===el)kept++;
    const discarded=new Set(old.slice(kept));
    for(const job of jobs)if(discarded.has(job.el))release(job);
    for(const node of discarded)node.remove();
    if(!kept){el.replaceChildren();el.dataset.letterTurn=String(turn);el.parentElement.dataset.letterLayout=themes[style].name;}
    const nodes=old.slice(0,kept), fragment=document.createDocumentFragment(),now=performance.now();
    const cadence=Math.min(65,420/Math.max(1,chars.length-kept));
    for(let i=kept;i<chars.length;i++){
      const span=document.createElement('span');span.textContent=chars[i];nodes.push(span);fragment.append(span);
      if(active&&!document.hidden&&!reduced.matches&&chars[i].trim()){
        span.className='letter-pending';
        jobs.add({el:span,ch:chars[i],at:now+(i-kept)*cadence,donors:[],style,started:false});
      }
    }
    el.append(fragment);captions.set(el,nodes);wake();
  }
  function dotText(text,x,y,size,color) {
    ctx.fillStyle=color;ctx.font=size+'px monospace';ctx.fillText(text,x,y);
  }
  function startFlight(job,t,target,orb) {
    const points=strokeSamples(job.ch);
    const sign=job.el.previousSibling?.textContent.codePointAt(0)%2?1:-1;
    const nearX=Math.max(14,Math.min(width-14,target.x+sign*65));
    const nearY=target.y+(style===2||target.y>height*.84?-1:1)*95;
    const ranked=[];
    for(const p of pool){
      if(p.job||p.returning||p.id%3===0)continue;
      const pos=slot(p,t), d=Math.hypot(pos.x-target.x,pos.y-target.y);
      if(pos.y<Math.min(62,height*.1)||pos.y>height-Math.min(86,height*.12)||d<12)continue;
      if(Math.abs(pos.x-orb.x-orb.w/2)<orb.w*.39 && Math.abs(pos.y-orb.y-orb.h/2)<orb.h*.43)continue;
      ranked.push({p,score:(d<38||d>220?400:0)+Math.abs(nearX-pos.x)+Math.abs(nearY-pos.y)});
    }
    ranked.sort((a,b)=>a.score-b.score);
    const chosen=ranked.slice(0,jobs.size>32?4:7);
    if(!chosen.length)return false;
    chosen.forEach(({p},i)=>{
      const lift=t+115+i*11, duration=[400,360,445][job.style]+(p.id%5)*5;
      const donor={p,lift,duration,start:slot(p,lift),point:points[Math.floor((i+.5)/chosen.length*points.length)],lead:i===0};
      p.job=job;job.donors.push(donor);
    });
    job.started=true;flown+=chosen.length;return true;
  }
  function animate(t) {
    frame=0;if(document.hidden)return;
    if(t-lastFrame<30){wake();return;}
    const dt=Math.min(80,t-lastFrame);lastFrame=t;
    const origin=canvas.getBoundingClientRect(),dpr=Math.min(devicePixelRatio||1,1.5);
    width=origin.width;height=origin.height;
    if(!width||!height){wake();return;}
    const w=Math.round(width*dpr),h=Math.round(height*dpr);
    if(canvas.width!==w||canvas.height!==h){canvas.width=w;canvas.height=h;}
    ctx.setTransform(dpr,0,0,dpr,0,0);ctx.textAlign='center';ctx.textBaseline='middle';
    const blend=ease((t-changedAt)/720), tint=rgb(themes[previous].light,themes[style].light,blend);
    ctx.fillStyle='rgb('+rgb(themes[previous].dark,themes[style].dark,blend)+')';ctx.fillRect(0,0,width,height);
    const orb=rect(face,origin),clip=rect(subtitles,origin);
    const halo=haloBounds(orb,origin);
    const thinking=active&&['thinking','searching'].includes(app.dataset.phase);
    formation+=((thinking?1:0)-formation)*(1-Math.exp(-dt/155));
    if(reduced.matches)formation=0;
    const clock=reduced.matches?0:t, paints=[];
    for(const job of jobs){
      if(t<job.at)continue;
      const box=rect(job.el,origin);
      if(!box.w||box.y+box.h<clip.y||box.y>clip.y+clip.h||reduced.matches){job.el.classList.remove('letter-pending');release(job);continue;}
      const dest={x:box.x+box.w/2,y:box.y+box.h/2};
      if(!job.started&&!startFlight(job,t,dest,orb))continue;
      const textStyle=getComputedStyle(job.el),fontSize=parseFloat(textStyle.fontSize);
      const hits=[];
      const paintStart=paints.length;
      let lastArrival=0;
      for(const d of job.donors){
        const k=clamp((t-d.lift)/d.duration),home=slot(d.p,clock);
        const end={x:dest.x+d.point[0]*fontSize,y:dest.y+d.point[1]*fontSize};
        const pos=t<d.lift?home:path(d.start,end,k,job.style);
        d.last=pos;
        if(k===1)hits.push({x:end.x,y:end.y,r:1+fontSize*ease((t-d.lift-d.duration)/130)});
        const size=mix(d.lead?13:10,2,ease((k-.70)/.30));
        if(d.lead&&k>0&&k<.82){ctx.fillStyle='rgba('+tint+',.46)';ctx.fillRect(home.x-3,home.y-5,5,1);}
        paints.push({glyph:d.p.glyph,pos,size,alpha:t<d.lift?mix(.24,.85,ease((t-job.at)/115)):.87});
        if(k===1&&!d.arrived){d.arrived=true;touches++;}
        lastArrival=Math.max(lastArrival,d.lift+d.duration);
      }
      if(hits.length && t<lastArrival+95){
        ctx.save();ctx.beginPath();
        for(const hit of hits){ctx.moveTo(hit.x+hit.r,hit.y);ctx.arc(hit.x,hit.y,hit.r,0,Math.PI*2);}
        ctx.clip();ctx.font=textStyle.fontWeight+' '+textStyle.fontSize+' '+textStyle.fontFamily;
        ctx.fillStyle=textStyle.color;ctx.fillText(job.ch,dest.x,dest.y);ctx.restore();
      }
      if(t>=lastArrival+95){paints.length=paintStart;job.el.classList.remove('letter-pending');release(job);}
    }
    ctx.font='9px monospace';
    for(const p of pool){
      if(p.job)continue;
      const home=slot(p,clock);
      if(p.returning){
        const k=ease((t-p.returning.at)/280),from=p.returning.from;
        if(k>=1)p.returning=null;
        else {dotText(p.glyph,mix(from.x,home.x,k),mix(from.y,home.y,k),mix(2,9,k),'rgba('+tint+','+mix(.5,.18,k)+')');continue;}
      }
      const rim = p.id % 15 === 0;
      const gather = p.id % (orb.w < 150 ? 12 : 6) === 0;
      if(active && !reduced.matches && (rim || (gather && formation > .008))){
        const a=haloPose(p,clock,previous,halo), b=haloPose(p,clock,style,halo);
        const targetX=mix(a.x,b.x,blend), targetY=mix(a.y,b.y,blend);
        const k=rim ? 1 : formation;
        const depth=clamp(.5 + .5*(targetY-halo.cy)/Math.max(1,halo.ry));
        const size=Math.max(4,Math.min(10.5,orb.w*.034))*(.92+.14*depth);
        dotText(p.glyph,mix(home.x,targetX,k),mix(home.y,targetY,k),mix(9,size,k),
          'rgba('+tint+','+mix(.18,.57+.22*depth+.10*formation,k)+')');
      }else dotText(p.glyph,home.x,home.y,9,'rgba('+tint+','+(p.row%3===0?.23:.15)+')');
    }
    for(const v of paints)dotText(v.glyph,v.pos.x,v.pos.y,v.size,'rgba('+tint+','+v.alpha+')');
    if(!reduced.matches||blend<1)wake();
  }
  function wake(){if(!frame&&!document.hidden)frame=requestAnimationFrame(animate);}
  document.addEventListener('visibilitychange',()=>{if(document.hidden){cancelAnimationFrame(frame);frame=0;showImmediately();}else wake();});
  reduced.addEventListener('change',()=>{if(reduced.matches)showImmediately();wake();});
  window.addEventListener('resize',wake);
  window.NightLetters={beginCall,nextRound,interrupt,endCall,caption,
    snapshot:()=>({round:turn,style:themes[style].name,flown,landed:touches,interrupts:cuts})};
  wake();
})();
