const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const nodes=new Map(),timers=new Map(),frames=new Map(),filters=[],images=[];let sequence=0,fetches=[],resolveFrame;
const ctx={filter:'none',drawImage(image){filters.push(this.filter);images.push(image);},clearRect(){},save(){},restore(){this.filter='none';},beginPath(){},rect(){},clip(){},getImageData(x,y,w,h){return {data:new Uint8ClampedArray(w*h*4).fill(50)};},putImageData(){}};
function node(id){if(!nodes.has(id))nodes.set(id,{hidden:true,attributes:{},listeners:{},currentTime:0,duration:10,paused:true,readyState:2,seeking:false,videoWidth:320,videoHeight:180,
  getAttribute(key){return this.attributes[key]??null;},getContext(){return ctx;},load(){},pause(){this.paused=true;},play(){this.paused=false;return Promise.resolve();},
  set src(value){this.attributes.src=value;},addEventListener(name,fn){(this.listeners[name]||=[]).push(fn);},
});return nodes.get(id);}
const context=vm.createContext({document:{getElementById:node,createElement:()=>node('scratch')},Uint8ClampedArray,AbortController,
  setTimeout(fn){timers.set(++sequence,fn);return sequence;},clearTimeout(id){timers.delete(id);},
  requestAnimationFrame(fn){frames.set(++sequence,fn);return sequence;},cancelAnimationFrame(id){frames.delete(id);},
  fetch:async(url,options)=>{fetches.push({url,options});return new Promise(resolve=>resolveFrame=resolve);},
  URL:{createObjectURL:()=>'/exact-image',revokeObjectURL(){}},Image:class{set src(value){this.onload();}},
});
vm.runInContext(fs.readFileSync('static/effects.js','utf8'),context);
const run=code=>vm.runInContext(code,context),fire=(id,event)=>{for(const fn of node(id).listeners[event]||[])fn();};
(async()=>{
  run("let state={job:'j',original:'/original',regions:[{x:.2,y:.2,w:.3,h:.3,mode:'blur',strength:5}],applied:[],cuts:[],ranges:[{start:0,end:10}],headers:{},busy:false,selecting:false};let preview=createEffectPreview(()=>JSON.parse(JSON.stringify(state)));preview.update()");
  assert.equal(node('effects-preview').hidden,false);assert.ok(filters.includes('blur(5px)'));assert.equal(fetches.length,0);
  run('state.regions[0].strength=25;preview.update()');assert.ok(filters.includes('blur(25px)'));
  // Cut playback time must seek the original source, rather than blur an already edited result.
  node('video').currentTime=3;run('state.ranges=[{start:0,end:2},{start:4,end:10}];state.cuts=[{start:2,end:4}];preview.update()');
  assert.equal(node('effects-source').currentTime,5);
  fire('effects-source','seeked');assert.equal(node('effects-preview').hidden,false);
  // Deletion starts one paused-frame request; changing modes cancels and rejects its late image.
  run("state.regions[0].mode='remove';preview.update()");assert.equal(timers.size,1);
  const callback=[...timers.values()][0];timers.clear();callback();assert.equal(fetches.length,1);
  assert.equal(fetches[0].url,'/api/effects/frame/j');assert.equal(JSON.parse(fetches[0].options.body).time,5);
  run("state.regions[0].mode='blur';preview.update()");assert.equal(fetches[0].options.signal.aborted,true);
  const count=images.length;resolveFrame({ok:true,blob:async()=>({})});await new Promise(resolve=>setImmediate(resolve));assert.equal(images.length,count);
  node('video').paused=false;fire('video','play');assert.equal(node('effects-source').paused,false);assert.equal(frames.size,1);
  node('video').paused=true;fire('video','pause');assert.equal(node('effects-source').paused,true);assert.equal(frames.size,0);
  node('effects-source').paused=false;run('preview.pause()');assert.equal(node('effects-source').paused,true);
  // Saving hides the draft overlay; deleting saved regions previews the unprocessed original.
  run('state.applied=state.regions.map(r=>({...r}));preview.update()');assert.equal(node('effects-preview').hidden,true);
  run('state.regions=[];preview.update()');assert.equal(node('effects-preview').hidden,false);
  run('state.job=null;preview.update()');assert.equal(node('effects-preview').hidden,true);assert.equal(timers.size,0);
  console.log('PASS: immediate strength preview, original-time mapping, stale-frame cancellation, play/pause, apply and clear');
})().catch(error=>{console.error(error);process.exitCode=1;});
