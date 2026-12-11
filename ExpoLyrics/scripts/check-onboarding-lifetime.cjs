/* global __dirname */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { nodes } = require('./test-support/behavior/component.cjs');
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

// These tests execute real onboarding callbacks at injected native boundaries.
// They verify RN wrapper selection and JS behavior, not iOS layout or gestures.
function checkPagerExperiment() {
  for (const reducedMotion of [false, true]) {
    const scanner = mountScanner(true, { reducedMotion });
    const pager = () => scanner.draw().find(node => node.type === 'AnimatedScroll');
    const targets = [];
    pager().props.ref.current = { scrollTo: value => targets.push({ ...value }) };
    assert.equal(pager().props.horizontal, true);
    assert.equal(pager().props.pagingEnabled, true);
    assert.equal(pager().props.snapToInterval, 390);
    assert.equal(pager().props.decelerationRate, 'fast');
    assert.equal(pager().props.onLayout, undefined, 'No extra layout callbacks outside diagnostics builds');
    const pages = () => nodes(pager()).filter(node => typeof node.type === 'function' && node.type.name === 'StepPage');
    assert.equal(pages().length, 3);
    assert.deepEqual(pages().map(page => page.props.active), [true, false, false]);
    const bodyText = pages().flatMap(page => nodes(page).map(node => node.props.children)).flat(Infinity);
    assert.ok(bodyText.includes('Choose how your lyrics look.'));
    assert.ok(bodyText.includes('Choose a playback source.'));
    scanner.pressText('Start Setup');
    assert.deepEqual(targets.at(-1), { x: 390, animated: !reducedMotion });
    scanner.pressText('Continue');
    assert.deepEqual(targets.at(-1), { x: 780, animated: !reducedMotion });
    scanner.page(0);
    assert.deepEqual(pages().map(page => page.props.active), [true, false, false], 'Backward momentum selects the first page');
    scanner.page(1);
    assert.deepEqual(pages().map(page => page.props.active), [false, true, false]);
    Object.assign(scanner.viewport, { width: 844, height: 390 });
    scanner.draw();
    assert.equal(pager().props.snapToInterval, 844);
    assert.equal(pages()[1].props.landscape, true);
    assert.deepEqual(targets.at(-1), { x: 844, animated: false }, 'Rotation realigns the current page');
    pager().props.onScroll({ contentOffset: { x: 422 } });
    assert.equal(pages()[0].props.scrollX.value, 422, 'The existing animated scroll path remains connected');
    scanner.host.unmount();
  }

  for (const landscape of [false, true]) for (const active of [false, true]) {
    const scanner = mountScanner(true);
    const { context } = scanner.load('components/onboarding/onboarding-screen.tsx');
    const StepPage = vm.runInContext('StepPage', context);
    const child = { type: 'BodySentinel', props: { children: 'unchanged page content' } };
    const events = [];
    const tree = scanner.host.render(StepPage, { index: 1, itemWidth: landscape ? 844 : 390,
      scrollX: { value: 0 }, active, landscape, children: child,
      onDiagnostic: (...args) => events.push(args) });
    assert.equal(tree.type, 'ScrollView', 'The inner vertical wrapper is the React Native ScrollView');
    assert.equal(tree.props.nestedScrollEnabled, true);
    assert.equal(tree.props.style.width, landscape ? 844 : 390);
    assert.equal(tree.props['aria-hidden'], !active);
    assert.equal(tree.props.accessibilityElementsHidden, !active);
    assert.equal(tree.props.importantForAccessibility, active ? 'auto' : 'no-hide-descendants');
    assert.ok(nodes(tree).includes(child), 'Inactive pages retain all body content');
    tree.props.onContentSizeChange(390, 1200);
    tree.props.onScrollEndDrag({ nativeEvent: { contentOffset: { x: 0, y: 640 } } });
    assert.deepEqual(events, [['pager-content', 2, 390, 1200], ['pager-scroll', 7, 0, 640]]);
    scanner.host.unmount();
  }

  const scanner = mountScanner(true, { diagnostics: true });
  const tree = scanner.draw();
  const pager = tree.find(node => node.type === 'AnimatedScroll');
  const root = tree.find(node => node.type === 'GestureRoot');
  const page = nodes(pager).find(node => node.type?.name === 'StepPage');
  assert.ok(tree.some(node => node.type === 'DiagnosticsButton'), 'The onboarding export control remains present');
  const recorder = scanner.load('lib/device-diagnostics.ts').exports.getDeviceDiagnostics();
  const snapshot = () => recorder.freeze('root').preview;
  const layout = { nativeEvent: { layout: { width: 390, height: 844 }, secret: 'must-not-export' } };
  pager.props.ref.current = { scrollTo() {} };
  scanner.pressText('Start Setup');
  root.props.onLayout(layout);
  pager.props.onLayout(layout);
  pager.props.onContentSizeChange(1170, 844);
  pager.props.onScrollBeginDrag({ nativeEvent: { contentOffset: { x: 390, y: 0 }, secret: 'must-not-export' } });
  page.props.onDiagnostic('pager-layout', 2, 390, 844);
  let entries = snapshot().entries.filter(entry => entry.phase.startsWith('pager-'));
  assert.deepEqual(Array.from(entries.find(entry => entry.phase === 'pager-content').counts), [0, 74, 53]);
  assert.equal(JSON.stringify(entries).includes('must-not-export'), false);
  assert.deepEqual(Array.from(entries.find(entry => entry.phase === 'pager-target' && entry.counts[0] === 1).counts), [1, 25, 2]);
  for (let i = 0; i < 100; i++) root.props.onLayout(layout);
  entries = snapshot().entries.filter(entry => entry.phase.startsWith('pager-'));
  assert.equal(entries.length, 32, 'At most 32 numeric pager diagnostic events per mount');
  assert.equal(snapshot().rejected, 0);
  assert.ok(entries.every(entry => entry.counts.length === 3 && entry.counts.every(Number.isInteger)));
  scanner.host.unmount();
  root.props.onLayout(layout);
  assert.equal(snapshot().entries.filter(entry => entry.phase.startsWith('pager-')).length, 32);
  const retired = mountScanner(true, { diagnostics: true });
  const retiredRoot = retired.draw().find(node => node.type === 'GestureRoot');
  const retiredRecorder = retired.load('lib/device-diagnostics.ts').exports.getDeviceDiagnostics();
  retired.host.unmount();
  retiredRoot.props.onLayout(layout);
  assert.equal(retiredRecorder.freeze('root').preview.entries.filter(entry => entry.phase === 'pager-layout').length, 0, 'Retired layout callbacks cannot attach to a released scope');
  console.log('Onboarding pager experiment PASS: RN wrappers, callbacks, navigation, rotation, accessibility and bounded numeric diagnostics (native boundaries injected).');
}

async function main() {
  checkPagerExperiment();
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
