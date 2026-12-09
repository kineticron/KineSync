/* global __dirname */
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {createHash}=require('node:crypto');
const expected=require('./fixtures/test-contracts/native-model-output.json');
const {buildSync}=require('esbuild');
const filename=path.join(__dirname,'../components/lyrics/native/native-lyrics-model.ts');
function run(source){
 let calls=0;
 const code=buildSync({stdin:{contents:source,resolveDir:path.dirname(filename),loader:'ts'},bundle:true,platform:'node',format:'cjs',write:false,external:['../../../lib/graphemes']}).outputFiles[0].text;
 const split=require('unicode-segmenter/grapheme').splitGraphemes;
 const m={exports:{}};vm.runInNewContext(code,{module:m,exports:m.exports,require:()=>({getGraphemes(text){calls++;return Array.from(split(text));}})});
 const outputs=[];
 for(const style of ['amll','spicy']) for(const id of ['US5TA1500050','ZZA0P2622376','KRMIM2652961','USUM72601821','GBUM71805979']){
  const {lyrics}=require('../lib/lyrics-ttml-import').parseTtmlToLyrics(fs.readFileSync(path.join(__dirname,'../../DesktopBridge/test/fixtures/lrc-red',id+'.ttml'),'utf8'));
  outputs.push(JSON.parse(JSON.stringify(m.exports.buildNativeRows(lyrics,style))));
 }
 return {calls,outputs};
}
const {calls,outputs}=run(fs.readFileSync(filename,'utf8'));
// Object property order has no meaning to consumers. Row and word order do.
function canonicalize(value) {
 if(Array.isArray(value)) return value.map(canonicalize);
 if(value===null || typeof value!=='object') return value;
 return Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonicalize(value[key])]));
}
const digests=outputs.map(output=>createHash('sha256').update(JSON.stringify(canonicalize(output))).digest('hex'));
assert.deepEqual(digests,expected,'completed model fields for five TTML corpora in each style');
// Allow limited corpus-wide growth above 8,406 measured calls while rejecting
// the 9,408-call path that discarded preliminary grapheme work.
const maxCalls=8600;
assert.ok(calls<=maxCalls,`uncached grapheme calls: ${calls} exceeds ${maxCalls}`);
console.log(JSON.stringify({getGraphemesCalls:calls,maxCalls,scope:'uncached host boundary counts'}));
