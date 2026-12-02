/* global __dirname */
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),ts=require('typescript');
const timers=new Map();let next=0;
const moduleScope={exports:{}};
vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.resolve(__dirname,'../lib/scanner-session.ts'),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS}}).outputText,{
 module:moduleScope,exports:moduleScope.exports,setTimeout:(fn,ms)=>{timers.set(++next,{fn,ms});return next;},clearTimeout:id=>timers.delete(id),
});
const {ScannerSession}=moduleScope.exports;
const flush=async()=>{for(let i=0;i<20;i++)await Promise.resolve();};
async function main(){
 const session=new ScannerSession();let called=0;
 for(const [key,ms] of [['open',350],['error',3000],['failure',5000]]){
  const run=session.begin();session.schedule(run,key,()=>called++,ms);
  const queued=[...timers.values()][0].fn;
  session.close();session.begin();queued();assert.equal(called,0,'queued old delay cannot enter reopened session');
  assert.equal(timers.size,0);
 }
 const onboarding=process.argv.includes('--onboarding');
 const source=fs.readFileSync(path.resolve(__dirname,onboarding ? '../components/onboarding/onboarding-screen.tsx' : '../components/lyrics/settings-menu.tsx'),'utf8');
 const ast=ts.createSourceFile('settings.tsx',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX),callbacks=new Map();
 let scannerModal, teardownEffect;
 function visit(node){
  if(ts.isVariableDeclaration(node)&&node.initializer)callbacks.set(node.name.getText(ast),node.initializer.getText(ast));
  if(ts.isJsxOpeningElement(node)&&node.tagName.getText(ast)==='Modal'&&node.attributes.properties.some(prop=>prop.name?.getText(ast)==='onShow'))scannerModal=node;
  if(ts.isCallExpression(node)&&node.expression.getText(ast)==='useEffect'&&node.arguments[0]?.getText(ast)==='() => endScannerSession')teardownEffect=node;
  ts.forEachChild(node,visit);
 }visit(ast);
 let resolveSave,resolvePermission,reconnects=0,opened=0,stateWrites=0;
 let presentation={id:null,visible:false};
 const coverage=[];
 const scope=vm.createContext({useCallback:fn=>fn,scannerSession:session,scanHandled:{current:false},scanFailTimer:{current:null},
  setupSaving:{current:false},pendingQrSave:{current:null},setupGeneration:{current:0},setScanCompleted(){},setServerUrlStore(){},setHandshakeKeyStore(){},setPlaybackModeStore(){},cameraPermission:{granted:false},requestCameraPermission:()=>new Promise(done=>{resolvePermission=done;}),
  closeScanner:()=>session.close(),setScanError(){stateWrites++;},setScannerOpen:value=>{if(value)opened++;},onClose(){},
  setScannerPresentation:update=>{
   stateWrites++;
   presentation=typeof update==='function'?update(presentation):update;
   if(presentation.visible)opened++;
  },
  releaseScannerCoverage:{current:null},onScannerCoverageChange:covered=>coverage.push(covered),
  parseBridgeWebSocketUrl:x=>x,isValidBridgeKey:()=>true,
  saveBridgeSettings:()=>new Promise(done=>{resolveSave=done;}),
  usePlaybackStore:{getState:()=>({setServerUrl(){},setHandshakeKey(){}})},bridgeClient:{reconnectNow:()=>reconnects++},
  setTimeout:(fn,ms)=>{timers.set(++next,{fn,ms});return next;},clearTimeout:id=>timers.delete(id),
 });
 for(const name of ['handleBarcodeScanned','openScanner'])vm.runInContext(ts.transpile(`const ${name}=${callbacks.get(name)};`,{target:ts.ScriptTarget.ES2022}),scope);
 vm.runInContext('openScanner()',scope);session.close();resolvePermission({status:'granted'});await flush();
 for(const task of [...timers.values()])task.fn();assert.equal(opened,0,'old permission result cannot reopen scanner');timers.clear();
 session.begin();scope.scanHandled.current=false;
 vm.runInContext(`handleBarcodeScanned({data:JSON.stringify({u:'ws://localhost:3001',k:'key'})})`,scope);
 session.close();resolveSave({serverUrl:'ws://localhost:3001',handshakeKey:'key'});await flush();
 assert.equal(reconnects,0,'save result from closed scanner cannot reconnect');
 if(!onboarding){
  assert.ok(scannerModal&&teardownEffect,'scanner modal and teardown must be wired');
  for(const name of ['endScannerSession','closeScanner']){
   vm.runInContext(ts.transpile(`const ${name}=${callbacks.get(name)};`,{target:ts.ScriptTarget.ES2022}),scope);
  }
  let teardown;
  scope.useEffect=setup=>{teardown=setup();};
  vm.runInContext(teardownEffect.getText(ast),scope);
  const modalAttribute=name=>scannerModal.attributes.properties.find(prop=>prop.name?.getText(ast)===name).initializer.expression.getText(ast);
  const modal=()=>{
   scope.presentation=presentation;
   return vm.runInContext(`((scannerPresentation) => {
    const handleScannerShow=${callbacks.get('handleScannerShow')};
    const dismissScannerPresentation=${callbacks.get('dismissScannerPresentation')};
    return {key:${modalAttribute('key')},show:${modalAttribute('onShow')},close:${modalAttribute('onRequestClose')}};
   })(presentation)`,scope);
  };
  const open=async()=>{
   const opening=vm.runInContext('openScanner()',scope);
   resolvePermission({status:'granted'});await opening;
   for(const task of [...timers.values()])task.fn();
   return modal();
  };
  const first=await open();
  assert.equal(first.key,session.current());
  first.close();
  assert.equal(modal().key,first.key,'dismissal retains its native modal during the exit');
  first.show();
  assert.deepEqual(coverage,[],'dismissal before show never parks the player');
  const second=await open();
  assert.notEqual(second.key,first.key,'reopen gets a distinct native host');
  const writesBeforeStaleDismissal=stateWrites;
  first.show();first.close();
  assert.equal(session.current(),second.key,'a stale dismissal cannot close the reopened session');
  assert.deepEqual(coverage,[],'a stale show cannot park the new presentation');
  second.show();second.show();first.close();
  assert.equal(session.current(),second.key,'stale dismissal leaves the covered session live');
  assert.deepEqual(coverage,[true],'stale dismissal cannot release current coverage');
  assert.equal(stateWrites,writesBeforeStaleDismissal,'stale callbacks do not write scanner state');
  second.close();second.close();
  assert.deepEqual(coverage,[true,false],'duplicate native events emit one coverage pair');
  const third=await open();third.show();
  const writesBeforeTeardown=stateWrites;
  teardown();teardown();third.show();
  assert.deepEqual(coverage,[true,false,true,false],'unmount releases live coverage exactly once');
  assert.equal(stateWrites,writesBeforeTeardown,'teardown does not write React state');
  assert.equal(session.current(),null);
 }
 console.log('Scanner sessions PASS: all named delays, close/reopen, queued callbacks, permission/save supersession.');
}
main().catch(error=>{console.error(error);process.exitCode=1;});
