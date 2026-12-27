export const host = 'https://kineticron.github.io/KineSync/';
export const paneOrigin = 'https://clienttest.pane.spicylyrics.org';

// A single frame stays mounted while its position changes. Only relay messages
// from that frame for the current run. Neither app credential is sent to HTML.
export const paneHtml = `<!doctype html>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{margin:0}iframe{border:0;width:300px;height:65px;display:block}</style>
<script>
const originUrl = '${paneOrigin}';
const frame = document.createElement('iframe');
let run = 0;
window.addEventListener('message', event => {
  const msg = event.data;
  if (event.origin !== originUrl || event.source !== frame.contentWindow ||
      !Array.isArray(msg) || msg[0] !== 0x534c || !run || msg[2] !== run) return;
  const op = msg[1];
  if (![3,4,5,6,7,8].includes(op)) return;
  const token = op === 3 && typeof msg[3] === 'string' ? msg[3] : '';
  window.ReactNativeWebView.postMessage(JSON.stringify([op, token]));
});
frame.onload = () => {
  run++;
  frame.contentWindow.postMessage([0x534c, 2, run, {r:run,a:0,z:0}], originUrl);
};
frame.title = 'Spicy Lyrics verification';
frame.src = originUrl + '/';
</script><body><script>document.body.appendChild(frame)</script></body>`;
