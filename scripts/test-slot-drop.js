// Regression check: a leader's 4-slot group must stay 4 slots in the Discord message.
// Only a confirmed skip may drop a slot; RPC/WS failures must not.
// Run: node scripts/test-slot-drop.js
import assert from 'assert';

// Mirrors monitor.js getBlockDetails error handling.
function classifyBlockError(message, retryCount, max = 6) {
    if (/skipped/i.test(message || '')) return 'skipped';
    return retryCount < max ? 'retry' : 'unknown';
}

// Mirrors monitor.js processValidatorBlock drop rule.
const dropsSlot = block => block?.skipped === true;

const rpcSkipped = 'failed to get confirmed block: Slot 438210139 was skipped, or missing due to ledger jump to recent snapshot';
assert.equal(classifyBlockError(rpcSkipped, 0), 'skipped');
assert.equal(classifyBlockError('429 Too Many Requests', 0), 'retry');
assert.equal(classifyBlockError('fetch failed', 6), 'unknown');
assert.equal(classifyBlockError(undefined, 6), 'unknown');

assert.equal(dropsSlot({ skipped: true }), true, 'confirmed skip is omitted');
assert.equal(dropsSlot(null), false, 'RPC gave up -> still report the slot');
assert.equal(dropsSlot({ blockHeight: 1 }), false, 'real block is reported');

// Missing WS fee data must degrade to zeros, never throw (this TypeError was the drop).
const extract = slotData => slotData
    ? { feesEarned: slotData.transaction_fee + slotData.priority_fee, tips: slotData.tips }
    : { feesEarned: 0, tips: 0 };
assert.deepEqual(extract(null), { feesEarned: 0, tips: 0 });
assert.deepEqual(extract({ transaction_fee: 1, priority_fee: 2, tips: 3 }), { feesEarned: 3, tips: 3 });

// Group flush: a skipped slot must not force the 20s fallback.
const groupEnd = slot => slot - (slot % 4) + 3;
assert.equal(groupEnd(438210136), 438210139);
assert.equal(groupEnd(438210139), 438210139);
assert.equal(groupEnd(438237213), 438237215, 'mid-group entry still ends at the group boundary');

const pending = new Set();
const expectGroup = s => { for (let i = s; i <= groupEnd(s); i++) pending.add(i); };
const resolve = s => { pending.delete(s); return pending.size === 0; };

expectGroup(438210136);
assert.equal(pending.size, 4);
assert.equal(resolve(438210136), false);
assert.equal(resolve(438210137), false);
assert.equal(resolve(438210138), false);
assert.equal(resolve(438210139), true, 'group complete -> flush immediately, even if one was skipped');

// Joining mid-group (bot restart) must not wait on slots it never saw.
pending.clear();
expectGroup(438237214);
assert.deepEqual([...pending], [438237214, 438237215]);
assert.equal(resolve(438237214), false);
assert.equal(resolve(438237215), true);

// Money path: the WS `completed` payload sends fee/tip fields as lamport STRINGS.
// Mirrors monitor.js buildBlockInfo - a lost Number() here silently ships "37200000.03" SOL.
const buildAmounts = data => ({
    feesEarned: ((Number(data.transaction_fee) || 0) + (Number(data.priority_fee) || 0)) / 1e9,
    tips: (Number(data.tips) || 0) / 1e9,
    totalTransactions: (Number(data.success_nonvote_transaction_cnt) || 0) +
        (Number(data.failed_nonvote_transaction_cnt) || 0)
});

const wsPayload = {
    slot: 391699747, skipped: false,
    transaction_fee: "3720000", priority_fee: "29646572", tips: "1797148",
    success_nonvote_transaction_cnt: 381, failed_nonvote_transaction_cnt: 166
};
assert.deepEqual(buildAmounts(wsPayload), {
    feesEarned: 0.033366572,
    tips: 0.001797148,
    totalTransactions: 547
});
assert.deepEqual(buildAmounts({}), { feesEarned: 0, tips: 0, totalTransactions: 0 });

// Alpenglow FD GUI schema. Mirrors monitor.js normalizeSlot + SETTLED_LEVELS (payloads captured from gui.firedancer.io).
const SETTLED_LEVELS = new Set(["notarized", "rooted", "skipped"]);
function normalizeSlot(p) {
    const skipped = p.level === "skipped";
    return {
        ...p,
        skipped,
        success_nonvote_transaction_cnt: p.success_transaction_cnt ?? p.success_nonvote_transaction_cnt,
        failed_nonvote_transaction_cnt: p.failed_transaction_cnt ?? p.failed_nonvote_transaction_cnt,
        ...(skipped && { transaction_fee: "0", priority_fee: "0", tips: "0" })
    };
}
const agRooted = {
    slot: 459694927, level: 'rooted', notarization_kind: 'regular', finalization_kind: 'slow',
    success_transaction_cnt: 468, failed_transaction_cnt: 333, transaction_fee: '2462500', priority_fee: '16915275', tips: '93602'
};
assert.deepEqual(buildAmounts(normalizeSlot(agRooted)), { feesEarned: 0.019377775, tips: 0.000093602, totalTransactions: 801 });
assert.equal(normalizeSlot(agRooted).skipped, false);

// A skipped slot can still carry the leader's block data - it must count as a skip that earned nothing.
const agSkipped = { slot: 459694943, level: 'skipped', finalization_kind: 'implicit',
    success_transaction_cnt: 485, failed_transaction_cnt: 467, transaction_fee: '2625000', priority_fee: '49152558', tips: '5172463' };
assert.equal(normalizeSlot(agSkipped).skipped, true);
assert.deepEqual(buildAmounts(normalizeSlot(agSkipped)).feesEarned, 0);
assert.deepEqual(buildAmounts(normalizeSlot(agSkipped)).tips, 0);

// Pre-Alpenglow payloads still pass through untouched.
assert.deepEqual(buildAmounts(normalizeSlot({ ...wsPayload, level: 'rooted' })), { feesEarned: 0.033366572, tips: 0.001797148, totalTransactions: 547 });

// Trigger: `completed` is not always sent; skip_notarized is followed by `skipped`, so only that one fires.
assert.deepEqual(['completed', 'notarized', 'rooted', 'skip_notarized', 'skipped'].map(l => SETTLED_LEVELS.has(l)),
    [false, true, true, false, true]);

// Double-send guard: the 4th slot triggers BOTH the size-4 flush and the group-complete flush.
// displayBatch must claim the batch synchronously, before it awaits the send.
let sent = 0;
const batches = new Map();
const displayBatch = async validator => {
    const blocks = batches.get(validator);
    if (!blocks?.length) return;
    batches.set(validator, []);              // claim BEFORE the await
    await new Promise(r => setTimeout(r, 5)); // stands in for displayBlocksTable's RPC/HTTP calls
    sent++;
};
batches.set('v', [1, 2, 3, 4]);
await Promise.all([displayBatch('v'), displayBatch('v')]);
assert.equal(sent, 1, 'two concurrent flushes of one group must send once');

console.log('ok - slot drop + group flush + WS payload + double-send rules');

// Epoch rollover is now tripped by the FD WS boundary slot, not the RPC poll.
// Mirrors monitor.js handleCompletedSlot's trigger condition.
const SLOTS_PER_EPOCH = 432000;
const rollsOver = (slot, firstSlotInEpoch) =>
    firstSlotInEpoch !== null && slot >= firstSlotInEpoch + SLOTS_PER_EPOCH;

const firstSlot = 1013 * SLOTS_PER_EPOCH;
assert.equal(rollsOver(firstSlot, firstSlot), false, 'first slot of the epoch is not a rollover');
assert.equal(rollsOver(firstSlot + SLOTS_PER_EPOCH - 1, firstSlot), false, 'last slot of the epoch is not a rollover');
assert.equal(rollsOver(firstSlot + SLOTS_PER_EPOCH, firstSlot), true, 'first slot of the next epoch rolls over');
assert.equal(rollsOver(firstSlot + SLOTS_PER_EPOCH + 12, firstSlot), true, 'a missed boundary still rolls over');
assert.equal(rollsOver(firstSlot, null), false, 'no schedule loaded yet -> never fires');
