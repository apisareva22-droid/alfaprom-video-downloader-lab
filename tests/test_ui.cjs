const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const html = fs.readFileSync('templates/index.html', 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
const elements = new Map();
const element = id => {
  if (!elements.has(id)) elements.set(id, {style:{},textContent:'',innerHTML:'',value:'',disabled:false,naturalWidth:320,addEventListener(){},removeAttribute(){},replaceChildren(){}});
  return elements.get(id);
};
const context = vm.createContext({document:{getElementById:element,querySelectorAll:()=>[]},URL:{},setTimeout:()=>1,clearTimeout(){},fetch:null});
vm.runInContext(script,context);
(async()=>{
  // Switching jobs while an old edit status is in flight must not change UI.
  let respond;
  context.fetch = () => new Promise(resolve=>respond=resolve);
  vm.runInContext("activeJob='old'",context);
  const pending = vm.runInContext("checkEdit('old')",context);
  vm.runInContext("activeJob='new'",context);
  element('editstatus').textContent='new job';
  respond({ok:true,json:async()=>({status:'ready'})});
  await pending;
  assert.equal(element('editstatus').textContent,'new job');
  // Starting a new download invalidates the old editor and its polling timer.
  element('url').value='https://example.com/video.mp4';
  context.fetch=async()=>({ok:true,json:async()=>({id:'fresh'})});
  vm.runInContext('poll=async()=>{};editing=true',context);
  await vm.runInContext('start()',context);
  assert.equal(vm.runInContext('activeJob',context),null);
  assert.equal(vm.runInContext('editing',context),false);
  console.log('PASS: JavaScript syntax, stale edit response, new job reset');
})().catch(error=>{console.error(error);process.exitCode=1;});
