'use strict';

// Draft-only rendering. Export still uses the original file and FFmpeg.
function createEffectPreview(readState) {
  const main=document.getElementById('video'),source=document.getElementById('effects-source');
  const canvas=document.getElementById('effects-preview'),hint=document.getElementById('effects-hint');
  const scratch=document.createElement('canvas');
  let state,active=false,frame=null,lastDraw=0,serial=0,timer=null,request=null,lastExact='',failed=false,exactImage=null;
  const targetTime=()=>{
    let offset=0;
    for(const range of state.ranges){const length=range.end-range.start;if(main.currentTime<offset+length)return range.start+main.currentTime-offset;offset+=length;}
    return Math.max(0,(source.duration||0)-.01);
  };
  function invalidate(){serial++;clearTimeout(timer);timer=null;request?.abort();request=null;lastExact='';exactImage=null;}
  function message(exact=false){hint.textContent=exact?'Предпросмотр кадра. Изменения ещё не применены.':failed?'Предпросмотр недоступен. Попробуйте ещё раз или примените изменения.':!state.regions.length?'Предпросмотр без обработки надписей. Изменения ещё не применены.':state.regions.some(r=>(r.mode||'remove')==='remove')?'Предпросмотр в движении — приблизительный. На паузе уточняем кадр.':'Предпросмотр размытия. Изменения ещё не применены.';}
  function draw(){
    if(!active||source.readyState<2||source.seeking)return;
    const limit=!main.paused&&state.regions.some(r=>(r.mode||'remove')==='remove')?640:960;
    const scale=Math.min(1,limit/source.videoWidth),w=Math.round(source.videoWidth*scale),h=Math.round(source.videoHeight*scale);
    if(!w||!h)return;
    if(canvas.width!==w||canvas.height!==h){canvas.width=w;canvas.height=h;scratch.width=w;scratch.height=h;}
    const ctx=canvas.getContext('2d',{willReadFrequently:true}),tmp=scratch.getContext('2d');
    try{
      if(exactImage&&main.paused){ctx.drawImage(exactImage,0,0,w,h);canvas.hidden=false;message(true);return;}
      ctx.drawImage(source,0,0,w,h);
      for(const region of state.regions){
        const x=Math.max(1,Math.floor(region.x*w)),y=Math.max(1,Math.floor(region.y*h));
        const right=Math.min(w-1,Math.ceil((region.x+region.w)*w)),bottom=Math.min(h-1,Math.ceil((region.y+region.h)*h));
        if(right<=x||bottom<=y)continue;
        if(region.mode==='blur'){
          tmp.clearRect(0,0,w,h);tmp.drawImage(canvas,0,0);
          ctx.save();ctx.beginPath();ctx.rect(Math.floor(region.x*w),Math.floor(region.y*h),Math.ceil(region.w*w),Math.ceil(region.h*h));ctx.clip();
          ctx.filter='blur('+((region.strength||15)*scale)+'px)';ctx.drawImage(scratch,0,0);ctx.restore();
        }else{
          // Fast edge interpolation for motion; the paused frame uses real delogo.
          const bw=right-x+2,bh=bottom-y+2,img=ctx.getImageData(x-1,y-1,bw,bh),input=new Uint8ClampedArray(img.data),out=img.data;
          for(let row=1;row<bh-1;row++){
            const wt=1/row,wb=1/(bh-1-row),left=row*bw*4,right=(row*bw+bw-1)*4;
            for(let col=1;col<bw-1;col++){
              const wl=1/col,wr=1/(bw-1-col),total=wl+wr+wt+wb,top=col*4,bottom=((bh-1)*bw+col)*4,pixel=(row*bw+col)*4;
              for(let c=0;c<3;c++)out[pixel+c]=(input[left+c]*wl+input[right+c]*wr+input[top+c]*wt+input[bottom+c]*wb)/total;
            }
          }
          ctx.putImageData(img,x-1,y-1);
        }
      }
      canvas.hidden=false;failed=false;message();
    }catch{canvas.hidden=true;failed=true;message();}
  }
  function exactFrame(){
    if(!active||state.busy||!main.paused||source.seeking||source.readyState<2||!state.regions.some(r=>(r.mode||'remove')==='remove'))return;
    const time=targetTime(),key=JSON.stringify([time.toFixed(2),state.regions]);if(key===lastExact)return;
    clearTimeout(timer);timer=setTimeout(async()=>{
      timer=null;request?.abort();const controller=new AbortController();request=controller;
      const token=++serial;lastExact=key;
      try{
        const response=await fetch('/api/effects/frame/'+state.job,{method:'POST',headers:state.headers,signal:controller.signal,body:JSON.stringify({time,regions:state.regions})});
        if(!response.ok)throw Error('preview');
        const blob=await response.blob();if(token!==serial||!active||!main.paused)return;
        const url=URL.createObjectURL(blob),image=new Image();
        image.onload=()=>{try{if(token===serial&&active&&main.paused){exactImage=image;canvas.getContext('2d').drawImage(image,0,0,canvas.width,canvas.height);canvas.hidden=false;message(true);}}finally{URL.revokeObjectURL(url);}};
        image.onerror=()=>URL.revokeObjectURL(url);image.src=url;
      }catch(error){if(token===serial&&error.name!=='AbortError')hint.textContent='Приблизительный предпросмотр. Уточнить кадр сейчас не удалось; итоговый файл обработает FFmpeg.';}
      finally{if(request===controller)request=null;}
    },450);
  }
  function sync(){
    if(!active)return;
    const time=targetTime();
    if(source.readyState<1)return;
    if(Math.abs(source.currentTime-time)>.12){canvas.hidden=true;source.currentTime=time;return;}
    if(main.paused||state.selecting){source.pause();draw();exactFrame();}
    else source.play().catch(()=>{});
  }
  function animate(now){
    frame=null;if(!active||main.paused)return;
    sync();if(now-lastDraw>40){draw();lastDraw=now;}
    frame=requestAnimationFrame(animate);
  }
  for(const event of ['loadeddata','seeked'])source.addEventListener(event,()=>{sync();draw();exactFrame();});
  source.addEventListener('error',()=>{failed=true;canvas.hidden=true;message();});
  main.addEventListener('play',()=>{invalidate();sync();if(active&&frame===null)frame=requestAnimationFrame(animate);});
  main.addEventListener('pause',()=>{source.pause();cancelAnimationFrame(frame);frame=null;sync();});
  main.addEventListener('seeking',()=>{invalidate();canvas.hidden=true;});
  main.addEventListener('seeked',sync);main.addEventListener('timeupdate',()=>{if(active&&main.paused)sync();});
  return {pause(){source.pause();cancelAnimationFrame(frame);frame=null;sync();},update(){
    const next=readState(),changed=JSON.stringify([next.job,next.regions,next.applied,next.cuts])!==JSON.stringify(state&&[state.job,state.regions,state.applied,state.cuts]);
    state=next;active=!!state.job&&!state.busy&&JSON.stringify(state.regions)!==JSON.stringify(state.applied);
    hint.hidden=!active;
    if(changed)invalidate();
    if(!active){source.pause();cancelAnimationFrame(frame);frame=null;canvas.hidden=true;invalidate();return;}
    message();if(source.getAttribute('src')!==state.original){source.src=state.original;source.load();}
    sync();if(!main.paused&&frame===null)frame=requestAnimationFrame(animate);
  }};
}
