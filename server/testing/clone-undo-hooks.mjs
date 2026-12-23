// Loaded with --import in isolated fixtures when SEIRA_TEST_CLONE_UNDO=1. <data dir>/test-clone-undo.json asks this server
// for one step of a clone, and <data dir>/test-clone-undo-answer.json gets the answer: { operation, request }, the
// source's signed undo, revokes it with its own drain; { rest: true } makes it ready for a freeze and says what a freeze
// would see. No check or time limit changes.
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
const dataDir = process.env.SEIRA_DATA_DIR;
if (!dataDir || dataDir !== process.env.HOME || process.env.SEIRA_TEST_CLONE_UNDO !== '1') {
  throw new Error('The clone undo seam requires an explicitly isolated fixture');
}
const asked = join(dataDir, 'test-clone-undo.json'), answer = join(dataDir, 'test-clone-undo-answer.json');
globalThis.__seiraTestCloneHost = (host) => {
  setInterval(() => {
    let ask;
    try { ask = JSON.parse(readFileSync(asked, 'utf8')); } catch { return; }
    rmSync(asked, { force: true });
    const say = (value) => { writeFileSync(`${answer}.tmp`, JSON.stringify(value)); renameSync(`${answer}.tmp`, answer); };
    if (ask.rest) {
      const before = host.busy();
      host.rest().then((rested) => say({ before, rested, busy: host.busy(), automations: host.automations() }), (error) => say({ error: error.message }));
      return;
    }
    host.move.target.revoke(ask.operation, ask.request, host.drain).then((proof) => say({ proof, at: Date.now() }), (error) => say({ error: error.message }));
  }, 10).unref();
};
const module = new URL('../host/clone-host.ts', import.meta.url).href;
registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (url !== module) return result;
    const source = String(result.source), anchor = '  return { move, busy: work.busy, waitsFor: work.waitsFor, rest: work.rest, drain: work.drain, automations: () => enabledAutomations(deps.automations), finish };';
    if (source.split(anchor).length !== 2) throw new Error('Clone undo seam changed');
    return { ...result, source: source.replace(anchor, `${anchor.replace('return', 'const host =')} globalThis.__seiraTestCloneHost(host); return host;`) };
  },
});
