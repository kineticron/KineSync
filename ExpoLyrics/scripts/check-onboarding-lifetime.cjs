/* global __dirname */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { mountScanner } = require('./test-support/behavior/scanner.cjs');
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

function onboarding(mode, serverUrl = 'ws://localhost:3001') {
  let dismissed = 0;
  const scanner = mountScanner(true, { onDismiss: () => dismissed++, serverUrl, cameraGranted: true });
  scanner.pressLabel(mode === 'phone' ? 'Use this phone only' : 'Use a Desktop Bridge');
  return { scanner, dismissed: () => dismissed };
}

const scannedUrl = 'ws://192.168.1.2:3001';
const retryUrl = 'ws://192.168.1.3:3001';
const qr = JSON.stringify({ u: scannedUrl, k: '0123456789abcdef0123456789abcdef' });
const settle = save => save.resolve({ ...save.data });

async function main() {
  for (const outcome of ['success', 'failure', 'superseded']) {
    const { scanner, dismissed } = onboarding('phone');
    scanner.pressText('Skip');
    await flush();
    assert.equal(dismissed(), 0, 'Onboarding waits for durable save');
    assert.deepEqual(scanner.activation, []);
    assert.equal(scanner.saves.length, 1);
    if (outcome === 'superseded') scanner.host.unmount();
    if (outcome === 'failure') scanner.saves[0].reject(Error('storage unavailable'));
    else settle(scanner.saves[0]);
    await flush();
    assert.equal(dismissed(), outcome === 'success' ? 1 : 0);
    assert.equal(scanner.alerts.length, outcome === 'failure' ? 1 : 0);
    if (outcome === 'superseded') assert.deepEqual(scanner.activation, []);
  }

  for (const order of ['qr-first', 'finish-first', 'qr-first-dispose']) {
    const { scanner, dismissed } = onboarding('desktop');
    await scanner.open();
    if (order === 'finish-first') {
      scanner.pressText('Skip');
      scanner.scan(qr);
    } else {
      scanner.scan(qr);
      scanner.pressText('Skip');
    }
    await flush();
    assert.equal(scanner.saves.length, 1, 'QR and completion cannot queue competing saves');
    if (order === 'qr-first-dispose') scanner.host.unmount();
    settle(scanner.saves[0]);
    await flush();
    if (order === 'qr-first') {
      assert.equal(scanner.saves.length, 2);
      assert.equal(scanner.saves[1].data.serverUrl, scannedUrl);
      settle(scanner.saves[1]);
      await flush();
      assert.ok(scanner.activation.some(([kind, value]) => kind === 'url' && value === scannedUrl));
    }
    assert.equal(dismissed(), order === 'qr-first-dispose' ? 0 : 1);
    if (order === 'qr-first-dispose') assert.deepEqual(scanner.activation, []);
  }

  for (const action of ['Done', 'Skip']) for (const finishBeforeFailure of [false, true]) {
    const { scanner, dismissed } = onboarding('desktop', retryUrl);
    if (action === 'Done') scanner.page(3);
    await scanner.open();
    scanner.scan(qr);
    if (finishBeforeFailure) scanner.pressText(action);
    scanner.saves[0].reject(Error('QR storage unavailable'));
    await flush();
    assert.equal(dismissed(), 0);
    assert.deepEqual(scanner.activation, []);
    scanner.pressText(action);
    await flush();
    assert.equal(scanner.saves.length, 2, 'Completion retries persistence after a QR failure');
    assert.equal(scanner.saves[1].data.serverUrl, retryUrl);
    settle(scanner.saves[1]);
    await flush();
    assert.equal(dismissed(), 1);
    assert.ok(scanner.activation.some(([kind, value]) => kind === 'url' && value === retryUrl));
  }

  {
    const { scanner, dismissed } = onboarding('desktop', retryUrl);
    await scanner.open();
    scanner.scan(qr);
    scanner.modal().props.onRequestClose();
    await scanner.open();
    scanner.scan(qr);
    assert.equal(scanner.saves.length, 2);
    scanner.saves[0].reject(Error('Old QR write failed'));
    await flush();
    scanner.pressText('Skip');
    await flush();
    assert.equal(scanner.saves.length, 2, 'Completion still waits for the replacement QR write');
    settle(scanner.saves[1]);
    await flush();
    assert.equal(scanner.saves[2].data.serverUrl, scannedUrl);
    settle(scanner.saves[2]);
    await flush();
    assert.equal(dismissed(), 1);
  }
  // Execute the real serialized storage queue: superseded queued setup must
  // never overwrite the latest mode or mark onboarding complete.
  {
    let release;const gate=new Promise(done=>{release=done;});let writes=0,current=true;
    const module={exports:{}};
    const storage={getItem:async()=>null,setItem:async()=>{if(++writes===1)await gate;}};
    const imports={'@react-native-async-storage/async-storage':storage,'expo-secure-store':{},
      'react-native':{Platform:{OS:'web'}},'@/lib/network':{parseBridgeWebSocketUrl:x=>x,isValidBridgeKey:()=>true}};
    vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.resolve(__dirname,'../lib/bridge-settings.ts'),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS}}).outputText,
      {module,exports:module.exports,require:name=>imports[name]});
    const save=module.exports.saveBridgeSettings;
    const first=save({serverUrl:'ws://first:3001'});await flush();
    const stale=save({serverUrl:'ws://stale:3001',onboardingCompleted:true},{isCurrent:()=>current});
    const rejected=assert.rejects(stale,/superseded/);current=false;
    const latest=save({serverUrl:'',handshakeKey:'',playbackMode:'mobile',onboardingCompleted:true});
    release();await first;await rejected;
    assert.equal((await latest).playbackMode,'mobile');assert.equal(writes,2,'stale queued save never writes storage');
  }
  console.log('Onboarding lifetime PASS: durable handoff, QR failure retries, replacement ownership, failure acknowledgement, supersession.');
}
main().catch(error=>{console.error(error);process.exitCode=1;});
