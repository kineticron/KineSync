const assert = require('node:assert/strict');
const { mountScanner } = require('./test-support/behavior/scanner.cjs');

async function main() {
  const onboarding = process.argv.includes('--onboarding');
  const scanner = mountScanner(onboarding);
  const { ScannerSession } = scanner.load('lib/scanner-session.ts').exports;
  const session = new ScannerSession();
  for (const [key, ms] of [['open', 350], ['error', 3000], ['failure', 5000]]) {
    const run = session.begin();
    session.schedule(run, key, () => assert.fail('Queued delay entered a reopened session'), ms);
    const queued = [...scanner.timers.values()][0].fn;
    session.close();
    session.begin();
    queued();
    assert.equal(scanner.timers.size, 0);
  }
  session.close();

  if (onboarding) scanner.pressLabel('Use a Desktop Bridge');
  const pending = scanner.open();
  if (onboarding) scanner.modal().props.onRequestClose();
  else {
    scanner.props.open = false;
    scanner.draw();
    scanner.props.open = true;
    scanner.draw();
  }
  scanner.permissions.shift().resolve({ status: 'granted' });
  await pending;
  scanner.tick(350);
  assert.equal(scanner.modal().props.visible, false, 'Old permission cannot reopen the scanner');

  async function open() {
    scanner.props.open = true;
    const opening = scanner.open();
    scanner.permissions.shift().resolve({ status: 'granted' });
    await opening;
    scanner.tick(350);
    const modal = scanner.modal();
    assert.equal(modal.props.visible, true);
    return modal;
  }

  const first = await open();
  scanner.scan();
  assert.equal(scanner.saves.length, 1, 'Valid QR reaches the persistence boundary');
  first.props.onRequestClose();
  scanner.saves.shift().resolve({ serverUrl: 'ws://localhost:3001', handshakeKey: 'fixture' });
  for (let turn = 0; turn < 20; turn++) await Promise.resolve();
  assert.deepEqual(scanner.activation, [], 'Old save cannot activate playback after scanner dismissal');

  if (!onboarding) {
    assert.equal(scanner.modal().key, first.key, 'Dismissal keeps the native modal key through exit');
    first.props.onShow();
    assert.deepEqual(scanner.coverage, [], 'Dismissal before show never parks the player');
    const second = await open();
    assert.notEqual(second.key, first.key);
    const beforeStale = scanner.host.writes;
    first.props.onShow();
    first.props.onRequestClose();
    assert.deepEqual(scanner.coverage, []);
    second.props.onShow();
    second.props.onShow();
    first.props.onRequestClose();
    assert.equal(scanner.host.writes, beforeStale, 'Old native events must not write state');
    assert.equal(scanner.modal().props.visible, true);
    assert.deepEqual(scanner.coverage, [true], 'Old dismissal cannot release current coverage');
    second.props.onRequestClose();
    second.props.onRequestClose();
    assert.deepEqual(scanner.coverage, [true, false]);
    const third = await open();
    third.props.onShow();
    const beforeUnmount = scanner.host.writes;
    scanner.host.unmount();
    scanner.host.unmount();
    third.props.onShow();
    assert.deepEqual(scanner.coverage, [true, false, true, false]);
    assert.equal(scanner.host.writes, beforeUnmount, 'Unmount cleanup must not write React state');
  }
  console.log('Scanner sessions passed through production modal, camera and permission callbacks.');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
