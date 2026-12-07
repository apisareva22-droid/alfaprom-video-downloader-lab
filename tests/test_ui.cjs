const fs = require('node:fs'), vm = require('node:vm'), assert = require('node:assert/strict');
const elements = new Map(), timers = new Map(); let timerId = 0;
function element(id) {
  if (!elements.has(id)) elements.set(id, {
    style:{}, attributes:{}, listeners:{}, hidden:false, value:'', textContent:'', disabled:false,
    currentTime:0, duration:10, paused:true, readyState:2, videoWidth:320, videoHeight:180, children:[],
    getContext() {return {drawImage(){}};},
    classList:{values:new Set(),toggle(name,value){if(value)this.values.add(name);else this.values.delete(name);},contains(name){return this.values.has(name);}},
    addEventListener(name,callback,options) { (this.listeners[name] ||= []).push({callback,options}); },
    setAttribute(name,value) { this.attributes[name]=value; }, removeAttribute(name) { delete this.attributes[name]; },
    replaceChildren() { this.children=[]; }, appendChild(child) { this.children.push(child);child.parent=this; },
    remove() { if(this.parent)this.parent.children=this.parent.children.filter(child=>child!==this); },
    pause() { this.paused=true; }, play() { this.paused=false; return Promise.resolve(); }, load() {}, focus() {},
    setPointerCapture(id) {this.captured=id;}, hasPointerCapture(id) {return this.captured===id;}, releasePointerCapture() {this.captured=null;},
    getBoundingClientRect() { this.boundsReads=(this.boundsReads||0)+1;return {left:0,top:0,width:100,height:100}; },
  });
  return elements.get(id);
}
const context = vm.createContext({
  document:{getElementById:element,createElement:()=>element('box'+Math.random())},
  setTimeout:(callback,ms)=>{timers.set(++timerId,{callback,ms});return timerId;},
  clearTimeout:id=>timers.delete(id), fetch:null,
});
vm.runInContext(fs.readFileSync('static/editor.js','utf8'),context);
const run = code => vm.runInContext(code,context);
const plain = code => JSON.parse(JSON.stringify(run(code)));
let payloads=[];
function successful() {
  context.fetch=async(url,options)=>{
    if(options?.method==='POST'){payloads.push(JSON.parse(options.body));return {ok:true,json:async()=>({status:'processing'})};}
    return {ok:true,json:async()=>({status:'ready',progress:100,preview:'/stream?version=abc',download:'/file?version=abc'})};
  };
}
(async()=>{
  // A second selection crossing an existing splice maps to original time.
  run('setControlsHidden(true)');assert.equal(element('frame').classList.contains('controls-hidden'),true);
  assert.equal(element('toggle-controls').attributes['aria-label'],'Показать управление');
  element('toggle-controls').onclick();assert.equal(element('frame').classList.contains('controls-hidden'),false);
  assert.deepEqual(plain('mapSelection(2,4,10,[{start:3,end:5}])'),[{start:2,end:6}]);
  assert.deepEqual(plain('mapSelection(4,5,10,[{start:1,end:2}])'),[{start:1,end:2},{start:5,end:6}]);
  assert.deepEqual(plain('remainingRanges(10,[{start:0,end:1},{start:9,end:10}])'),[{start:1,end:9}]);
  successful();run("job='test';originalDuration=10;currentDownload='/original';openTrim();markSelection();rangeStart=1;rangeEnd=2;renderRange()");
  assert.equal(payloads.length,0);
  element('video').currentTime=5;run('markSelection()');
  assert.deepEqual(plain('draftCuts')[1],{start:9,end:10});
  run('markSelection()');assert.ok(plain('draftCuts')[2].end<9);assert.equal(payloads.length,0);
  await run('undoCut()');run('rangeStart=5;rangeEnd=6;renderRange()');
  assert.equal(payloads.length,0);assert.deepEqual(plain('draftCuts'),[{start:1,end:2},{start:5,end:6}]);
  assert.equal(element('cut-list').children.length,2);assert.equal(element('cut-markers').children.length,2);
  // Every selected range is skipped, and switching ranges edits the chosen one.
  element('video').paused=false;element('video').currentTime=1.2;run('previewSkip()');assert.equal(element('video').currentTime,2.001);
  element('video').currentTime=5.2;run('previewSkip()');assert.equal(element('video').currentTime,6.001);
  element('video').paused=true;element('video').currentTime=5.2;run('previewSkip()');assert.equal(element('video').currentTime,5.2);
  run('selectCut(0);moveEdge("end",2.5);cancelPendingSeek()');assert.equal(plain('draftCuts')[0].end,2.5);
  // Closing/reopening and switching to watermark mode keep all selections.
  run('cancelTrim();openTrim()');assert.equal(plain('draftCuts').length,2);
  run('setSelecting(true);setSelecting(false);openTrim()');assert.equal(plain('draftCuts').length,2);
  await run('undoCut()');assert.deepEqual(plain('draftCuts'),[{start:5,end:6}]);assert.equal(payloads.length,0);
  run('markSelection();rangeStart=1;rangeEnd=2;renderRange()');
  await run('commitSelection()');assert.equal(payloads.length,1);
  assert.deepEqual(payloads.at(-1).cuts,[{start:1,end:2},{start:5,end:6}]);assert.deepEqual(plain('draftCuts'),[]);
  assert.equal(element('video').src,'/stream?version=abc&v=1&password=');assert.equal(element('download').href,'/file?version=abc&v=1&password=');
  // A further batch maps its shortened playback time back to the original.
  run('openTrim();markSelection();rangeStart=0;rangeEnd=2;renderRange()');await run('commitSelection()');
  assert.deepEqual(payloads.at(-1).cuts,[{start:0,end:3},{start:5,end:6}]);
  await run('undoCut()');assert.deepEqual(plain('cuts'),[{start:1,end:2},{start:5,end:6}]);
  await run('undoCut()');assert.deepEqual(plain('cuts'),[]);
  const before=plain('({cuts,history,currentDownload})');
  run('openTrim();markSelection();rangeStart=2;rangeEnd=3;renderRange()');
  context.fetch=async()=>({ok:false,json:async()=>({error:'Ошибка теста'})});await run('commitSelection()');
  assert.deepEqual(plain('({cuts,history,currentDownload})'),before);assert.equal(plain('draftCuts').length,1);
  assert.equal(run('busy'),false);assert.match(element('editstatus').textContent,/Предыдущее видео/);
  successful();let count=payloads.length;
  run('rangeStart=0;rangeEnd=10;renderRange()');await run('commitSelection()');assert.equal(payloads.length,count);
  // Overlapping ranges skip as a union and cannot cause a backwards jump.
  run('draftCuts=[{start:1,end:3},{start:2,end:4}];selectCut(0)');
  element('video').paused=false;element('video').currentTime=1.5;run('previewSkip()');assert.equal(element('video').currentTime,4.001);
  await run('commitSelection()');assert.deepEqual(payloads.at(-1).cuts,[{start:1,end:4}]);
  // A watermark-only update does not silently apply or discard pending cuts.
  run('openTrim();markSelection();regions=[{x:.1,y:.1,w:.2,h:.2,mode:"blur",strength:20}];selectedRegion=0;renderRegions()');
  assert.equal(element('region-mode').value,'blur');assert.equal(element('blur-strength').value,'20');
  const resizedEffect=plain('adjustRegion(regions[0],{x:.3,y:.3},{x:.4,y:.4},"se",{width:100,height:100})');
  assert.equal(resizedEffect.mode,'blur');assert.equal(resizedEffect.strength,20);
  element('region-mode').value='remove';run('updateRegionEffect()');assert.equal(plain('regions')[0].mode,'remove');
  element('region-mode').value='blur';element('blur-strength').value='25';run('updateRegionEffect()');
  await element('apply-regions').onclick();assert.equal(plain('draftCuts').length,1);assert.equal(payloads.at(-1).regions[0].strength,25);
  run('regions=[];renderRegions()');assert.equal(element('apply-regions').disabled,false);assert.equal(element('download').attributes['aria-disabled'],'true');
  await element('apply-regions').onclick();assert.deepEqual(plain('appliedRegions'),[]);
  run('clearSelection()');
  // Ignore failures from the previous task after changing videos.
  let rejectOld;context.fetch=()=>new Promise((resolve,reject)=>rejectOld=reject);
  const old=run('pollEdit(job,generation)');run("generation++;job='new'");
  element('editstatus').textContent='new task';rejectOld(Error('old error'));await old;
  assert.equal(element('editstatus').textContent,'new task');
  element('url').value='https://example.com/video.mp4';
  context.fetch=async()=>({ok:true,json:async()=>({id:'fresh',status:'ready',download:'/original'})});
  await run('start()');assert.deepEqual(plain('cuts'),[]);assert.deepEqual(plain('history'),[]);assert.equal(run('busy'),false);
  assert.equal(element('go').hidden,true);
  for(const listener of element('url').listeners.paste)listener.callback({clipboardData:{getData:()=>element('url').value}});
  assert.equal(element('go').hidden,false);assert.equal(element('go').disabled,false);
  await run('start()');assert.equal(element('go').hidden,true);
  element('url').value='https://example.com/another.mp4';
  for(const listener of element('url').listeners.input)listener.callback();
  assert.equal(element('go').hidden,false);
  element('url').value='';for(const listener of element('url').listeners.input)listener.callback();
  assert.equal(element('go').hidden,true);
  // Watermark selection owns the paused player and draws before pointer release.
  const dispatchRegion=(name,x,y,id=7)=>{for(const listener of element('regions-layer').listeners[name])listener.callback({clientX:x,clientY:y,pointerId:id,button:0,preventDefault(){},stopPropagation(){}});};
  const requestCount=payloads.length;
  element('video').paused=false;run('setSelecting(true)');
  assert.equal(element('video').paused,true);
  assert.equal(element('frame').classList.contains('region-selection'),true);
  assert.equal(element('trim-editor').hidden,true);
  assert.equal(element('regions-layer').hidden,false);
  assert.equal(element('selection-frame').hidden,false);assert.equal(element('video').hidden,true);
  dispatchRegion('pointerdown',20,10);
  const boundsReads=element('selection-frame').boundsReads;
  dispatchRegion('pointermove',60,50);
  assert.equal(element('regions-layer').children.at(-1).style.width,'40%');
  assert.equal(element('regions-layer').children.at(-1).style.height,'40%');
  assert.equal(element('selection-frame').boundsReads,boundsReads);
  assert.deepEqual(plain('regions'),[]);
  dispatchRegion('pointerup',60,50);
  assert.equal(element('region-mode').disabled,false);assert.equal(element('blur-strength').disabled,false);
  assert.deepEqual(plain('regions'),[{x:.2,y:.1,w:.39999999999999997,h:.4}]);
  assert.equal(element('regions-layer').captured,null);
  // A cancelled drag and leaving the mode discard only the draft rectangle.
  dispatchRegion('pointerdown',70,70);dispatchRegion('pointermove',90,90);
  dispatchRegion('pointercancel',90,90);
  assert.equal(plain('regions').length,1);assert.equal(element('regions-layer').children.length,1);
  dispatchRegion('pointerdown',70,70);dispatchRegion('pointermove',90,90);run('setSelecting(false)');
  assert.equal(element('frame').classList.contains('region-selection'),false);
  assert.equal(element('regions-layer').hidden,true);assert.equal(element('regions-layer').children.length,1);
  assert.equal(element('selection-frame').hidden,true);assert.equal(element('video').hidden,false);
  assert.equal(element('video').paused,true);assert.equal(payloads.length,requestCount);
  // Editing a selected rectangle changes only that rectangle, with live feedback.
  run('setSelecting(true)');
  dispatchRegion('pointerdown',40,30);dispatchRegion('pointermove',50,40);
  assert.equal(plain('regions')[0].x,.2); // Not committed until pointer release.
  dispatchRegion('pointerup',50,40);
  assert.ok(Math.abs(plain('regions')[0].x-.3)<1e-8);
  assert.ok(Math.abs(plain('regions')[0].y-.2)<1e-8);
  dispatchRegion('pointerdown',70,60);dispatchRegion('pointermove',90,90);dispatchRegion('pointerup',90,90);
  assert.ok(Math.abs(plain('regions')[0].w-.6)<1e-8);
  assert.ok(Math.abs(plain('regions')[0].h-.7)<1e-8);
  const resized=plain('regions')[0];
  // Cancellation restores the existing rectangle, not the dragged preview.
  dispatchRegion('pointerdown',60,55);dispatchRegion('pointermove',50,45);dispatchRegion('pointercancel',50,45);
  assert.deepEqual(plain('regions')[0],resized);
  dispatchRegion('pointerdown',1,1);dispatchRegion('pointermove',15,15);dispatchRegion('pointerup',15,15);
  const survivor=plain('regions')[1];assert.equal(plain('regions').length,2);
  element('region-list').children[0].onclick();assert.equal(run('selectedRegion'),0);
  run('deleteSelectedRegion()');assert.deepEqual(plain('regions'),[survivor]);
  run('deleteSelectedRegion()');assert.deepEqual(plain('regions'),[]);assert.equal(element('delete-region').disabled,true);
  // Moving/resizing must stay inside the image and never invert a rectangle.
  assert.deepEqual(plain('adjustRegion({x:.2,y:.2,w:.3,h:.3},{x:.3,y:.3},{x:2,y:2},null,{width:100,height:100})'),{x:.7,y:.7,w:.3,h:.3});
  const minimum=plain('adjustRegion({x:.2,y:.2,w:.3,h:.3},{x:.5,y:.5},{x:0,y:0},"se",{width:100,height:100})');
  assert.ok(minimum.w>=.019999&&minimum.h>=.019999);
  assert.equal(payloads.length,requestCount);
  // One hit-test source controls the cursor; it stays locked during a drag.
  assert.equal(run('cursorForHit(null)'),'crosshair');
  assert.equal(run('cursorForHit({edge:null})'),'move');
  for(const [edge,cursor] of Object.entries({n:'ns-resize',s:'ns-resize',e:'ew-resize',w:'ew-resize',nw:'nwse-resize',se:'nwse-resize',ne:'nesw-resize',sw:'nesw-resize'}))assert.equal(run('cursorForHit({edge:'+JSON.stringify(edge)+'})'),cursor);
  run('regions=[{x:.2,y:.2,w:.4,h:.5}];selectedRegion=0;setSelecting(true)');
  dispatchRegion('pointermove',5,5);assert.equal(element('regions-layer').style.cursor,'crosshair');
  dispatchRegion('pointermove',40,45);assert.equal(element('regions-layer').style.cursor,'move');
  dispatchRegion('pointermove',60,70);assert.equal(element('regions-layer').style.cursor,'nwse-resize');
  dispatchRegion('pointerdown',60,70);dispatchRegion('pointermove',90,90);
  assert.equal(element('regions-layer').style.cursor,'nwse-resize');dispatchRegion('pointerup',90,90);
  run('setSelecting(false);cuts=[];originalDuration=10;hasSelection=false');
  // Dragging the playback line performs a single seek on release and resumes playback.
  let position=1,writes=0;Object.defineProperty(element('video'),'currentTime',{configurable:true,get:()=>position,set:value=>{position=value;writes++;}});
  const fire=(id,name,x)=>{for(const listener of element(id).listeners[name])listener.callback({clientX:x,clientY:0,pointerId:11,preventDefault(){},stopPropagation(){}});};
  element('video').paused=false;
  fire('timeline','pointerdown',10);fire('timeline','pointermove',40);fire('timeline','pointermove',80);
  assert.equal(writes,0);assert.equal(element('video').currentTime,1);
  fire('timeline','pointerup',80);assert.equal(writes,1);assert.equal(element('video').currentTime,8);assert.equal(element('video').paused,false);
  const beforeCancel=writes;fire('timeline','pointerdown',20);fire('timeline','pointermove',30);fire('timeline','pointercancel',30);
  assert.equal(writes,beforeCancel);assert.equal(element('video').currentTime,8);
  run('hasSelection=true;rangeStart=1;rangeEnd=3');writes=0;
  fire('cut-end','pointerdown',30);fire('cut-end','pointermove',40);fire('cut-end','pointermove',50);
  assert.equal(writes,0);fire('cut-end','pointerup',50);assert.equal(writes,1);assert.equal(element('video').currentTime,5);
  run('scheduleSeek(6);scheduleSeek(7)');assert.equal(timers.size,1);
  const scheduled=[...timers.values()][0];timers.clear();scheduled.callback();assert.equal(element('video').currentTime,7);assert.equal(writes,2);
  console.log('PASS: batch cuts, single submission, mapping, individual undo, boundary edits, multi-skip, failure recovery, per-region effects, cursor and seek regressions');
  // Pausing cancels pending autoplay after a seek and a slow initial play promise.
  run('playbackRequested=false;scheduleSeek(8,true)');element('video').paused=true;
  element('play-pause').onclick();assert.equal(timers.size,0);assert.equal(element('video').paused,true);
  const normalPlay=element('video').play;let finishPlay;
  element('video').play=()=>new Promise(resolve=>{finishPlay=()=>{element('video').paused=false;resolve();};});
  run('requestPlay()');assert.equal(element('play-pause').attributes['aria-label'],'Пауза');
  element('play-pause').onclick();finishPlay();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(element('video').paused,true);assert.equal(run('playbackRequested'),false);element('video').play=normalPlay;
  // One apply carries every region and exposes its progress next to the clicked button.
  run("regions=[{x:.1,y:.1,w:.2,h:.2},{x:.6,y:.6,w:.2,h:.2}];job='batch';busy=false;renderRegions()");
  assert.equal(element('apply-regions').textContent,'Применить ко всем рамкам (2)');
  let finishRequest;context.fetch=async(url,options)=>{
    if(options?.method==='POST'){payloads.push(JSON.parse(options.body));return new Promise(resolve=>finishRequest=()=>resolve({ok:true,json:async()=>({status:'processing'})}));}
    return {ok:true,json:async()=>({status:'processing',progress:37})};
  };
  const pending=element('apply-regions').onclick();assert.equal(element('regions-feedback').hidden,false);
  assert.equal(payloads.at(-1).regions.length,2);finishRequest();await pending;
  assert.equal(element('regions-progress').value,37);assert.match(element('apply-regions').textContent,/37%/);
  run('generation++;reset()');
  console.log('PASS: distinct tail selections, cancel queued play/seek, all-region request, visible progress beside apply');
})().catch(error=>{console.error(error);process.exitCode=1;});
