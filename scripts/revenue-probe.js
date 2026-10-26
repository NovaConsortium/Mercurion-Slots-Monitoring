// Read-only probe for the four epoch-end revenue sources we want to add to the
// epoch-change DM (BAM, Marinade SAM, Marinade Select, DoubleZero shreds).
//
// Purpose: measure *when* each source becomes available after an epoch rolls
// over, and whether DoubleZero's collected_usdc_payments is frozen at the flip
// or keeps moving. epochEnd() currently fires at +15min; measurements on epochs
// 1008-1011 said S3 lands ~+65-80min and Select ~+3h. This confirms it live
// before we wire anything into monitor.js.
//
//   node scripts/revenue-probe.js               # targets the epoch in progress
//   node scripts/revenue-probe.js --epoch 1012  # targets a specific epoch
//
// Appends one JSON line per poll to slotsData/revenue-probe.jsonl.

import 'dotenv/config'
import fs from 'fs';
import mongoose from 'mongoose';
import { Connection, PublicKey } from '@solana/web3.js';
import validatorDMSubscriptionSchema from '../schema/validatorDMSubscriptions.js';

const SHRED_PROGRAM = new PublicKey('dzshrr3yL57SB13sJPYHYo3TV8Bo1i1FxkyrZr3bKNE');
const S3_BASE = 'https://doublezero-foundation-public.s3.us-east-2.amazonaws.com/exports/multicast_validator_leader_slots';
const SELECT_API = 'https://institutional-staking.marinade.finance';
const SAM_API = 'https://scoring.marinade.finance/api/v1/scores/sam';
const TRILLIUM_API = 'https://api.trillium.so/validator_rewards';

const POLL_MS = 5 * 60 * 1000;
const STOP_AFTER_END_MIN = 8 * 60;
const LOG_PATH = new URL('../slotsData/revenue-probe.jsonl', import.meta.url);

const connection = new Connection(process.env.rpcUrl || 'https://api.mainnet-beta.solana.com', 'confirmed');

const arg = (name) => {
    const i = process.argv.indexOf(name);
    return i === -1 ? null : process.argv[i + 1];
};

async function getJson(url) {
    try {
        const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
        if (!res.ok) return { ok: false, status: res.status };
        return { ok: true, status: res.status, data: await res.json() };
    } catch (err) {
        return { ok: false, status: 0, error: err.message };
    }
}

async function headUrl(url) {
    try {
        const res = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(15000) });
        return { status: res.status, lastModified: res.headers.get('last-modified') };
    } catch (err) {
        return { status: 0, error: err.message };
    }
}

// Offsets verified against the live account for epochs 1007-1011. Layout comes
// from doublezero-offchain crates/solana-sdk/src/shred_subscription/state.rs.
function decodeShredDistribution(buf) {
    return {
        flags: '0x' + buf.readBigUInt64LE(16).toString(16),
        validatorRewardsProportion: buf.readUInt16LE(42),   // out of 10_000
        totalPublishingValidators: buf.readUInt32LE(44),
        merkleRootSet: !buf.subarray(48, 80).every(b => b === 0),
        collectedUsdc: Number(buf.readBigUInt64LE(80)) / 1e6,
        totalPublishedLeaderSlots: buf.readUInt32LE(272),
    };
}

async function probeDoubleZero(epoch, validators) {
    const out = { distribution: null, s3: null, perValidator: {} };

    const [distPda] = PublicKey.findProgramAddressSync(
        [Buffer.from('shred_distribution'), epochLe(epoch)],
        SHRED_PROGRAM
    );
    out.distributionPda = distPda.toBase58();
    try {
        const acc = await connection.getAccountInfo(distPda);
        out.distribution = acc ? decodeShredDistribution(acc.data) : null;
    } catch (err) {
        out.distribution = { error: err.message };
    }

    const head = await headUrl(`${S3_BASE}/${epoch}.json`);
    out.s3 = { status: head.status, lastModified: head.lastModified ?? null };
    if (head.status === 200) {
        const res = await getJson(`${S3_BASE}/${epoch}.json`);
        if (res.ok) {
            out.s3.entries = res.data.length;
            out.s3.totalLeaderSlots = res.data.reduce((s, x) => s + x.number_of_leader_slots, 0);
            for (const v of validators) {
                const row = res.data.find(x => x.node_identity === v.identity);
                out.perValidator[v.identity] = row
                    ? { leaderSlots: row.number_of_leader_slots, client: row.software_client }
                    : null;
            }
        }
    }

    // Opted-in check is static, but log it so a "0 revenue" line can be told
    // apart from "validator never configured a payout wallet".
    for (const v of validators) {
        const [pda] = PublicKey.findProgramAddressSync(
            [Buffer.from('validator_publisher_rewards'), new PublicKey(v.identity).toBuffer()],
            SHRED_PROGRAM
        );
        try {
            out.perValidator[v.identity] = {
                ...(out.perValidator[v.identity] ?? {}),
                optedIn: (await connection.getAccountInfo(pda)) !== null,
            };
        } catch { /* leave optedIn undefined on RPC hiccup */ }
    }

    return out;
}

function epochLe(epoch) {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(BigInt(epoch));
    return b;
}

async function probeSam(epoch, validators) {
    const res = await getJson(`${SAM_API}?epoch=${epoch}`);
    if (!res.ok) return { ok: false, status: res.status };
    const out = { ok: true, rows: res.data.length, scoringId: res.data[0]?.metadata?.scoringId ?? null, perValidator: {} };
    for (const v of validators) {
        const row = res.data.find(r => r.voteAccount === v.vote);
        out.perValidator[v.vote] = row
            ? {
                effectiveBid: row.effectiveBid,
                marinadeActivatedStakeSol: row.values.marinadeActivatedStakeSol,
                feeSol: row.effectiveBid * row.values.marinadeActivatedStakeSol / 1000,
            }
            : null;
    }
    return out;
}

async function probeSelect(epoch, validators) {
    const res = await getJson(`${SELECT_API}/v1/validator-payouts/epoch?from_epoch=${epoch}&to_epoch=${epoch}`);
    if (!res.ok) return { ok: false, status: res.status };
    const rows = res.data;
    const out = { ok: true, published: rows.length > 0, rows: rows.length, createdAt: rows[0]?.created_at ?? null, perValidator: {} };
    for (const v of validators) {
        const row = rows.find(r => r.vote_account === v.vote);
        out.perValidator[v.vote] = row
            ? {
                // What the bond is actually charged; validator_fee is income and stays out.
                bondChargeSol: (Number(row.distributor_fee_lamports) + Number(row.distribute_to_stakers_lamports) + Number(row.psr_fee_lamports)) / 1e9,
                validatorFeeSol: Number(row.validator_fee_lamports) / 1e9,
                psrFeeSol: Number(row.psr_fee_lamports) / 1e9,
            }
            : null;
    }
    return out;
}

async function probeTrillium(epoch, validators) {
    const out = { perValidator: {} };
    for (const v of validators) {
        const res = await getJson(`${TRILLIUM_API}/${v.vote}`);
        if (!res.ok) { out.perValidator[v.vote] = { error: res.status }; continue; }
        const row = res.data.find(r => r.epoch === epoch);
        out.perValidator[v.vote] = row
            ? {
                hasRow: true,
                bamLamports: row.jito_bam_boost_reward ?? null,
                isBam: row.is_bam,
                isDz: row.is_dz,
                dzMulticast: row.dz_has_multicast,
                blocksProduced: row.blocks_produced,
            }
            : { hasRow: false, latestEpoch: Math.max(...res.data.map(r => r.epoch)) };
    }
    return out;
}

// One-shot assertion mode for the numbers monitor.js now puts in the epoch-change DM.
// The strong check is cross-source: Marinade's Select payout rows and its SAM auction
// result both have to reproduce the amount the validator-bonds program actually
// settled on chain. If Marinade changes a field's meaning, this fails instead of the
// DM quietly reporting a wrong fee.
const BONDS_PROGRAM = 'vBoNdEvzMrSai7is21XgVYik65mqtaKXuSdMBJ1xkW4';
const SETTLEMENT_DISCRIMINATOR_B58 = 'AD24AwEsvU5';

async function settlementTotalSol(bondPubkey, epoch) {
    const accounts = await connection.getProgramAccounts(new PublicKey(BONDS_PROGRAM), {
        filters: [
            { memcmp: { offset: 0, bytes: SETTLEMENT_DISCRIMINATOR_B58 } },
            { memcmp: { offset: 8, bytes: bondPubkey } },
        ],
    });
    for (const { account } of accounts) {
        if (Number(account.data.readBigUInt64LE(144)) === epoch) {
            return Number(account.data.readBigUInt64LE(104)) / 1e9;   // max_total_claim
        }
    }
    return null;
}

async function runCheck(epoch) {
    let failures = 0;
    const check = (name, pass, detail) => {
        console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
        if (!pass) failures++;
    };

    const select = await probeSelect(epoch, []);
    check(`select payouts published for epoch ${epoch}`, select.ok && select.published,
        select.ok ? `rows=${select.rows} createdAt=${select.createdAt}` : `status=${select.status}`);

    const sam = await probeSam(epoch, []);
    check(`sam scoring available for epoch ${epoch}`, sam.ok && sam.rows > 0,
        sam.ok ? `rows=${sam.rows} scoringId=${sam.scoringId}` : `status=${sam.status}`);

    if (!select.published || !sam.ok) {
        console.log(`\n${failures} failure(s) — sources not ready, cannot cross-check.`);
        return failures;
    }

    const [instBonds, bidBonds, payouts, samRows] = await Promise.all([
        getJson(`https://validator-bonds-api.marinade.finance/bonds/institutional`),
        getJson(`https://validator-bonds-api.marinade.finance/bonds/bidding`),
        getJson(`${SELECT_API}/v1/validator-payouts/epoch?from_epoch=${epoch}&to_epoch=${epoch}`),
        getJson(`${SAM_API}?epoch=${epoch}`),
    ]);

    // Select: distributor_fee + staker top-up + psr_fee must equal max_total_claim exactly.
    // validator_fee is income the validator keeps and must NOT be in the sum.
    const instBond = instBonds.data.bonds.find(b => payouts.data.some(p => p.vote_account === b.vote_account));
    const payout = payouts.data.find(p => p.vote_account === instBond.vote_account);
    const selectCharge = (Number(payout.distributor_fee_lamports) + Number(payout.distribute_to_stakers_lamports) + Number(payout.psr_fee_lamports)) / 1e9;
    const onChainSelect = await settlementTotalSol(instBond.pubkey, epoch);
    // Tolerance is 1000 lamports: the API sum runs 0-105 lamports above the settled
    // amount (<=0.3ppm, merkle leaf rounding) across the epoch-1011 set. That is three
    // orders of magnitude below the 4dp the embed prints, while still being tight
    // enough that a wrong field — validator_fee is ~0.27 SOL — fails here.
    check('select charge == on-chain settlement',
        onChainSelect !== null && Math.abs(selectCharge - onChainSelect) < 1e-6,
        `api=${selectCharge} onchain=${onChainSelect} delta=${Math.round((selectCharge - onChainSelect) * 1e9)} lamports vote=${instBond.vote_account}`);

    check('validator_fee excluded from select charge',
        Number(payout.validator_fee_lamports) > 0 && Math.abs(selectCharge + Number(payout.validator_fee_lamports) / 1e9 - onChainSelect) > 1e-6,
        `validator_fee=${Number(payout.validator_fee_lamports) / 1e9} SOL stays with the validator`);

    // SAM: effectiveBid x stake / 1000 should land within ~0.1% of the settled amount.
    // bidPmpe would be several times larger, so a unit or field mixup fails loudly.
    const samRow = samRows.data.find(r => r.values?.marinadeActivatedStakeSol > 0
        && bidBonds.data.bonds.some(b => b.vote_account === r.voteAccount));
    const samBond = bidBonds.data.bonds.find(b => b.vote_account === samRow.voteAccount);
    const samFee = samRow.effectiveBid * samRow.values.marinadeActivatedStakeSol / 1000;
    const onChainSam = await settlementTotalSol(samBond.pubkey, epoch);
    check('sam fee within 0.1% of on-chain settlement',
        onChainSam !== null && Math.abs(samFee - onChainSam) / onChainSam < 0.001,
        `formula=${samFee.toFixed(6)} onchain=${onChainSam} vote=${samRow.voteAccount}`);

    check('sam uses effectiveBid, not bidPmpe',
        Math.abs(samRow.revShare.bidPmpe * samRow.values.marinadeActivatedStakeSol / 1000 - onChainSam) / onChainSam > 0.001,
        `bidPmpe would give ${(samRow.revShare.bidPmpe * samRow.values.marinadeActivatedStakeSol / 1000).toFixed(6)}`);

    console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} failure(s).`);
    return failures;
}

async function loadValidators() {
    if (!process.env.mongoUri) return [];
    try {
        await mongoose.connect(process.env.mongoUri);
        const subs = await validatorDMSubscriptionSchema.find().select('validatorAddress validatorVoteAddress');
        await mongoose.disconnect();
        return subs.map(s => ({ identity: s.validatorAddress, vote: s.validatorVoteAddress }));
    } catch (err) {
        console.error('mongo read failed, falling back to --vote/--identity:', err.message);
        return [];
    }
}

async function main() {
    if (process.argv.includes('--check')) {
        const epoch = Number(arg('--epoch') ?? (await connection.getEpochInfo()).epoch - 1);
        process.exit(await runCheck(epoch) === 0 ? 0 : 1);
    }

    let validators = await loadValidators();
    if (arg('--vote') && arg('--identity')) {
        validators = [{ vote: arg('--vote'), identity: arg('--identity') }];
    }
    if (validators.length === 0) {
        console.error('No validators to probe. Pass --vote <votePubkey> --identity <identityPubkey>.');
        process.exit(1);
    }

    const startEpoch = (await connection.getEpochInfo()).epoch;
    const targetEpoch = Number(arg('--epoch') ?? startEpoch);

    console.log(`Probing epoch ${targetEpoch} across ${validators.length} validator(s). Logging to ${LOG_PATH.pathname}`);
    console.log(validators.map(v => `  ${v.vote}`).join('\n'));

    let epochEndUnix = null;

    for (;;) {
        const now = Date.now();
        const info = await connection.getEpochInfo();
        const ended = info.epoch > targetEpoch;

        // Exact rollover time, resolved once from the first block of the next epoch
        // so the log lines up with wall clock rather than our 5-minute poll grid.
        if (ended && epochEndUnix === null) {
            try { epochEndUnix = await connection.getBlockTime((targetEpoch + 1) * 432000); } catch { /* retry next poll */ }
        }
        const minutesAfterEnd = epochEndUnix ? Math.round((now / 1000 - epochEndUnix) / 60) : null;

        const [dz, sam, select, trillium] = await Promise.all([
            probeDoubleZero(targetEpoch, validators),
            probeSam(targetEpoch, validators),
            probeSelect(targetEpoch, validators),
            probeTrillium(targetEpoch, validators),
        ]);

        const entry = {
            ts: new Date(now).toISOString(),
            targetEpoch, ended, minutesAfterEnd,
            epochNow: info.epoch, slotIndex: info.slotIndex,
            dz, sam, select, trillium,
        };
        fs.appendFileSync(LOG_PATH, JSON.stringify(entry) + '\n');

        console.log(
            `[${entry.ts}] ep${info.epoch} ${ended ? `+${minutesAfterEnd ?? '?'}min` : `${info.slotIndex}/432000`} | ` +
            `dz.usdc=${dz.distribution?.collectedUsdc ?? 'n/a'} dz.s3=${dz.s3?.status} ` +
            `dz.final=${dz.distribution?.merkleRootSet ?? 'n/a'} sam=${sam.ok ? 'ok' : sam.status} ` +
            `select=${select.published ? select.createdAt : 'empty'}`
        );

        // DZ merkle finalization ran >32h behind on ep1011, so it is logged but
        // never gates the stop — the DM only needs S3 + Select + SAM.
        const ready = dz.s3?.status === 200 && select.published && sam.ok;
        if (ended && (ready || (minutesAfterEnd ?? 0) > STOP_AFTER_END_MIN)) {
            console.log(ready ? 'All sources ready — stopping.' : 'Hit 8h cap — stopping.');
            break;
        }

        await new Promise(r => setTimeout(r, POLL_MS));
    }
}

main().catch(err => { console.error(err); process.exit(1); });
