// A single-component host for exercising JS callbacks at native prop boundaries.
const jsx = (type, props, key) => ({ type, props, key });
const jsxRuntime = { jsx, jsxs: jsx, Fragment: 'Fragment' };
const children = node => [node.props?.children].flat(Infinity).filter(child => child && typeof child === 'object');
function nodes(node) {
  return node && typeof node === 'object' ? [node, ...children(node).flatMap(nodes)] : [];
}

function createComponentHost({ effects = false } = {}) {
  const pending = new Map();
  const cleanups = new Map();
  let writes = 0;
  const slots = [];
  let index = 0;
  let dirty;
  const slot = initialize => slots[index++] ?? (slots[index - 1] = initialize());
  const useMemo = (fn, deps) => {
    const entry = slot(() => ({}));
    if (!entry.deps || !deps || deps.length !== entry.deps.length || deps.some((value, i) => !Object.is(value, entry.deps[i]))) {
      entry.value = fn();
      entry.deps = deps;
    }
    return entry.value;
  };
  const react = {
    memo: component => component,
    forwardRef: component => props => component(props, props.ref),
    useRef: current => slot(() => ({ current })),
    useState(initial) {
      const state = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }));
      return [state.value, next => {
        writes++;
        const value = typeof next === 'function' ? next(state.value) : next;
        if (!Object.is(value, state.value)) dirty = true;
        state.value = value;
      }];
    },
    useMemo,
    useCallback: (fn, deps) => useMemo(() => fn, deps),
    useEffect: scheduleEffect,
    useLayoutEffect: scheduleEffect,
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
  };
  function scheduleEffect(setup, deps) {
    const key = index;
    useMemo(() => { if (effects) pending.set(key, setup); }, deps);
  }
  function unmount() {
    for (const cleanup of cleanups.values()) cleanup?.();
    cleanups.clear();
  }
  function render(component, props) {
    for (let attempt = 0; attempt < 20; attempt++) {
      index = 0;
      dirty = false;
      const tree = component(props);
      if (dirty) continue;
      for (const [key, setup] of pending) {
        cleanups.get(key)?.();
        cleanups.set(key, setup());
      }
      pending.clear();
      if (!dirty) return tree;
    }
    throw Error('Component did not settle after render-phase updates');
  }
  return { react, render, unmount, get writes() { return writes; } };
}

module.exports = { createComponentHost, jsxRuntime, nodes };
