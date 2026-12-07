'use strict';
const el = id => document.getElementById(id);
const player = () => el('video');
const password = () => el('pw').value || '';
const auth = () => ({'Content-Type': 'application/json', 'X-ALFAPROM-PASSWORD': password()});
let job = null, generation = 0, pollTimer, editTimer;
let busy = false, originalDuration = 0, cuts = [], history = [], regions = [];
let rangeStart = 0, rangeEnd = 0, dragging = null, selecting = false, regionDrag = null;
let pendingEdit = null, revision = 0, currentMedia = '', currentDownload = '';
let hasSelection = false, trackDrag = null, previewNeedsStart = false;
let playbackFrame = null;
let regionDraft = null;
let selectedRegion = -1;
let draftCuts = [], selectedCut = -1;
let appliedRegions=[],effectPreview=null;
function refreshEffectPreview(){effectPreview?.update();}
function hasEffectChanges(){return JSON.stringify(regions)!==JSON.stringify(appliedRegions);}
function setControlsHidden(hidden){
  el('frame').classList.toggle('controls-hidden',hidden);
  const label=hidden?'Показать управление':'Скрыть управление';
  el('toggle-controls').setAttribute('aria-label',label);
  el('toggle-controls').setAttribute('title',label);
  el('toggle-controls').setAttribute('aria-expanded',String(!hidden));
}
let seekTimer = null, pendingSeek = null, seekResume = false;
let playbackRequested=false,playRequestSerial=0;
function pausePlayback(){
  playbackRequested=false;playRequestSerial++;cancelPendingSeek();player().pause();effectPreview?.pause();syncPlayback();
}
function updateEditProgress(value,message){
  el('progress').value=value;el('regions-progress').value=value;
  if(busy&&value===0){el('progress').removeAttribute('value');el('regions-progress').removeAttribute('value');}
  el('editstatus').textContent=message;el('regions-editstatus').textContent=message;
  if(busy&&pendingEdit?.regionAction)el('apply-regions').textContent='Обрабатываем все рамки… '+value+'%';
}
const MIN_KEEP = .1;
const clock = value => { const t = Math.max(0, value || 0); return Math.floor(t / 60) + ':' + (t % 60).toFixed(1).padStart(4, '0'); };
const mediaUrl = url => url + (url.includes('?')?'&':'?') + 'v=' + revision + '&password=' + encodeURIComponent(password());
async function requestJson(url, options) {
  const response = await fetch(url, options);
  let data;
  try { data = await response.json(); } catch { throw Error('Сервис временно не отвечает. Попробуйте ещё раз.'); }
  if (!response.ok) throw Error(data.error || 'Не удалось выполнить действие. Попробуйте ещё раз.');
  return data;
}

// All intervals stay in original time. Repeated edits never encode a previous result.
function mergeCuts(intervals) {
  const merged = [];
  intervals.map(c => ({start:c.start, end:c.end})).sort((a,b) => a.start-b.start).forEach(cut => {
    const last = merged[merged.length-1];
    if (last && cut.start <= last.end + .000001) last.end = Math.max(last.end, cut.end);
    else merged.push(cut);
  });
  return merged;
}
function remainingRanges(duration, removed) {
  const result = []; let cursor = 0;
  for (const cut of mergeCuts(removed)) {
    if (cut.start-cursor >= .05) result.push({start:cursor, end:cut.start});
    cursor = Math.max(cursor, cut.end);
  }
  if (duration-cursor >= .05) result.push({start:cursor, end:duration});
  return result;
}
function displayedDuration() { return remainingRanges(originalDuration, cuts).reduce((sum,r) => sum+r.end-r.start,0); }
function mapSelection(start, end, duration, removed) {
  const result = []; let offset = 0;
  for (const kept of remainingRanges(duration, removed)) {
    const length = kept.end-kept.start;
    const from = Math.max(start, offset), to = Math.min(end, offset+length);
    if (to-from > .000001) result.push({start:kept.start+from-offset, end:kept.start+to-offset});
    offset += length;
  }
  // Expand sub-frame slivers at a splice to keep server validation deterministic.
  return mergeCuts([...removed, ...result]);
}
function setBusy(value) {
  busy = value;
  ['delete-fragment','mark-selection','select-regions','clear-regions','apply-regions','add-fragment'].forEach(id => el(id).disabled=value);
  el('delete-fragment').disabled=value||selecting;
  el('confirm-cut').disabled=value||!draftCuts.length;
  el('add-fragment').hidden=!draftCuts.length;el('mark-selection').hidden=!!draftCuts.length;
  el('add-fragment').disabled=value||draftCuts.length>=20;
  for(const button of el('cut-list').children)button.disabled=value;
  el('undo').disabled=value||(!draftCuts.length&&!history.length);
  el('undo').textContent=draftCuts.length?'Отменить выбранный фрагмент':'Отменить обрезку';
  el('region-mode').disabled=value||selectedRegion<0;
  el('blur-strength').disabled=value||selectedRegion<0;
  el('play-pause').disabled=value;
  el('apply-regions').disabled = value || (!regions.length&&!appliedRegions.length);
  el('delete-region').disabled=value||!selecting||selectedRegion<0;
  for(const button of el('region-list').children)button.disabled=value;
  el('download').setAttribute('aria-disabled', String(value||draftCuts.length>0||hasEffectChanges()));
  if (value||draftCuts.length>0||hasEffectChanges()) el('download').removeAttribute('href');
  else if (currentDownload) el('download').href = currentDownload;
  el('progress').hidden = !value;
  el('regions-feedback').hidden=!value||!pendingEdit?.regionAction;
  if(!value)el('apply-regions').textContent=regions.length?'Применить ко всем рамкам ('+regions.length+')':'Применить к видео';
  refreshEffectPreview();
}
function cancelTrim() {
  dragging=null; trackDrag=null;
  hasSelection=false;
  ['cut-selection','cut-start','cut-end','cut-description'].forEach(id=>el(id).hidden=true);
  el('trim-editor').hidden=true;
}
function clearSelection() {
  draftCuts=[];selectedCut=-1;hasSelection=false;previewNeedsStart=false;
  ['cut-selection','cut-start','cut-end','cut-description'].forEach(id=>el(id).hidden=true);
  renderDrafts();setBusy(busy);
}
function renderDrafts() {
  el('cut-list').replaceChildren();el('cut-markers').replaceChildren();
  const duration=displayedDuration();
  draftCuts.forEach((cut,index)=>{
    const button=document.createElement('button');button.className='secondary';
    button.textContent='Фрагмент '+(index+1)+': '+clock(cut.start)+' — '+clock(cut.end);
    button.setAttribute('aria-pressed',String(index===selectedCut));button.disabled=busy;
    button.onclick=()=>{if(!busy)selectCut(index);};el('cut-list').appendChild(button);
    const marker=document.createElement('div');marker.className='cut-marker';
    Object.assign(marker.style,{left:cut.start/duration*100+'%',width:(cut.end-cut.start)/duration*100+'%'});
    el('cut-markers').appendChild(marker);
  });
}
function selectCut(index) {
  selectedCut=index;hasSelection=index>=0&&index<draftCuts.length;
  ['cut-selection','cut-start','cut-end','cut-description'].forEach(id=>el(id).hidden=!hasSelection);
  if(hasSelection){rangeStart=draftCuts[index].start;rangeEnd=draftCuts[index].end;renderRange();}
  else renderDrafts();
  setBusy(busy);
}
function setSelecting(value) {
  if(value) {
    cancelPendingSeek();
    pausePlayback();
    if(player().readyState<2){el('regions-info').textContent='Дождитесь появления кадра и повторите выделение.';return;}
    const snapshot=el('selection-frame');
    snapshot.width=player().videoWidth;snapshot.height=player().videoHeight;
    try { snapshot.getContext('2d').drawImage(player(),0,0,snapshot.width,snapshot.height); }
    catch { el('regions-info').textContent='Кадр ещё загружается. Повторите выделение через секунду.';return; }
  }
  cancelRegionDrag();
  selecting=value;
  if(value) { pausePlayback(); cancelTrim(); }
  el('selection-frame').hidden=!value;
  player().hidden=value;
  el('frame').classList.toggle('region-selection',value);
  el('regions-layer').hidden=!value;
  el('regions-layer').style.cursor='crosshair';
  el('select-regions').textContent=value?'Закончить выделение':'Выделить надпись';
  player().controls=false;
  renderRegions();
  setBusy(busy);
}
function reset() {
  cancelPendingSeek();showMediaLoading('');
  clearTimeout(pollTimer); clearTimeout(editTimer);
  clearSelection();job=null; cuts=[]; history=[]; regions=[];appliedRegions=[]; selectedRegion=-1; originalDuration=0; pendingEdit=null;
  setControlsHidden(false);
  currentMedia=''; currentDownload=''; revision=0;
  cancelTrim(); setSelecting(false); renderRegions(); setBusy(false);
  el('tools').hidden=true;
  el('editstatus').textContent=''; el('player-title').textContent='Ваше видео';
  pausePlayback(); player().removeAttribute('src'); player().load();syncPlayback();
}
async function start() {
  const url=el('url').value.trim();
  if(!url) { el('status').textContent='Вставьте ссылку на видео.'; return; }
  const token=++generation; reset(); el('go').disabled=true; el('go').hidden=true;el('download-fill').style.width='0%';
  el('status').textContent='Скачиваем видео…';
  try {
    const data=await requestJson('/api/download',{method:'POST',headers:auth(),body:JSON.stringify({url})});
    if(token!==generation)return;
    job=data.id; await pollDownload(job,token);
  } catch(error) { if(token!==generation)return; el('status').textContent=error.message; el('go').disabled=false; }
}
async function pollDownload(id,token) {
  try {
    const data=await requestJson('/api/status/'+id);
    if(token!==generation||id!==job)return;
    el('download-fill').style.width=(data.progress||0)+'%';
    if(data.status==='ready') {
      el('status').textContent='Видео скачано. Посмотрите его и уберите лишнее.';
      el('tools').hidden=false; el('go').disabled=false;
      currentMedia=mediaUrl('/api/stream/'+id); currentDownload=mediaUrl(data.download);
      player().src=currentMedia; player().load();
      el('original').href=currentDownload; el('download').href=currentDownload;
      return;
    }
    if(data.status==='error')throw Error('Не удалось скачать видео. Проверьте ссылку и попробуйте ещё раз.');
    el('status').textContent=data.status==='queued'?'Видео ждёт своей очереди…':data.status==='converting'?'Готовим видео для просмотра…':'Скачиваем видео… '+(data.progress||0)+'%';
    pollTimer=setTimeout(()=>pollDownload(id,token),1500);
  }catch(error){if(token!==generation||id!==job)return;el('status').textContent=error.message;el('go').disabled=false;}
}
function openTrim() {
  if(busy||!originalDuration||!Number.isFinite(player().duration))return;
  setSelecting(false);
  setControlsHidden(false);
  el('trim-editor').hidden=false;
  el('trim-hint').textContent='Выделите ненужные участки. Когда всё отмечено, нажмите «Обрезать видео».';
  selectCut(selectedCut);
}
function markSelection() {
  if(busy||el('trim-editor').hidden||draftCuts.length>=20)return;
  pausePlayback();
  const duration=displayedDuration();
  if(duration<.2){el('editstatus').textContent='Видео слишком короткое для удаления фрагмента.';return;}
  const additional=draftCuts.length>0,length=Math.max(.1,Math.min(5,duration*.1));
  if(additional){
    const occupied=draftCuts.map(c=>({start:Math.max(0,c.start-.1),end:Math.min(duration,c.end+.1)}));
    const free=remainingRanges(duration,occupied).filter(r=>r.end-r.start>=.1);
    if(!free.length){el('trim-hint').textContent='Нет свободного места для нового фрагмента. Уменьшите или отмените одно из выделений.';return;}
    const last=free[free.length-1];rangeEnd=last.end;rangeStart=Math.max(last.start,rangeEnd-length);
  }else{
    rangeStart=Math.max(0,Math.min(player().currentTime,duration-.2));rangeEnd=Math.min(duration,rangeStart+length);
  }
  draftCuts.push({start:rangeStart,end:rangeEnd});selectedCut=draftCuts.length-1;
  hasSelection=true;
  setBusy(busy);
  ['cut-selection','cut-start','cut-end','cut-description'].forEach(id=>el(id).hidden=false);
  el('confirm-cut').disabled=false;el('undo').disabled=false;
  el('trim-hint').textContent='Выделите участок на линии или передвиньте его края. Нажмите ▶: при просмотре этот участок будет пропущен.';
  renderRange();
  if(additional)commitSeek(rangeStart,false);
}
function renderRange() {
  previewNeedsStart=true;
  if(hasSelection&&selectedCut>=0)draftCuts[selectedCut]={start:rangeStart,end:rangeEnd};
  renderDrafts();
  const duration=displayedDuration();
  if(!duration)return;
  el('cut-selection').style.left=rangeStart/duration*100+'%';
  el('cut-selection').style.width=(rangeEnd-rangeStart)/duration*100+'%';
  for(const [id,value] of [['cut-start',rangeStart],['cut-end',rangeEnd]]) {
    el(id).style.left=value/duration*100+'%';
    el(id).setAttribute('aria-valuemax',duration.toFixed(2));
    el(id).setAttribute('aria-valuenow',value.toFixed(2));
    el(id).setAttribute('aria-valuetext',clock(value));
  }
  el('timeline-end').textContent=clock(duration);
  el('cut-description').textContent='Пропустим при просмотре '+clock(rangeStart)+' — '+clock(rangeEnd)+'. Можно добавить ещё фрагмент или нажать «Обрезать видео».';
}
function moveEdge(edge,value) {
  const duration=displayedDuration();
  if(edge==='start')rangeStart=Math.max(0,Math.min(value,rangeEnd-.05));
  else rangeEnd=Math.min(duration,Math.max(value,rangeStart+.05));
  if(!dragging)scheduleSeek(edge==='start'?rangeStart:rangeEnd,false);
  renderRange();
}
async function commitSelection() {
  if(busy||!draftCuts.length||el('trim-editor').hidden)return;
  if(draftCuts.some(c=>c.end-c.start<.049999)){el('trim-hint').textContent='Растяните слишком короткий фрагмент за его края.';return;}
  const next=mergeCuts(draftCuts.flatMap(c=>mapSelection(c.start,c.end,originalDuration,cuts)));
  if(remainingRanges(originalDuration,next).reduce((sum,r)=>sum+r.end-r.start,0)<MIN_KEEP){el('trim-hint').textContent='Оставьте хотя бы небольшой кусочек видео.';return;}
  if(next.length>20){el('trim-hint').textContent='Можно вырезать до 20 фрагментов за раз.';return;}
  await processEdit({cuts:next,regions:regions.map(r=>({...r})),history:[...history,cuts.map(c=>({...c}))],seek:0,applyCuts:true,message:'Все отмеченные фрагменты вырезаны. Можно скачать готовое видео.'});
}
async function undoCut() {
  if(busy)return;
  if(draftCuts.length){draftCuts.splice(selectedCut>=0?selectedCut:draftCuts.length-1,1);selectCut(Math.min(selectedCut,draftCuts.length-1));return;}
  if(!history.length)return;
  await processEdit({cuts:history[history.length-1],regions:regions.map(r=>({...r})),history:history.slice(0,-1),seek:0,applyCuts:true,message:'Последняя обрезка отменена.'});
}
async function processEdit(candidate) {
  if(busy||!job)return;
  cancelPendingSeek();
  setSelecting(false);pausePlayback();
  const id=job,token=generation;pendingEdit=candidate;setBusy(true);
  el('regions-progress').hidden=false;
  updateEditProgress(0,candidate.regionAction?'Обрабатываем все рамки ('+candidate.regions.length+')…':'Обновляем видео…');
  try {
    await requestJson('/api/edit/'+id,{method:'POST',headers:auth(),body:JSON.stringify({regions:candidate.regions,cuts:candidate.cuts})});
    if(token!==generation||id!==job)return;
    await pollEdit(id,token);
  }catch(error){if(token!==generation||id!==job)return;editFailed(error);}
}
function editFailed(error) {
  const regionAction=pendingEdit?.regionAction;
  pendingEdit=null;setBusy(false);
  updateEditProgress(0,error.message+' Предыдущее видео осталось в проигрывателе.');
  el('regions-feedback').hidden=!regionAction;el('regions-progress').hidden=true;
}
async function pollEdit(id,token) {
  try {
    const data=await requestJson('/api/edit/status/'+id,{headers:auth()});
    if(token!==generation||id!==job)return;
    if(data.status==='processing') { updateEditProgress(data.progress||0,(pendingEdit?.regionAction?'Обрабатываем все рамки… ':'Обновляем видео… ')+(data.progress||0)+'%');editTimer=setTimeout(()=>pollEdit(id,token),1000);return; }
    if(data.status!=='ready')throw Error(data.error||'Не удалось изменить видео. Попробуйте ещё раз.');
    const completed=pendingEdit;
    cuts=completed.cuts.map(c=>({...c}));appliedRegions=completed.regions.map(r=>({...r}));history=completed.history;pendingEdit=null;revision++;
    if(completed.applyCuts)clearSelection();
    currentMedia=mediaUrl(data.preview);currentDownload=mediaUrl(data.download);
    player().src=currentMedia;
    player().addEventListener('loadedmetadata',()=>{if(token===generation&&id===job)player().currentTime=Math.max(0,Math.min(completed.seek,player().duration-.01));},{once:true});
    player().load();setBusy(false);
    el('player-title').textContent='Готовое видео';updateEditProgress(100,completed.message);
    el('regions-feedback').hidden=!completed.regionAction;
    el('regions-progress').hidden=false;
  }catch(error){if(token!==generation||id!==job)return;editFailed(error);}
}
function renderRegions() {
  el('regions-layer').replaceChildren();
  el('region-list').replaceChildren();
  regions.forEach((region,index)=>{
    const box=document.createElement('div');box.className='rectangle'+(index===selectedRegion?' selected-region':'');
    Object.assign(box.style,{left:region.x*100+'%',top:region.y*100+'%',width:region.w*100+'%',height:region.h*100+'%'});
    const label=document.createElement('span');label.className='region-number';label.textContent=String(index+1);box.appendChild(label);
    if(index===selectedRegion)for(const edge of ['nw','n','ne','e','se','s','sw','w']){const handle=document.createElement('span');handle.className='region-handle region-'+edge;box.appendChild(handle);}
    el('regions-layer').appendChild(box);
    const button=document.createElement('button');button.className='secondary';button.textContent='Рамка '+(index+1);button.disabled=busy;button.setAttribute('aria-pressed',String(index===selectedRegion));
    button.onclick=()=>{if(busy)return;if(!selecting)setSelecting(true);if(!selecting)return;cancelRegionDrag();selectedRegion=index;renderRegions();};
    el('region-list').appendChild(button);
  });
  el('regions-info').textContent=regions.length?'Будут обработаны все рамки: '+regions.length+(selectedRegion>=0?'. Для редактирования выбрана рамка '+(selectedRegion+1):''):'Можно выбрать до 5 неподвижных надписей.';
  el('apply-regions').disabled=busy||(!regions.length&&!appliedRegions.length);
  el('delete-region').disabled=busy||!selecting||selectedRegion<0;
  const chosen=regions[selectedRegion];
  el('region-mode').disabled=busy||!chosen;
  el('blur-strength').disabled=busy||!chosen;
  el('region-effects').hidden=!chosen;
  el('region-mode').value=chosen?.mode||'remove';
  el('blur-strength').value=String(chosen?.strength||15);
  el('blur-controls').hidden=chosen?.mode!=='blur';
  el('blur-value').textContent=String(chosen?.strength||15);
  setBusy(busy);
}
function regionPoint(event,rect) {
  return{x:Math.max(0,Math.min(1,(event.clientX-rect.left)/rect.width)),y:Math.max(0,Math.min(1,(event.clientY-rect.top)/rect.height))};
}
function regionRectangle(event) {
  const point=regionPoint(event,regionDrag.bounds);
  if(regionDrag.kind!=='draw')return adjustRegion(regionDrag.original,regionDrag,point,regionDrag.edge,regionDrag.bounds);
  return{x:Math.min(point.x,regionDrag.x),y:Math.min(point.y,regionDrag.y),w:Math.abs(point.x-regionDrag.x),h:Math.abs(point.y-regionDrag.y)};
}
function adjustRegion(original,start,point,edge,bounds) {
  const clamp=(value,min,max)=>Math.max(min,Math.min(max,value));
  if(!edge)return {...original,x:clamp(original.x+point.x-start.x,0,1-original.w),y:clamp(original.y+point.y-start.y,0,1-original.h)};
  const minW=Math.max(.006,2/bounds.width),minH=Math.max(.006,2/bounds.height);
  let left=original.x,top=original.y,right=left+original.w,bottom=top+original.h;
  if(edge.includes('w'))left=clamp(point.x,0,right-minW);
  if(edge.includes('e'))right=clamp(point.x,left+minW,1);
  if(edge.includes('n'))top=clamp(point.y,0,bottom-minH);
  if(edge.includes('s'))bottom=clamp(point.y,top+minH,1);
  return{...original,x:left,y:top,w:right-left,h:bottom-top};
}
function hitRegion(point,bounds) {
  const hit=(r,index)=>{
    const toleranceX=9/bounds.width,toleranceY=9/bounds.height;
    if(point.x<r.x-toleranceX||point.x>r.x+r.w+toleranceX||point.y<r.y-toleranceY||point.y>r.y+r.h+toleranceY)return null;
    const horizontal=Math.abs(point.x-r.x)<=toleranceX?'w':Math.abs(point.x-r.x-r.w)<=toleranceX?'e':'';
    const vertical=Math.abs(point.y-r.y)<=toleranceY?'n':Math.abs(point.y-r.y-r.h)<=toleranceY?'s':'';
    return {index,edge:(vertical+horizontal)||null};
  };
  const chosen=regions[selectedRegion];
  if(chosen){const result=hit(chosen,selectedRegion);if(result)return result;}
  for(let index=regions.length-1;index>=0;index--){const result=hit(regions[index],index);if(result)return result;}
  return null;
}
function cursorForHit(hit) {
  if(!hit)return 'crosshair';
  if(!hit.edge)return 'move';
  return {n:'ns-resize',s:'ns-resize',e:'ew-resize',w:'ew-resize',nw:'nwse-resize',se:'nwse-resize',ne:'nesw-resize',sw:'nesw-resize'}[hit.edge];
}
function updateRegionCursor(event) {
  if(!selecting||regionDrag)return;
  const bounds=el('selection-frame').getBoundingClientRect();
  const cursor=cursorForHit(hitRegion(regionPoint(event,bounds),bounds));
  if(el('regions-layer').style.cursor!==cursor)el('regions-layer').style.cursor=cursor;
}
function cancelRegionDrag(committed=false) {
  const previous=regionDrag;
  regionDrag=null;
  if(regionDraft&&previous?.kind==='draw')regionDraft.remove();
  regionDraft=null;
  if(previous&&el('regions-layer').hasPointerCapture(previous.pointerId))el('regions-layer').releasePointerCapture(previous.pointerId);
  if(previous&&previous.kind!=='draw'&&!committed)renderRegions();
  el('regions-layer').style.cursor='crosshair';
}
el('regions-layer').addEventListener('pointerdown',event=>{
  if(busy||!selecting||regionDrag||event.button!==0)return;
  event.preventDefault();event.stopPropagation();
  const bounds=el('selection-frame').getBoundingClientRect();
  if(!bounds.width||!bounds.height)return;
  const point=regionPoint(event,bounds),hit=hitRegion(point,bounds);
  el('regions-layer').style.cursor=cursorForHit(hit);
  if(hit){
    selectedRegion=hit.index;renderRegions();
    regionDrag={...point,bounds,pointerId:event.pointerId,kind:hit.edge?'resize':'move',edge:hit.edge,index:hit.index,original:{...regions[hit.index]}};
    regionDraft=el('regions-layer').children[hit.index];
  }else{
    if(regions.length>=5)return;
    selectedRegion=-1;renderRegions();
    regionDrag={...point,bounds,pointerId:event.pointerId,kind:'draw'};
    regionDraft=document.createElement('div');regionDraft.className='rectangle';
    Object.assign(regionDraft.style,{left:point.x*100+'%',top:point.y*100+'%',width:'0%',height:'0%'});
    el('regions-layer').appendChild(regionDraft);
  }
  el('regions-layer').focus({preventScroll:true});
  el('regions-layer').setPointerCapture(event.pointerId);
});
el('regions-layer').addEventListener('pointermove',event=>{
  if(!regionDrag){updateRegionCursor(event);return;}
  if(event.pointerId!==regionDrag.pointerId)return;
  event.preventDefault();
  const rect=regionRectangle(event);
  // Update the same box; no video seeking, DOM rebuilding or layout reads per move.
  Object.assign(regionDraft.style,{left:rect.x*100+'%',top:rect.y*100+'%',width:rect.w*100+'%',height:rect.h*100+'%'});
});
el('regions-layer').addEventListener('pointerup',event=>{
  if(!regionDrag||event.pointerId!==regionDrag.pointerId)return;
  event.preventDefault();event.stopPropagation();
  const rect=regionRectangle(event),operation=regionDrag;cancelRegionDrag(true);
  if(operation.kind==='draw'){
    if(rect.w>.003&&rect.h>.003){regions.push(rect);selectedRegion=regions.length-1;}
  }else regions[operation.index]=rect;
  renderRegions();
  updateRegionCursor(event);
});
el('regions-layer').addEventListener('pointerenter',updateRegionCursor);
el('regions-layer').addEventListener('pointerleave',()=>{if(!regionDrag)el('regions-layer').style.cursor='crosshair';});
el('regions-layer').addEventListener('pointercancel',event=>{if(regionDrag?.pointerId===event.pointerId)cancelRegionDrag();});
el('regions-layer').addEventListener('lostpointercapture',event=>{if(regionDrag?.pointerId===event.pointerId)cancelRegionDrag();});
function deleteSelectedRegion() {
  if(busy||!selecting||selectedRegion<0)return;
  cancelRegionDrag();regions.splice(selectedRegion,1);selectedRegion=Math.min(selectedRegion,regions.length-1);renderRegions();
}
el('regions-layer').addEventListener('keydown',event=>{if(['Delete','Backspace'].includes(event.key)&&selecting){event.preventDefault();deleteSelectedRegion();}});
for(const [id,edge] of [['cut-start','start'],['cut-end','end']]) {
  const handle=el(id);
  handle.addEventListener('pointerdown',event=>{if(busy)return;event.preventDefault();event.stopPropagation();pausePlayback();dragging=edge;handle.setPointerCapture(event.pointerId);});
  handle.addEventListener('pointermove',event=>{if(dragging!==edge)return;const rect=el('timeline').getBoundingClientRect();moveEdge(edge,(event.clientX-rect.left)/rect.width*displayedDuration());});
  handle.addEventListener('pointerup',event=>{event.stopPropagation();if(dragging!==edge)return;dragging=null;commitSeek(edge==='start'?rangeStart:rangeEnd,false);});
  handle.addEventListener('pointercancel',()=>dragging=null);
  handle.addEventListener('keydown',event=>{if(busy||!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;event.preventDefault();event.stopPropagation();pausePlayback();const value=edge==='start'?rangeStart:rangeEnd;moveEdge(edge,event.key==='Home'?0:event.key==='End'?displayedDuration():value+(event.key==='ArrowRight'?1:-1)*(event.shiftKey?1:.1));});
}
function previewSkip() {
  // Browsers round seek targets. Leave a tiny tolerance so a rounded boundary
  // cannot trigger the same seek on every frame and stall playback.
  if(busy||dragging||trackDrag||player().paused)return;
  const cut=mergeCuts(draftCuts).find(c=>player().currentTime>=c.start&&player().currentTime<c.end-.002);
  if(cut)player().currentTime=Math.min(cut.end+.001,player().duration);
}
function syncPlayback() {
  const duration=Number.isFinite(player().duration)?player().duration:0;
  const current=trackDrag?.value??pendingSeek??(player().currentTime||0),percent=duration?current/duration*100:0;
  el('played').style.width=percent+'%';el('playhead').style.left=percent+'%';
  el('playback-clock').textContent=clock(current);el('timeline-end').textContent=clock(duration);
  el('timeline').setAttribute('aria-valuemax',duration.toFixed(2));el('timeline').setAttribute('aria-valuenow',current.toFixed(2));
  const playing=playbackRequested||!player().paused||seekResume;
  el('play-pause').textContent=playing?'❚❚':'▶';el('play-pause').setAttribute('aria-label',playing?'Пауза':'Воспроизвести');
}
function animatePlayback() {
  previewSkip();syncPlayback();
  if(!player().paused&&!player().ended)playbackFrame=requestAnimationFrame(animatePlayback);
}
function trackTime(event) {const rect=el('timeline').getBoundingClientRect();return Math.max(0,Math.min(displayedDuration(),(event.clientX-rect.left)/rect.width*displayedDuration()));}
function showMediaLoading(message) {el('media-loading').textContent=message;el('media-loading').hidden=!message;}
function cancelPendingSeek() {clearTimeout(seekTimer);seekTimer=null;pendingSeek=null;seekResume=false;}
function requestPlay() {
  const token=generation,id=job,request=++playRequestSerial;playbackRequested=true;syncPlayback();
  if(player().readyState<3)showMediaLoading('Загружаем видео…');
  player().play().then(()=>{if(token!==generation||id!==job)return;if(!playbackRequested&&request!==playRequestSerial){pausePlayback();return;}if(!player().seeking)showMediaLoading('');}).catch(error=>{
    if(token===generation&&id===job&&request===playRequestSerial){playbackRequested=false;syncPlayback();if(error.name!=='AbortError'){showMediaLoading('');el('editstatus').textContent='Не удалось начать просмотр. Нажмите ▶ ещё раз.';}}
  });
}
function commitSeek(value,resume=false) {
  cancelPendingSeek();
  const duration=Number.isFinite(player().duration)?player().duration:displayedDuration();
  const target=Math.max(0,Math.min(value,duration));
  if(Math.abs(player().currentTime-target)>.001){showMediaLoading('Переходим к выбранному месту…');player().currentTime=target;}
  syncPlayback();if(resume)requestPlay();
}
function scheduleSeek(value,resume=false) {
  clearTimeout(seekTimer);seekResume=seekResume||resume;pendingSeek=value;
  seekTimer=setTimeout(()=>{const target=pendingSeek,playAfter=seekResume;commitSeek(target,playAfter);},150);
  syncPlayback();
}
el('timeline').addEventListener('pointerdown',event=>{
  if(busy||dragging)return;event.preventDefault();const resume=!player().paused||seekResume;cancelPendingSeek();pausePlayback();
  trackDrag={start:trackTime(event),value:trackTime(event),selection:hasSelection,resume};el('timeline').setPointerCapture(event.pointerId);syncPlayback();
});
el('timeline').addEventListener('pointermove',event=>{
  if(!trackDrag)return;const value=trackTime(event);
  if(trackDrag.selection){rangeStart=Math.min(trackDrag.start,value);rangeEnd=Math.max(trackDrag.start,value);if(rangeEnd-rangeStart<.05){rangeEnd=Math.min(displayedDuration(),rangeStart+.05);rangeStart=Math.min(rangeStart,rangeEnd-.05);}renderRange();}
  trackDrag.value=value;syncPlayback();
});
el('timeline').addEventListener('pointerup',()=>{if(!trackDrag)return;const gesture=trackDrag;trackDrag=null;commitSeek(gesture.value,gesture.resume&&!gesture.selection);});
el('timeline').addEventListener('pointercancel',()=>{const resume=trackDrag?.resume;trackDrag=null;syncPlayback();if(resume)requestPlay();});
el('timeline').addEventListener('keydown',event=>{if(busy||!['ArrowLeft','ArrowRight'].includes(event.key))return;event.preventDefault();const resume=!player().paused||seekResume;const target=(pendingSeek??player().currentTime)+(event.key==='ArrowRight'?1:-1);pausePlayback();scheduleSeek(Math.max(0,Math.min(player().duration,target)),resume);});
el('play-pause').onclick=()=>{if(!player().paused||playbackRequested||seekResume){pausePlayback();return;}if(busy)return;if(pendingSeek!==null){commitSeek(pendingSeek,true);return;}if(hasSelection&&previewNeedsStart){commitSeek(0);previewNeedsStart=false;}requestPlay();};
player().addEventListener('timeupdate',()=>{previewSkip();syncPlayback();});
player().addEventListener('play',()=>{cancelAnimationFrame(playbackFrame);animatePlayback();});
player().addEventListener('pause',()=>{playbackRequested=false;cancelAnimationFrame(playbackFrame);syncPlayback();});player().addEventListener('ended',()=>{playbackRequested=false;syncPlayback();});
player().addEventListener('loadedmetadata',()=>{if(!job||!currentMedia)return;if(!originalDuration)originalDuration=player().duration;el('duration').textContent='Длительность '+clock(player().duration);syncPlayback();});
player().addEventListener('loadstart',()=>showMediaLoading('Готовим воспроизведение…'));
player().addEventListener('seeking',()=>showMediaLoading('Переходим к выбранному месту…'));
player().addEventListener('waiting',()=>{if(!player().paused)showMediaLoading('Загружаем видео…');});
for(const event of ['loadeddata','canplay','seeked','playing'])player().addEventListener(event,()=>{if(!player().seeking)showMediaLoading('');});
player().addEventListener('pause',()=>{if(!player().seeking)showMediaLoading('');});
el('go').onclick=start;el('delete-fragment').onclick=openTrim;el('cancel-trim').onclick=cancelTrim;el('undo').onclick=undoCut;
el('url').addEventListener('input',()=>{el('go').hidden=!el('url').value.trim();el('go').disabled=false;});
// Pasting the same link is a new attempt even when its value has not changed.
el('url').addEventListener('paste',event=>{if(event.clipboardData?.getData('text').trim()){el('go').hidden=false;el('go').disabled=false;}});
el('mark-selection').onclick=markSelection;el('add-fragment').onclick=markSelection;el('confirm-cut').onclick=commitSelection;
el('select-regions').onclick=()=>{if(!busy)setSelecting(!selecting);};
el('clear-regions').onclick=()=>{if(!busy){cancelRegionDrag();regions=[];selectedRegion=-1;renderRegions();}};
el('delete-region').onclick=deleteSelectedRegion;
el('apply-regions').onclick=()=>processEdit({cuts:cuts.map(c=>({...c})),regions:regions.map(r=>({...r})),history:[...history],seek:player().currentTime,regionAction:true,message:'Все рамки обработаны ('+regions.length+'). Посмотрите готовое видео.'});
function updateRegionEffect() {
  if(busy||selectedRegion<0)return;
  regions[selectedRegion].mode=el('region-mode').value;
  regions[selectedRegion].strength=Number(el('blur-strength').value);
  renderRegions();
}
el('region-mode').onchange=updateRegionEffect;el('blur-strength').oninput=updateRegionEffect;
el('toggle-controls').onclick=()=>setControlsHidden(!el('frame').classList.contains('controls-hidden'));
if(typeof createEffectPreview==='function')effectPreview=createEffectPreview(()=>({
  job,busy,selecting,regions:regions.map(r=>({...r})),applied:appliedRegions.map(r=>({...r})),cuts:cuts.map(c=>({...c})),
  ranges:remainingRanges(originalDuration,cuts),headers:auth(),original:job?mediaUrl('/api/stream/'+job):'',
}));
setBusy(false);
