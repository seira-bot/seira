// Loaded with --import in isolated fixtures. SEIRA_TEST_BROWSER_CLOSE makes the browsers' shutdown job reject ("fail") or
// never settle ("stall"). Nothing else about the server changes.
const dataDir = process.env.SEIRA_DATA_DIR;
const mode = process.env.SEIRA_TEST_BROWSER_CLOSE;
if (!dataDir || dataDir !== process.env.HOME) throw new Error('Breaking the browser shutdown requires an explicitly isolated fixture');
if (mode !== 'fail' && mode !== 'stall') throw new Error('SEIRA_TEST_BROWSER_CLOSE is "fail" or "stall"');
const { BrowserRuntime } = await import('../browser-runtime.ts');
BrowserRuntime.prototype.closeAll = () => mode === 'fail'
  ? Promise.reject(new Error('fixture: the browsers cannot close'))
  : new Promise(() => {});
