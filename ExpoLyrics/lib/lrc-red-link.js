const root = 'https://lrc.red';

function lrcRedDestination(value) {
  const url = typeof value === 'string' ? value.trim() : '';
  // Reject ambiguous authorities before URL normalizes slashes, escapes or userinfo.
  if (!/^https:\/\/lrc\.red(?::443)?(?:[/?#]|$)/i.test(url) || /[\s\\]|%(?![\da-f]{2})/i.test(url)) return root;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.hostname === 'lrc.red' && !parsed.port
      && !parsed.username && !parsed.password ? url : root;
  } catch {
    return root;
  }
}

/** @param {unknown} url @param {(target: string) => Promise<unknown>} open */
async function openLrcRed(url, open) {
  const target = lrcRedDestination(url);
  try {
    await open(target);
  } catch {
    if (target !== root && target !== root + '/') {
      try { await open(root); } catch { /* No URL handler available. */ }
    }
  }
}

module.exports = { lrcRedDestination, openLrcRed };
