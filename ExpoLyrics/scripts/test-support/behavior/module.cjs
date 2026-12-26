const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const ts = require('typescript');

const app = path.resolve(__dirname, '../../..');

function createLoader(mocks = {}, globals = {}) {
  const modules = new Map();
  function load(filename) {
    const absolute = path.resolve(app, filename);
    if (modules.has(absolute)) return modules.get(absolute);
    const module = { exports: {} };
    const fallback = createRequire(absolute);
    const context = vm.createContext({
      console, performance, setTimeout, clearTimeout, __DEV__: false,
      ...globals, module, exports: module.exports,
      require(id) {
        if (Object.hasOwn(mocks, id)) return mocks[id];
        if (id.startsWith('.') || id.startsWith('@/')) {
          const base = id.startsWith('@/') ? path.join(app, id.slice(2)) : path.resolve(path.dirname(absolute), id);
          for (const extension of ['', '.ts', '.tsx', '.js']) {
            const candidate = base + extension;
            if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
              if (/\.[jt]sx?$/u.test(candidate) && candidate.startsWith(app + path.sep)) return load(candidate).exports;
              return fallback(candidate);
            }
          }
        }
        return fallback(id);
      },
    });
    const code = ts.transpileModule(fs.readFileSync(absolute, 'utf8'), {
      fileName: absolute,
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
    }).outputText;
    const result = { get exports() { return module.exports; }, context };
    modules.set(absolute, result);
    vm.runInContext(code, context, { filename: absolute });
    return result;
  }
  return load;
}

module.exports = { createLoader };
