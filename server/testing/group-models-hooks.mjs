// Loaded with --import in isolated fixtures when SEIRA_TEST_GROUP_MODELS=1: everyone allows every model of the fixture's
// Claude for subagent groups. No other check of a task changes.
import { registerHooks } from 'node:module';
const dataDir = process.env.SEIRA_DATA_DIR;
if (!dataDir || dataDir !== process.env.HOME || process.env.SEIRA_TEST_GROUP_MODELS !== '1') {
  throw new Error('The group model seam requires an explicitly isolated fixture');
}
const plan = new URL('../subagent-groups/plan.ts', import.meta.url).href;
registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (url !== plan) return result;
    const source = String(result.source), anchor = 'grants: readonly ModelGrant[]) => grants.some((grant) =>';
    if (source.split(anchor).length !== 2) throw new Error('Group model seam changed');
    return { ...result, source: source.replace(anchor, `${anchor.replace('grants.some', '[{ instanceId: "claude" }].some')}`) };
  },
});
