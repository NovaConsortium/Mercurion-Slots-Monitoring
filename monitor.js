import 'dotenv/config'
import WebSocket from 'ws';
import { ContainerBuilder, MessageFlags, SectionBuilder, TextDisplayBuilder, ThumbnailBuilder, SeparatorSpacingSize } from "discord.js";
import { Connection, PublicKey, StakeProgram } from '@solana/web3.js';
import validatorDMSubscriptionSchema from "./schema/validatorDMSubscriptions.js";
import validatorSubscriptionSchema from './schema/validatorSubscriptions.js';
import validatorTips from './schema/validatorTips.js';
import { loadValidatorLists, getMainnetList } from './validatorList.js';
let ws = null;
let reconnectInterval = null;
let isReconnecting = false;
const pendingRequests = new Map();
const SLOTS_PER_EPOCH = 432000;
const SETTLED_LEVELS = new Set(["notarized", "rooted", "skipped"]);

// svt.one under Alpenglow: tvcRank ranks by creditsRatio (share of the max inflation reward, 0..1), and
// (next)EpochVoteAccount === false means the validator is not in that epoch's admitted (VAT) set.
const ADMISSION_REASONS = { no_bls_key: "No BLS key", insufficient_balance: "Low vote balance", unknown: "Reason unknown" };
const ratioPct = r => r == null ? "-" : `${(r * 100).toFixed(2)}%`;
const notAdmitted = reason => `\`🟥 Not admitted\` (${ADMISSION_REASONS[reason] || reason || "Reason unknown"})`;

// Alpenglow FD GUI schema -> the shape the rest of the bot reads. There's no `skipped` flag any more
// (a skip is level "skipped"), and with no vote txs the counts dropped the `nonvote_` prefix.
// A skipped slot can still carry block data (the leader built it, the cluster skipped it): zero it, it earned nothing.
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
import fs from 'fs';
import readline from 'readline';
let logStream = fs.createWriteStream("./slotsData/slot-current.jsonl", { flags: "a" });
import client from './index.js';
import { EventEmitter } from 'events';

class SolanaContinuousValidatorMonitor extends EventEmitter {
    constructor() {
        super();
        this.connection = new Connection(process.env.rpcUrl, { commitment: 'confirmed' });
        this.validatorAddresses = [];
        this.currentEpoch = null;
        this.leaderSchedule = {};
        this.lastCheckedSlot = 0;
        this.isMonitoring = false;
        this.monitoringInterval = null;
        this.processedSlots = new Set();
        this.isProcessing = false;
        this.solPriceUSD = 0;
        this.lastPriceUpdate = 0;
        this.priceUpdateInterval = 300000;
        this.pendingBlocks = new Map();
        this.batchTimeouts = new Map();
        this.pendingGroupSlots = new Map();
        this.reconnectAttempts = 0;
        this.currentWsUrl = process.env.fdWsEndpoint;
        this.rolloverInProgress = false;
        this.pingInterval = null;


        this.epochInfoCache = { data: null, timestamp: 0, ttl: 30000 };
        this.voteAccountsCache = { data: null, timestamp: 0, ttl: 60000 };
        this.validatorDataCache = new Map();
        this.validatorListCache = { data: null, timestamp: 0, ttl: 300000 };


        this.slotToValidatorMap = new Map();
        this.firstSlotInEpoch = null;


        this.cacheCleanupInterval = setInterval(() => {
            this.cleanupCaches();
        }, 300000);
    }

    connectWebSocket() {
        if (isReconnecting) return;

        console.log('Connecting to WebSocket...');
        ws = new WebSocket(this.currentWsUrl);

        // Arrow, not `function`: `this` was the socket, so reconnectAttempts never reset and the
        // 3rd cumulative reconnect pinned the bot to the fallback URL for the rest of its life.
        ws.on('open', () => {
            console.log('WebSocket connected successfully');
            isReconnecting = false;

            this.reconnectAttempts = 0;

            if (reconnectInterval) {
                clearInterval(reconnectInterval);
                reconnectInterval = null;
            }
        });

        ws.on('close', (code, reason) => {
            console.log(`WebSocket closed - Code: ${code}, Reason: ${reason}`);
            this.attemptReconnect();
        });

        ws.on('error', (err) => {
            console.error('WebSocket error:', err);
            this.attemptReconnect();
        });

        ws.on("message", (data) => {
            let parsed;
            try {
                parsed = JSON.parse(data);
            } catch {
                return;
            }

            if (parsed.topic === "slot" && parsed.value?.publish) parsed.value.publish = normalizeSlot(parsed.value.publish);

            // Alpenglow: a produced slot goes completed -> notarized -> rooted (`completed` is sometimes
            // never sent) and a skip goes skip_notarized -> skipped. First settled level wins,
            // processedSlots dedups the rest. Log on `rooted` only so slot-<epoch>.jsonl stays one row per slot.
            const level = parsed.value?.publish?.level;
            if (parsed.topic === "slot" && parsed.key === "update" && SETTLED_LEVELS.has(level)) {
                if (level === "rooted") logStream.write(JSON.stringify(parsed.value.publish) + "\n");
                this.handleCompletedSlot(parsed.value.publish);
            }
            if (parsed.topic === "slot" && parsed.key === "query" && parsed.value?.publish) {
                const slotNum = parsed.value.publish.slot;

                for (const [requestId, req] of pendingRequests.entries()) {
                    if (req.pendingSlots.has(slotNum)) {
                        req.data.push(parsed.value.publish);
                        req.pendingSlots.delete(slotNum);

                        req.totalTips += parsed.value.publish.tips || 0;
                        req.totalFees += (Number(parsed.value.publish.transaction_fee) || 0) +
                            (Number(parsed.value.publish.priority_fee) || 0);

                        if (req.pendingSlots.size === 0) {
                            pendingRequests.delete(requestId);
                            req.resolve({
                                allData: req.data,
                                totalTips: req.totalTips,
                                totalFees: req.totalFees
                            });
                        }
                    }
                }
            }
        });

    }

    attemptReconnect() {
        if (isReconnecting) return;
        isReconnecting = true;
        this.reconnectAttempts++;

        console.log(`Attempting to reconnect WebSocket (#${this.reconnectAttempts}) in 5 seconds...`);

        if (this.reconnectAttempts > 2) {
            if (this.currentWsUrl !== process.env.fdFallbackWs) {
                console.log('Switching to fallback WebSocket URL');
                this.currentWsUrl = process.env.fdFallbackWs;
            }
        }

        if (ws) {
            try {
                ws.removeAllListeners();
                ws.terminate ? ws.terminate() : ws.close();
            } catch (error) {
                console.log("Something Went Wrong With Reconnecting...", error)
            }
            ws = null;
        }

        reconnectInterval = setTimeout(() => {
            isReconnecting = false;
            this.connectWebSocket();
        }, 5000);
    }


    getCachedData(cache, fetchFunction) {
        const now = Date.now();
        if (cache.data && (now - cache.timestamp) < cache.ttl) {
            return cache.data;
        }
        return null;
    }

    setCachedData(cache, data) {
        cache.data = data;
        cache.timestamp = Date.now();
    }


    cleanupCaches() {
        const now = Date.now();


        for (const [key, value] of this.validatorDataCache.entries()) {
            if (now - value.timestamp > 300000) {
                this.validatorDataCache.delete(key);
            }
        }


        if (this.processedSlots.size > 2000) {
            const slotsArray = Array.from(this.processedSlots).sort((a, b) => a - b);
            this.processedSlots = new Set(slotsArray.slice(-1000));
        }
    }

    async fetchSOLPrice() {
        const now = Date.now();
        if (this.solPriceUSD > 0 && (now - this.lastPriceUpdate) < this.priceUpdateInterval) {
            return this.solPriceUSD;
        }

        try {
            const response = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd');
            if (response.ok) {
                const data = await response.json();
                this.solPriceUSD = data.solana?.usd || 0;
                this.lastPriceUpdate = now;
                return this.solPriceUSD;
            }
        } catch (error) {
            console.log("Error fetching SOL price:", error)
            return this.solPriceUSD;
        }

        console.log(this.solPriceUSD)
        return this.solPriceUSD;
    }


    async getEpochInfo(commitment = 'confirmed') {
        const cached = this.getCachedData(this.epochInfoCache);
        if (cached) return cached;

        try {
            const epochInfo = await this.connection.getEpochInfo(commitment);
            this.setCachedData(this.epochInfoCache, epochInfo);
            return epochInfo;
        } catch (error) {
            console.error('Error fetching epoch info:', error);
            return null;
        }
    }


    async getVoteAccounts() {
        const cached = this.getCachedData(this.voteAccountsCache);
        if (cached) return cached;

        try {
            const voteAccounts = await this.connection.getVoteAccounts();
            this.setCachedData(this.voteAccountsCache, voteAccounts);
            return voteAccounts;
        } catch (error) {
            console.error('Error fetching vote accounts:', error);
            return null;
        }
    }


    async getValidatorData(validatorVoteAddress, currentEpoch) {
        const cacheKey = `${validatorVoteAddress}-${currentEpoch}`;
        const cached = this.validatorDataCache.get(cacheKey);
        if (cached && (Date.now() - cached.timestamp) < 60000) {
            return cached.data;
        }

        try {
            const [valiData, jpoolData, jpoolScores, valiStats, pendingStake] = await Promise.all([
                fetch(`https://api.validators.svt.one/validators-history/history?network=mainnet&vote_id=${validatorVoteAddress}&epoch_count=1&epoch_from=${currentEpoch}`).then(r => r.json()),
                fetch(`https://api.jpool.one/validators?fields=apy,is_jito,jito_apy,stake_concentration,data_center,node_ip,jito_commission_bps,skip_rate,uptime&build=0.3.0&vote=${validatorVoteAddress}`).then(r => r.json()),
                fetch(`https://api.validators.svt.one/jpool-scores/${currentEpoch}/${validatorVoteAddress}`).then(r => r.json()),
                fetch(`https://api.validators.svt.one/validators/list?network=mainnet&select=voteId,validatorId,svName,keybaseUsername,iconUrl,name,nodeVersion,slotIndex,leaderSlotsTotal,leaderSlotsDone,leaderSlotsEpoch,details,tvcRank,creditsRatio,nextEpochVoteAccount,nextEpochAdmissionFailure&vote_id=${validatorVoteAddress}`).then(r => r.json()),
                fetch(`https://api.jpool.one/validators/${validatorVoteAddress}/pending-stake?build=0.3.0`).then(r => r.json())
            ]);

            const data = {
                valiData: valiData.data?.[0] || {},
                jpoolData: jpoolData?.[0] || {},
                jpoolScores: jpoolScores.data?.[0] || {},
                valiStats: valiStats.data?.[0] || {},
                pendingStake: pendingStake || {}
            };

            this.validatorDataCache.set(cacheKey, { data, timestamp: Date.now() });
            return data;
        } catch (error) {
            console.error('Error fetching validator data:', error);
            return null;
        }
    }

    solToUSD(solAmount) {
        return (parseFloat(solAmount) * this.solPriceUSD).toFixed(2);
    }

    async initialize(validatorAddresses) {
        this.validatorAddresses = validatorAddresses;
        const currentSlot = await this.connection.getSlot('confirmed');
        this.lastCheckedSlot = currentSlot;
        await this.fetchSOLPrice();
        await this.updateLeaderSchedule();
    }

    deepEqual(a, b) {
        if (a === b) return true;
        if (Array.isArray(a) && Array.isArray(b)) {
            if (a.length !== b.length) return false;
            for (let i = 0; i < a.length; i++) if (!this.deepEqual(a[i], b[i])) return false;
            return true;
        }
        if (typeof a === 'object' && a && typeof b === 'object' && b) {
            const ka = Object.keys(a), kb = Object.keys(b);
            if (ka.length !== kb.length) return false;
            for (const k of ka) if (!this.deepEqual(a[k], b[k])) return false;
            return true;
        }
        return false;
    }

    async fetchLeaderScheduleRPC(slot) {
        try {
            const res = await fetch(process.env.rpcUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    jsonrpc: '2.0',
                    id: 1,
                    method: 'getLeaderSchedule',
                    params: [slot]
                })
            });
            const data = await res.json();
            return data.result || null;
        } catch (error) {
            console.error('Error fetching leader schedule via RPC:', error);
            return null;
        }
    }

    async updateLeaderSchedule(slot = null) {
        try {
            const epochInfo = await this.getEpochInfo('confirmed');
            this.currentEpoch = epochInfo.epoch;
            // Lets the WS handler map slot -> validator synchronously, with no epochInfo round-trip.
            this.firstSlotInEpoch = epochInfo.absoluteSlot - epochInfo.slotIndex;

            let newSchedule;
            do {
                const leaderSchedule = await this.connection.getLeaderSchedule(slot, { commitment: 'confirmed' }) || {};
                newSchedule = {};
                this.validatorAddresses.forEach(validator => {
                    newSchedule[validator] = leaderSchedule[validator] || [];
                });

                if (!this.deepEqual(this.leaderSchedule, newSchedule)) {
                    this.leaderSchedule = newSchedule;

                    this.buildSlotLookupMap();

                    break;
                } else {

                    await new Promise(r => setTimeout(r, 5000));
                }
            } while (true);

        } catch (error) {
            console.error('Error updating leader schedule:', error);
        }
    }

    buildSlotLookupMap() {

        this.slotToValidatorMap.clear();


        for (const [validator, slots] of Object.entries(this.leaderSchedule)) {
            for (const relativeSlot of slots) {
                this.slotToValidatorMap.set(relativeSlot, validator);
            }
        }

        console.log(`🗺️ Built slot lookup map with ${this.slotToValidatorMap.size} slots for ${Object.keys(this.leaderSchedule).length} validators`);
    }

    isTargetValidatorSlot(slot, epochInfo) {
        const relativeSlot = slot - epochInfo.absoluteSlot + epochInfo.slotIndex;

        return this.slotToValidatorMap.get(relativeSlot) || null;
    }

    leaderForSlot(slot) {
        if (this.firstSlotInEpoch === null) return null;
        return this.slotToValidatorMap.get(slot - this.firstSlotInEpoch) || null;
    }

    async getBlockDetails(slot, retryCount = 0) {
        try {


            return await this.connection.getBlock(slot, {
                encoding: 'json',
                transactionDetails: 'none',
                rewards: false,
                maxSupportedTransactionVersion: 0
            });
        } catch (error) {
            // A skipped slot is permanent (leader produced no block) -> {skipped:true}, batch sends fewer.
            // Everything else (429, timeouts, transient RPC) is retryable: giving up permanently drops the
            // slot (it's already in processedSlots, lastCheckedSlot moved past it) so the leader's 4-slot
            // batch flushes with 3. Retry within the 8s batch window (backoff capped, ~4s worst case).
            // ponytail: bump retryCount cap / batch timeout if the RPC stays saturated longer than this.
            const skipped = /skipped/i.test(error.message || '');
            if (skipped) return { skipped: true };
            if (retryCount < 6) {
                await new Promise(resolve => setTimeout(resolve, Math.min(2000, 400 * Math.pow(2, retryCount))));
                return await this.getBlockDetails(slot, retryCount + 1);
            }
            // Retries exhausted: we do NOT know the slot was skipped, so don't drop it.
            return null;
        }
    }

    async getEarnedCurrentEpoch(validatorVoteAddress) {
        const currentEpoch = this.currentEpoch;

        try {
            let res = await fetch(`https://api.validators.svt.one/validators-history/history?network=mainnet&vote_id=${validatorVoteAddress}&epoch_count=1000&epoch_from=${currentEpoch}`);
            res = await res.json();

            const filtered = res.data.filter(item => item.epoch === currentEpoch)[0];
            if (!filtered) return {
                leaderRewards: 0,
                votingFees: 0,
                commissionReward: 0,
                mevCommission: 0
            }
            return {
                leaderRewards: parseFloat(filtered.votingReward) / 1e9,
                votingFees: (Number(filtered.votingFee) + Number(filtered.vatDebit || 0)) / 1e9, // Alpenglow: vote fees replaced by VAT
                commissionReward: parseFloat(filtered.commissionReward) / 1e9,
                mevCommission: res.data[res.data.length - 2].mevCommission / 10000
            };
        } catch (error) {
            console.error('Error fetching current epoch earnings:', error);
            return {
                leaderRewards: 0,
                votingFees: 0,
                commissionReward: 0,
                mevCommission: 0
            };
        }
    }

    async getSlot(slotNumber, validatorAddress, retryCount = 0) {
        const res = await this.querySlot([slotNumber], 2500);
        const data = res?.allData?.[0];

        // The WS index lags the leader's own slots, and a reconnect drops the query outright.
        // Before this returned undefined and `data.slot` threw, killing processValidatorBlock ->
        // the slot vanished from the leader's 4-slot message. Retry inside the batch window.
        // ponytail: 3 tries x 2.5s ~= 7.5s worst case, under the 20s batch flush.
        if (!data) {
            if (retryCount < 2) return this.getSlot(slotNumber, validatorAddress, retryCount + 1);
            console.warn(`[SLOT] No WS data for ${slotNumber} after retries; reporting slot without fee data`);
            return null;
        }

        const feesLamports = (Number(data?.transaction_fee) || 0) + (Number(data?.priority_fee) || 0);
        await this.updateValidatorTips(validatorAddress, slotNumber, data?.tips || 0, feesLamports, this.currentEpoch);

        return {
            slot: data.slot,
            tips: data.tips / 1e9,
            skipped: data.skipped,
            transaction_fee: data.transaction_fee / 1e9,
            priority_fee: data.priority_fee / 1e9,
            success_transactions: data.success_nonvote_transaction_cnt,
            failed_transactions: data.failed_nonvote_transaction_cnt
        };
    }

    async extractFeesAndTips(slot, validatorAddress) {
        const slotData = await this.getSlot(slot, validatorAddress);
        if (!slotData) return { feesEarned: 0, tips: 0, transactionCount: 0 };

        const feesEarned = slotData.transaction_fee + slotData.priority_fee;
        const tips = slotData?.tips || 0;
        const transactionCount = slotData.success_transactions + slotData.failed_transactions;

        return { feesEarned, tips, transactionCount };
    }

    async updateValidatorTips(validatorAddress, slot, tipsLamports, feesLamports, currentEpoch) {
        try {
            const tipsSOL = tipsLamports / 1e9;
            const feesSOL = feesLamports / 1e9;
            const updateResult = await validatorTips.findOneAndUpdate(
                {
                    validatorAddress: validatorAddress,
                    'epochs.epochNumber': currentEpoch
                },
                {
                    $inc: {
                        'epochs.$.totalTipsSOL': tipsSOL,
                        'epochs.$.totalTipsLamports': tipsLamports,
                        'epochs.$.totalFeesSOL': feesSOL,
                        'epochs.$.blockCount': 1
                    },
                    $push: {
                        'epochs.$.blocks': {
                            slot: slot,
                            tipsSOL: tipsSOL,
                            tipsLamports: tipsLamports,
                            blockTime: new Date()
                        }
                    },
                    $set: {
                        lastUpdated: new Date()
                    }
                },
                { new: true }
            );

            if (!updateResult) {
                await validatorTips.findOneAndUpdate(
                    { validatorAddress: validatorAddress },
                    {
                        $push: {
                            epochs: {
                                epochNumber: currentEpoch,
                                totalTipsSOL: tipsSOL,
                                totalTipsLamports: tipsLamports,
                                totalFeesSOL: feesSOL,
                                blockCount: 1,
                                epochStartDate: new Date(),
                                blocks: [{
                                    slot: slot,
                                    tipsSOL: tipsSOL,
                                    tipsLamports: tipsLamports,
                                    blockTime: new Date()
                                }]
                            }
                        },
                        $set: {
                            lastUpdated: new Date()
                        }
                    },
                    {
                        upsert: true,
                        new: true
                    }
                );
            }


            await validatorTips.updateOne(
                { validatorAddress: validatorAddress },
                {
                    $push: {
                        epochs: {
                            $each: [],
                            $sort: { epochNumber: -1 },
                            $slice: 10
                        }
                    }
                }
            );
        } catch (error) {
            console.error('Error updating validator tips:', error);
            throw error;
        }
    }

    async getCurrentEpochTips(validatorAddress, currentEpoch = null) {
        try {
            if (!currentEpoch) {
                currentEpoch = this.currentEpoch;
            }
            const validator = await validatorTips.findOne(
                { validatorAddress: validatorAddress },
                { epochs: { $elemMatch: { epochNumber: currentEpoch } } }
            );

            if (validator && validator.epochs.length > 0) {
                return validator.epochs[0];
            }

            return {
                epochNumber: currentEpoch,
                totalTipsSOL: 0,
                totalTipsLamports: 0,
                totalFeesSOL: 0,
                blockCount: 0
            };
        } catch (error) {
            console.error('Error getting current epoch tips:', error);
            return null;
        }
    }

    lamportsToSol(lamports) {
        return (parseFloat(lamports) / 1_000_000_000).toFixed(9);
    }

    generateRequestId() {
        return Date.now() + "-" + Math.random().toString(36).slice(2);
    }

    async querySlot(slots, timeoutMs = 5000) {
        return new Promise((resolve, reject) => {
            const requestId = this.generateRequestId();

            // Mid-reconnect ws is null; sending threw and took the caller down with it.
            if (ws?.readyState !== WebSocket.OPEN) {
                return resolve({ allData: [], totalTips: 0, totalFees: 0 });
            }

            pendingRequests.set(requestId, {
                pendingSlots: new Set(slots),
                data: [],
                totalTips: 0,
                totalFees: 0,
                resolve,
                reject
            });

            for (const slot of slots) {
                ws.send(JSON.stringify({
                    topic: "slot",
                    key: "query",
                    id: slot,
                    params: { slot }
                }));
            }

            setTimeout(() => {
                if (pendingRequests.has(requestId)) {
                    const req = pendingRequests.get(requestId);
                    pendingRequests.delete(requestId);
                    req.resolve({
                        allData: req.data,
                        totalTips: req.totalTips,
                        totalFees: req.totalFees
                    });
                }
            }, timeoutMs);
        });
    }

    // FD pushes a `completed` payload for every slot carrying the same fields the `query` round-trip
    // returns, so a monitored slot needs neither RPC nor query - the data is already in hand. This is
    // the primary path; the RPC poll in monitorForNewBlocks is now only a backstop for WS downtime.
    async handleCompletedSlot(data) {
        const slot = Number(data?.slot);
        if (!Number.isFinite(slot) || this.processedSlots.has(slot)) return;

        // FD sees the boundary before RPC 'confirmed' does. Fire-and-forget: the rollover awaits a
        // leader-schedule rebuild (seconds to minutes) and must not stall slot handling behind it.
        if (this.firstSlotInEpoch !== null && slot >= this.firstSlotInEpoch + SLOTS_PER_EPOCH) {
            this.handleEpochRollover(slot).catch(err => console.error('Epoch rollover failed:', err));
        }

        const validator = this.leaderForSlot(slot);
        if (!validator) return;

        this.processedSlots.add(slot);
        this.expectGroup(validator, slot);
        console.log(`[WS] Slot ${slot} completed for ${validator.substring(0, 8)}...${data.skipped ? ' (skipped)' : ''}`);

        try {
            // A skipped slot has no block to report, but it still settles the group below so the
            // message goes out immediately instead of waiting on the 20s fallback.
            if (!data.skipped) {
                await this.fetchSOLPrice();
                const feesLamports = (Number(data.transaction_fee) || 0) + (Number(data.priority_fee) || 0);
                await this.updateValidatorTips(validator, slot, Number(data.tips) || 0, feesLamports, this.currentEpoch);
                this.addToBatch(validator, this.buildBlockInfo(slot, validator, data));
            }
        } catch (error) {
            console.error(`Error handling completed slot ${slot}:`, error);
        }

        await this.settleGroupSlot(validator, slot);
    }

    buildBlockInfo(slot, validator, data) {
        const feesEarned = ((Number(data.transaction_fee) || 0) + (Number(data.priority_fee) || 0)) / 1e9;
        const tips = (Number(data.tips) || 0) / 1e9;
        const totalEarnings = feesEarned + tips;

        return {
            slot,
            validator,
            feesEarned,
            feesEarnedUSD: this.solToUSD(feesEarned),
            tips,
            tipsUSD: this.solToUSD(tips),
            totalEarnings,
            totalEarningsUSD: this.solToUSD(totalEarnings),
            totalTransactions: (Number(data.success_nonvote_transaction_cnt) || 0) +
                (Number(data.failed_nonvote_transaction_cnt) || 0),
            timestamp: new Date().toISOString()
        };
    }

    async settleGroupSlot(validator, slot) {
        if (this.resolveGroupSlot(validator, slot) && this.pendingBlocks.get(validator)?.length) {
            console.log(`[BATCH] ✅ Group complete for ${validator.substring(0, 8)}..., sending now`);
            await this.flushBatch(validator);
        }
    }

    async processValidatorBlock(slot, validatorAddress) {

        const [block, slotData] = await Promise.all([
            this.getBlockDetails(slot),
            this.extractFeesAndTips(slot, validatorAddress)
        ]);

        // Only a confirmed skip justifies omitting the slot from the batch. A null block means the
        // RPC never answered - report the slot anyway (fees/tips come from the WS feed).
        if (block?.skipped) return null;

        const { feesEarned, tips, transactionCount } = slotData;
        const totalEarnings = feesEarned + tips;



        return {
            slot: slot,
            validator: validatorAddress,
            blockHeight: block?.blockHeight,
            blockTime: block?.blockTime ? new Date(block.blockTime * 1000).toISOString() : 'N/A',
            feesEarned: feesEarned,
            feesEarnedUSD: this.solToUSD(feesEarned),
            tips: tips,
            tipsUSD: this.solToUSD(tips),
            totalEarnings: totalEarnings,
            totalEarningsUSD: this.solToUSD(totalEarnings),
            totalTransactions: transactionCount || 0,
            parentSlot: block?.parentSlot,
            timestamp: new Date().toISOString()
        };
    }

    async displayBlocksTable(blocks, validator) {
        if (!blocks?.length) return;

        const sortedBlocks = blocks.sort((a, b) => b.slot - a.slot);
        let desc = "";

        sortedBlocks.forEach(block => {
            const slot = block.slot.toString();

            desc += `[\`${slot}\`](https://solana.fm/block/${slot}?cluster=mainnet-alpha)\n**Fees:** <:sol:1397286031593705512> ${parseFloat(block.feesEarned).toFixed(3)} ($${block.feesEarnedUSD})\n**Tips:** <:sol:1397286031593705512> ${parseFloat(block.tips).toFixed(3)} ($${block.tipsUSD})\n\n`;
        });

        const nextSlotData = await this.getNextValidatorSlotData(validator, sortedBlocks[0].slot);

        const voteAccounts = await this.getVoteAccounts();
        const allAccounts = [...voteAccounts.current, ...voteAccounts.delinquent];
        const validatorAccount = allAccounts.find(account => account.nodePubkey === nextSlotData.validator.trim());

        const currentEpochEarnings = await this.getEarnedCurrentEpoch(validatorAccount.votePubkey);
        const currentEpochTips = await this.getCurrentEpochTips(validator);
        const mevCommission = parseFloat(currentEpochEarnings.mevCommission);

        const totalFeesSOL = sortedBlocks.reduce((sum, block) => sum + block.feesEarned, 0);
        const totalTipsSOL = sortedBlocks.reduce((sum, block) => sum + block.tips, 0);
        const totalEarnings = totalFeesSOL + (totalTipsSOL * mevCommission);
        const totalTxs = sortedBlocks.reduce((sum, block) => sum + block.totalTransactions, 0);

        const leaderRewards = currentEpochTips?.totalFeesSOL || 0;

        const validatorData = await this.getValidatorData(validatorAccount.votePubkey, this.currentEpoch);
        const info = validatorData?.valiStats || {};

        const nextTimeinMS = Math.floor((Date.now() + nextSlotData.msUntilNext) / 1000);

        const container = new ContainerBuilder();

        const text = new TextDisplayBuilder()
            .setContent(`### New Leader Slot for [${info.name}](https://solscan.io/account/${validatorAccount.votePubkey})`);

        container.addTextDisplayComponents(text);

        const section2 = new SectionBuilder()
            .addTextDisplayComponents(
                new TextDisplayBuilder().setContent(desc)
            )
            .setThumbnailAccessory(
                new ThumbnailBuilder()
                    .setURL(info.iconUrl || "https://media.discordapp.net/attachments/1366369127953989692/1399394706504290555/svgviewer-png-output.png?ex=6888d761&is=688785e1&hm=e84e858015909eff2a5c3d90be542059c3fa56d4bfd78b6530861e3720c06451&=&format=webp&quality=lossless")
            )

        container.addSectionComponents(section2);
        container.addSeparatorComponents(separator => separator.setSpacing(SeparatorSpacingSize.Large));

        let extraEmoji = "";
        const totalEarningsUSD = this.solToUSD(totalEarnings);
        if (totalEarningsUSD > 50) extraEmoji = "\`👑\` ";
        const text2 = new TextDisplayBuilder()
            .setContent([
                `**Total Fees:** <:sol:1397286031593705512> ${totalFeesSOL.toFixed(4)} ($${this.solToUSD(totalFeesSOL)})`,
                `**Tips Earned (MEV: ${mevCommission * 100}%):** <:sol:1397286031593705512> ${(totalTipsSOL * mevCommission).toFixed(4)} ($${this.solToUSD((totalTipsSOL * mevCommission))})`,
                `\`🏆\` ${extraEmoji}**Total Earnings:** <:sol:1397286031593705512> ${totalEarnings.toFixed(4)} ($${this.solToUSD(totalEarnings)})`,
                `\`⏱️\` **Next Slot:** ${nextSlotData.hasNextSlot ? `<t:${nextTimeinMS}:R>` : "N/A"}`
            ].join("\n"));

        container.addTextDisplayComponents(text2);
        container.addSeparatorComponents(separator => separator.setSpacing(SeparatorSpacingSize.Small));

        const text3 = new TextDisplayBuilder()
            .setContent([
                `### \`🟩\` **Current Epoch Stats (${this.currentEpoch})**`,
                `> **Leader Rewards:** <:sol:1397286031593705512> ${leaderRewards.toFixed(2)} ($${this.solToUSD(leaderRewards)})`,
                `> **Tips Earned (est.):** <:sol:1397286031593705512> ${(currentEpochTips.totalTipsSOL * mevCommission).toFixed(3)} ($${this.solToUSD((currentEpochTips.totalTipsSOL * mevCommission))})`,
                `> **Voting Cost:** <:sol:1397286031593705512> -${currentEpochEarnings.votingFees.toFixed(2)} (-$${this.solToUSD(currentEpochEarnings.votingFees)})`,
                `> **Credits Rank/Ratio:** #${info.tvcRank ?? "-"}/${ratioPct(info.creditsRatio)}`,
                `-# ${totalTxs.toLocaleString()} TXs | ${info.leaderSlotsDone + sortedBlocks.length}/${info.leaderSlotsEpoch}`
            ].join("\n"))

        container.addTextDisplayComponents(text3);


        const trackedChannels = await validatorSubscriptionSchema.find({
            validatorAddress: validator
        });

        if (trackedChannels.length === 0) {
            console.log(`⚠️ No channels found tracking validator ${validator}`);
            return;
        }

        const messagePromises = [];
        const invalidChannels = [];

        for (const subscription of trackedChannels) {
            for (const sub of subscription.subscriptions) {
                if (sub.updatingStatus.status) {
                    this.emit('blocksUpdated', validator, validatorAccount.votePubkey, sub);
                }
                if (sub.normalStatus) {
                    const channel = client.channels.cache.get(sub.channelId);
                    if (channel) {
                        messagePromises.push(
                            // One message only. The earned amount already appears as the Total
                            // Earnings line inside the container; the cost is that push previews
                            // show no text, since IsComponentsV2 forbids `content` on the message.
                            channel.send({ components: [container], flags: MessageFlags.IsComponentsV2 })
                                .catch(error => {
                                    console.error(`❌ Error sending to channel ${sub.channelId}:`, error.message);
                                    if (error.code === 50001 || error.code === 50013) { // Missing access or missing permissions
                                        invalidChannels.push({ subscriptionId: subscription._id, channelId: sub.channelId });
                                    }
                                })
                        );
                    } else {
                        console.log(`⚠️ Channel ${sub.channelId} not found or bot doesn't have access`);
                        invalidChannels.push({ subscriptionId: subscription._id, channelId: sub.channelId });
                    }
                }
            }
        }


        if (messagePromises.length > 0) {
            await Promise.allSettled(messagePromises);
        }


        if (invalidChannels.length > 0) {
            for (const { subscriptionId, channelId } of invalidChannels) {
                await this.cleanupSubscription(subscriptionId, channelId, false);
            }
        }

    }

    addToBatch(validator, blockInfo) {
        if (!this.pendingBlocks.has(validator)) {
            this.pendingBlocks.set(validator, []);
        }

        const batch = this.pendingBlocks.get(validator);


        const isDuplicate = batch.some(block => block.slot === blockInfo.slot);
        if (isDuplicate) {
            console.log(`[BATCH] Duplicate slot ${blockInfo.slot} detected, skipping`);
            return;
        }

        batch.push(blockInfo);
        const batchSize = batch.length;
        const batchSlots = batch.map(b => b.slot).join(', ');

        console.log(`[BATCH] ${validator.substring(0, 8)}... now has ${batchSize} slots: [${batchSlots}]`);

        if (batchSize === 4) {
            console.log(`[BATCH] ✅ Sending batch of 4 for ${validator.substring(0, 8)}...`);
            if (this.batchTimeouts.has(validator)) {
                clearTimeout(this.batchTimeouts.get(validator));
                this.batchTimeouts.delete(validator);
            }
            this.displayBatch(validator);
            return;
        }

        if (this.batchTimeouts.has(validator)) {
            clearTimeout(this.batchTimeouts.get(validator));
            console.log(`[BATCH] ⏱️ Resetting timeout for ${validator.substring(0, 8)}...`);
        }

        // Flush fallback if we never reach 4. Must exceed getBlockDetails' worst-case retry time so a
        // slot that's busy retrying a throttled RPC still lands in this batch instead of arriving after
        // it flushed (which would split one leader group into a 3-slot + 1-slot message).
        // ponytail: 20s vs ~9s max retry. Widen the gap if you raise the retry cap.
        this.batchTimeouts.set(validator, setTimeout(() => {
            console.log(`[BATCH] ⏰ Timeout fired! Sending ${batchSize} slots for ${validator.substring(0, 8)}...`);
            this.displayBatch(validator);
        }, 20000));
    }

    // Leader slots arrive in groups of 4 aligned on multiples of 4 (NUM_CONSECUTIVE_LEADER_SLOTS;
    // epoch length 432000 is divisible by 4, so absolute and in-epoch alignment agree). Registering
    // the whole group when its first slot appears lets the batch flush the moment every slot is
    // accounted for - produced OR skipped - instead of waiting out the 20s fallback on any skip.
    expectGroup(validator, slot) {
        if (!this.pendingGroupSlots.has(validator)) this.pendingGroupSlots.set(validator, new Set());
        const pending = this.pendingGroupSlots.get(validator);
        const groupEnd = slot - (slot % 4) + 3;
        for (let s = slot; s <= groupEnd; s++) pending.add(s);
    }

    // True once nothing in the group is outstanding.
    resolveGroupSlot(validator, slot) {
        const pending = this.pendingGroupSlots.get(validator);
        if (!pending) return false;
        pending.delete(slot);
        if (pending.size > 0) return false;
        this.pendingGroupSlots.delete(validator);
        return true;
    }

    flushBatch(validator) {
        if (this.batchTimeouts.has(validator)) {
            clearTimeout(this.batchTimeouts.get(validator));
            this.batchTimeouts.delete(validator);
        }
        return this.displayBatch(validator);
    }

    async displayBatch(validator) {
        const blocks = this.pendingBlocks.get(validator);
        if (!blocks?.length) return;

        // Claim the batch synchronously. displayBlocksTable awaits several RPC/HTTP calls, so
        // clearing afterwards left the batch full for hundreds of ms - long enough for the 4th
        // slot's group-complete flush to find it and send the whole message a second time.
        this.pendingBlocks.set(validator, []);
        this.batchTimeouts.delete(validator);

        await this.displayBlocksTable(blocks, validator);
    }

    async displayAllPendingBatches() {
        const promises = [];
        this.pendingBlocks.forEach((blocks, validator) => {
            if (this.batchTimeouts.has(validator)) {
                clearTimeout(this.batchTimeouts.get(validator));
            }
            promises.push(this.displayBatch(validator));
        });
        await Promise.all(promises);
    }

    getNextValidatorSlot(validatorAddress, currentSlot, epochInfo) {
        if (!this.leaderSchedule[validatorAddress]) return null;

        const validatorSlots = this.leaderSchedule[validatorAddress];
        const currentRelativeSlot = currentSlot - epochInfo.absoluteSlot + epochInfo.slotIndex;
        const nextRelativeSlot = validatorSlots.find(slot => slot > currentRelativeSlot);

        if (nextRelativeSlot !== undefined) {
            return epochInfo.absoluteSlot - epochInfo.slotIndex + nextRelativeSlot;
        }
        return null;
    }

    calculateTimeToNextSlot(currentSlot, nextSlot) {
        if (!nextSlot) return null;
        const SLOT_TIME_MS = 250;
        const slotsUntilNext = nextSlot - currentSlot;
        const msUntilNext = slotsUntilNext * SLOT_TIME_MS;
        const nextSlotTime = new Date(Date.now() + msUntilNext);

        return {
            nextSlot,
            slotsUntilNext,
            msUntilNext,
            nextSlotTime,
            nextSlotTimeString: nextSlotTime.toLocaleTimeString()
        };
    }

    async getNextValidatorSlotData(validator, latestSlot) {
        try {
            const currentSlot = await this.connection.getSlot('confirmed');
            const epochInfo = await this.getEpochInfo('confirmed');
            const nextSlot = this.getNextValidatorSlot(validator, currentSlot, epochInfo);

            if (nextSlot) {
                const timing = this.calculateTimeToNextSlot(currentSlot, nextSlot);
                return {
                    validator,
                    nextSlot: timing.nextSlot,
                    slotsUntilNext: timing.slotsUntilNext,
                    estimatedTime: timing.nextSlotTimeString,
                    estimatedTime: timing.nextSlotTimeString,
                    timeUntilNext: this.formatDuration(timing.msUntilNext),
                    msUntilNext: timing.msUntilNext,
                    isComingSoon: timing.msUntilNext < 30000,
                    hasNextSlot: true
                };
            } else {
                return {
                    validator,
                    hasNextSlot: false,
                    epochInfo: {
                        currentEpoch: epochInfo.epoch,
                        slotsRemaining: epochInfo.slotsInEpoch - epochInfo.slotIndex
                    }
                };
            }
        } catch (error) {
            return {
                validator,
                hasNextSlot: false,
                error: error.message
            };
        }
    }

    formatDuration(ms) {
        if (ms < 1000) return `${ms}ms`;
        if (ms < 60000) return `${Math.ceil(ms / 1000)} seconds`;
        const minutes = Math.floor(ms / 60000);
        const seconds = Math.ceil((ms % 60000) / 1000);
        return `${minutes}m ${seconds}s`;
    }

    async monitorForNewBlocks() {
        if (!this.isMonitoring || this.isProcessing) return;

        this.isProcessing = true;
        try {
            const currentSlot = await this.connection.getSlot('confirmed');

            if (currentSlot > this.lastCheckedSlot) {
                const epochInfo = await this.getEpochInfo('confirmed');
                // Backstop only - the WS normally trips the rollover first. handleEpochRollover
                // re-checks against a fresh epochInfo, so a stale cache here can't double-fire it.
                if (epochInfo.epoch !== this.currentEpoch) {
                    await this.handleEpochRollover(currentSlot);
                }

                const newSlots = [];
                for (let slot = this.lastCheckedSlot + 1; slot <= currentSlot; slot++) {
                    if (this.processedSlots.has(slot)) {
                        console.log(`[SKIP] Slot ${slot} already processed`);
                        continue;
                    }

                    const targetValidator = this.isTargetValidatorSlot(slot, epochInfo);
                    if (targetValidator) {
                        console.log(`[NEW SLOT] Found validator slot ${slot} for ${targetValidator.substring(0, 8)}...`);
                        newSlots.push({ slot, validator: targetValidator });
                        this.processedSlots.add(slot);
                        this.expectGroup(targetValidator, slot);
                    }
                }

                this.lastCheckedSlot = currentSlot;


                if (newSlots.length > 0) {
                    await this.fetchSOLPrice();
                }


                const blockPromises = newSlots.map(async ({ slot, validator }) => {
                    try {
                        const startTime = Date.now();
                        const blockInfo = await this.processValidatorBlock(slot, validator);
                        const processingTime = Date.now() - startTime;
                        console.log(`[PROCESSING] Slot ${slot} took ${processingTime}ms to process`);
                        return { blockInfo, validator, slot };
                    } catch (error) {
                        console.error(`Error processing slot ${slot}:`, error);
                        // Still resolve the group - otherwise one bad slot stalls the message 20s.
                        return { blockInfo: null, validator, slot };
                    }
                });

                const results = await Promise.all(blockPromises);

                console.log(`[DEBUG] Processed ${results.length} slots, successful: ${results.filter(r => r?.blockInfo).length}`);


                for (const result of results) {
                    if (!result) continue;

                    if (result.blockInfo) {
                        console.log(`[DEBUG] Adding slot ${result.blockInfo.slot} to batch for ${result.validator.substring(0, 8)}`);
                        this.addToBatch(result.validator, result.blockInfo);
                    } else {
                        console.log(`[DEBUG] Slot ${result.slot} produced no block (skipped)`);
                    }

                    // A skip never reaches batchSize 4, so without this the message waits out the
                    // full 20s fallback. Send as soon as the group has nothing outstanding.
                    await this.settleGroupSlot(result.validator, result.slot);
                }


            }
        } catch (error) {
            if (error.message.includes('429')) {
                await new Promise(resolve => setTimeout(resolve, 5000));
            } else {
                console.error('Error in monitoring loop:', error);
            }
        } finally {
            this.isProcessing = false;
        }
    }

    // Rolls the epoch over exactly once, whichever source notices first (WS boundary slot or the
    // poll backstop). The cache reset matters twice: the guard below needs a real epoch, and
    // updateLeaderSchedule reads the same cache to set firstSlotInEpoch - stale data there would
    // pin the slot->validator map to the old epoch for the whole epoch.
    async handleEpochRollover(triggerSlot) {
        if (this.rolloverInProgress) return;
        this.rolloverInProgress = true;

        try {
            this.epochInfoCache.timestamp = 0;
            const epochInfo = await this.getEpochInfo('confirmed');
            // FD leads RPC by a few seconds at the boundary; returning here just means the next
            // completed slot retries. ponytail: self-healing, no retry loop needed.
            if (!epochInfo || epochInfo.epoch === this.currentEpoch) return;

            await this.updateLeaderSchedule(triggerSlot);

            // Save the new epoch's schedule data immediately using direct RPC call
            const scheduleFilePath = `./scheduleData/schedule-${epochInfo.epoch}.json`;
            if (!fs.existsSync(scheduleFilePath)) {
                const epochSchedule = await this.fetchLeaderScheduleRPC(triggerSlot);
                if (epochSchedule) {
                    fs.writeFileSync(scheduleFilePath, JSON.stringify(epochSchedule, null, 2));
                    console.log(`📁 Saved schedule data for epoch ${epochInfo.epoch}`);
                }
            }

            logStream.end();
            fs.renameSync("./slotsData/slot-current.jsonl", `./slotsData/slot-${this.currentEpoch - 1}.jsonl`);
            logStream = fs.createWriteStream("./slotsData/slot-current.jsonl", { flags: "a" });

            // Runs alongside the DM, not in its path: measures when each source
            // actually lands so the 15min delay below can be set from real numbers.
            // Check ./slotsData/epoch-timing.log after the next rollover.
            this.logEpochDataAvailability(epochInfo.epoch - 1);

            // Marinade Select payouts publish ~3h after the epoch ends (+3h04m on
            // ep1011, +3.1h to +7.6h on ep1008-1010), so at 15min the Select line
            // will not render. BAM and SAM are unaffected. Raise this if the Select
            // number matters more than sending the DM promptly.
            setTimeout(async () => {
                try {
                    await this.epochEnd(epochInfo);
                } catch (error) {
                    console.error('Error in epochEnd:', error);
                }
            }, 15 * 60 * 1000)
        } finally {
            // Never leave this set: the epoch only rolls every ~2 days, so a stuck flag is a
            // silently dead bot until restart.
            this.rolloverInProgress = false;
        }
    }

    // The WS drives slot discovery and epoch rollover now; this poll is only a backstop for a
    // dead WS, so it runs at 10s instead of 2s. That cuts ~80% of the getSlot traffic to Helius and
    // stops the poll racing the WS to a slot (the racing path is the one that pays for getBlock).
    async startMonitoring(intervalMs = 10000) {
        if (this.isMonitoring) return;

        console.log('🎬 Starting continuous monitoring...');
        this.isMonitoring = true;
        // TEMP: disableRpcPoll=true (.env) leaves slot reporting to the WS alone to save RPC credits.
        // Epoch rollover still fires from the WS boundary slot; only the RPC backstop is lost.
        if (process.env.disableRpcPoll === 'true') {
            console.log('⏸️ RPC slot poll disabled - WS only');
        } else {
            await this.monitorForNewBlocks();
            this.monitoringInterval = setInterval(async () => {
                await this.monitorForNewBlocks();
            }, intervalMs);
        }

        // Keepalive stays at its original 2s - it rode on the poll interval only by accident.
        this.pingInterval = setInterval(() => {
            if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ "topic": "summary", "key": "ping", "id": 1 }));
        }, 2000);
    }

    async stopMonitoring() {
        if (!this.isMonitoring) return;

        this.isMonitoring = false;
        if (this.monitoringInterval) {
            clearInterval(this.monitoringInterval);
            this.monitoringInterval = null;
        }
        if (this.cacheCleanupInterval) {
            clearInterval(this.cacheCleanupInterval);
            this.cacheCleanupInterval = null;
        }
        if (this.pingInterval) {
            clearInterval(this.pingInterval);
            this.pingInterval = null;
        }
        await this.displayAllPendingBatches();
    }

    async cleanupSubscription(subscriptionId, channelOrUserId, isDM = false) {
        const schema = isDM ? validatorDMSubscriptionSchema : validatorSubscriptionSchema;
        const pullField = isDM ? 'subscribers' : 'subscriptions';
        const matchField = isDM ? 'userId' : 'channelId';

        const result = await schema.findOneAndUpdate(
            { _id: subscriptionId },
            { $pull: { [pullField]: { [matchField]: channelOrUserId } } },
            { new: true }
        );


        if (result && (!result[pullField] || result[pullField].length === 0)) {
            await schema.deleteOne({ _id: subscriptionId });
            console.log(`🗑️ Deleted ${isDM ? 'DM' : 'channel'} subscription ${subscriptionId} - no ${isDM ? 'subscribers' : 'channels'} remaining`);
            return { deleted: true, validatorAddress: result.validatorAddress };
        } else {
            console.log(`🧹 Removed invalid ${isDM ? 'user' : 'channel'} ${channelOrUserId} from subscription ${subscriptionId}`);
            return { deleted: false };
        }
    }

    async getValidatorLeaderSlots(validatorIdentity, targetEpoch, { onlyPast = true } = {}) {
        const epochSchedule = await this.connection.getEpochSchedule();
        const epochInfo = await this.getEpochInfo("finalized");

        const firstSlotEpoch = epochInfo.epoch * epochSchedule.slotsPerEpoch;

        // Plain read, not import(): Node 22+ rejects `assert: { type: 'json' }`, and import() caches every epoch's schedule forever.
        const leaderSchedule = JSON.parse(fs.readFileSync(`./scheduleData/schedule-${targetEpoch}.json`, 'utf8'))[validatorIdentity];

        const leaderSlots = [];

        for (let i = 0; i < leaderSchedule.length; i++) {
            const slot = firstSlotEpoch + leaderSchedule[i];
            if (onlyPast && slot > epochInfo.slot) continue;
            leaderSlots.push(slot);
        }

        return leaderSlots;
    }

    async getValidatorStakeInfo(validatorHistoryData, currentEpoch) {
        // ponytail: right after an epoch rolls over the history API may not have the new
        // epoch yet - report no change instead of crashing the whole embed.
        const currentStake = parseFloat(validatorHistoryData.find(x => x.epoch === currentEpoch)?.totalStake);
        const previousStake = parseFloat(validatorHistoryData.find(x => x.epoch === currentEpoch - 1)?.totalStake);
        if (!Number.isFinite(currentStake) || !Number.isFinite(previousStake) || previousStake === 0) {
            return { changeAmount: 0, changePercentage: 0 };
        }

        const change = ((currentStake - previousStake) / previousStake) * 100;
        const changeAmount = currentStake - previousStake;

        return {
            changeAmount: changeAmount / 1e9,
            changePercentage: change
        }
    }

    async waitForValidatorData(validatorVoteAddress, targetEpoch, mevCommission) {
        while (true) {
            try {
                const res = await fetch(`https://api.validators.svt.one/validators-history/history?network=mainnet&vote_id=${validatorVoteAddress}&epoch_count=1000&epoch_from=${targetEpoch}`);
                const data = await res.json();
                const epochData = data.data.find(item => item.epoch === targetEpoch - 1);

                if (epochData && mevCommission > 0 && epochData.jitoReward > 0) {
                    console.log(`✅ Criteria met for ${validatorVoteAddress}`);
                    return data;
                } else if (mevCommission <= 0) {
                    return data;
                }

                console.log(`⏳ Waiting for data for ${validatorVoteAddress}...`);
            } catch (err) {
                console.error(`⚠️ Error fetching data for ${validatorVoteAddress}:`, err.message);
            }


            await new Promise(r => setTimeout(r, 5 * 60 * 1000));
        }
    }

    async getEarnedLastEpoch(validatorAddress, epoch) {
        const schedule = JSON.parse(fs.readFileSync(`./scheduleData/schedule-${epoch}.json`, 'utf8'));
        const relativeSlots = schedule[validatorAddress] || [];
        if (relativeSlots.length === 0) {
            return { totalFeesEarned: 0, totalTipsEarned: 0 };
        }

        const info = await this.getEpochInfo('confirmed');
        const es = await this.connection.getEpochSchedule();

        let firstSlotInEpoch;
        if (epoch === info.epoch) {
            firstSlotInEpoch = info.absoluteSlot - info.slotIndex;
        } else {
            const currentFirst = info.absoluteSlot - info.slotIndex;
            const delta = info.epoch - epoch;
            firstSlotInEpoch = currentFirst - delta * es.slotsPerEpoch;
        }

        const absoluteSlots = relativeSlots.map(i => firstSlotInEpoch + i);

        // A full epoch's jsonl is >512MB, past V8's max string length, so readFileSync(..., 'utf8')
        // throws. Stream it and keep only this validator's rows.
        // ponytail: re-streams the whole file per subscriber; index once per epoch if that gets slow.
        const wanted = new Set(absoluteSlots);
        const slotIndex = new Map();
        const lines = readline.createInterface({ input: fs.createReadStream(`./slotsData/slot-${epoch}.jsonl`), crlfDelay: Infinity });
        for await (const line of lines) {
            if (!line) continue;
            const o = JSON.parse(line);
            if (wanted.has(o.slot)) slotIndex.set(o.slot, o);
        }

        const missing = absoluteSlots.filter(s => !slotIndex.has(s));

        if (missing.length > 0) {
            try {
                const result = await this.querySlot(missing);
                const arr = result?.allData;
                if (Array.isArray(arr) && arr.length) {
                    for (let i = 0; i < arr.length; i++) {
                        const d = arr[i];
                        slotIndex.set(d.slot, {
                            slot: d.slot,
                            mine: d.mine ?? false,
                            skipped: d.skipped ?? false,
                            duration_nanos: d.duration_nanos,
                            completed_time_nanos: String(d.completed_time_nanos ?? ''),
                            level: d.level ?? 'completed',
                            success_nonvote_transaction_cnt: d.success_nonvote_transaction_cnt ?? 0,
                            failed_nonvote_transaction_cnt: d.failed_nonvote_transaction_cnt ?? 0,
                            success_vote_transaction_cnt: d.success_vote_transaction_cnt ?? 0,
                            failed_vote_transaction_cnt: d.failed_vote_transaction_cnt ?? 0,
                            max_compute_units: d.max_compute_units,
                            compute_units: d.compute_units,
                            transaction_fee: String(d.transaction_fee ?? 0),
                            priority_fee: String(d.priority_fee ?? 0),
                            tips: String(d.tips ?? 0),
                        });
                    }
                }
            } catch { }
        }

        let totalFeesLamports = 0;
        let totalPriorityLamports = 0;
        let totalTipsLamports = 0;

        for (let i = 0; i < absoluteSlots.length; i++) {
            const row = slotIndex.get(absoluteSlots[i]);
            if (!row) continue;
            totalFeesLamports += Number(row.transaction_fee || 0);
            totalPriorityLamports += Number(row.priority_fee || 0);
            totalTipsLamports += Number(row.tips || 0);
        }

        return {
            totalFeesEarned: (totalFeesLamports + totalPriorityLamports) / 1e9,
            totalTipsEarned: totalTipsLamports / 1e9
        };
    }

    async getVaultFees(epoch, voteAddress, valiMEV, valiComm) {
        try {
            const STAKER = new PublicKey("GdNXJobf8fbTR5JSE7adxa6niaygjx4EEbnnRaDCHMMW");
            const VOTE = new PublicKey(voteAddress);


            const accounts = await this.connection.getParsedProgramAccounts(
                StakeProgram.programId,
                {
                    filters: [{
                        memcmp: { offset: 44, bytes: STAKER.toBase58() }
                    }]
                }
            );

            let lamports = 0n;
            let matchingAccounts = 0;
            for (const a of accounts) {
                const d = a.account.data.parsed?.info?.stake?.delegation;
                if (d?.voter === VOTE.toBase58()) {
                    const stakeAmount = BigInt(d.stake || 0);
                    lamports += stakeAmount;
                    matchingAccounts++;
                }
            }

            const undirectedWhitelist = Number(lamports);

            if (undirectedWhitelist <= 0) {
                return 0;
            }

            const aggregateDataResponse = await fetch('https://api.trillium.so/ten_epoch_aggregate_data');
            if (!aggregateDataResponse.ok) {
                throw new Error(`Failed to fetch aggregate data: ${aggregateDataResponse.status}`);
            }
            const aggregateData = await aggregateDataResponse.json();

            const inflationRate = await this.connection.getInflationRate();
            const chainInflationRate = parseFloat(inflationRate.total || 0);

            const avgMevPerBlock = parseFloat(aggregateData.avg_mev_per_block || 0);
            const avgRewardsPerBlock = parseFloat(aggregateData.avg_rewards_per_block || 0);
            const avgStakePerLeaderSlot = parseFloat(aggregateData.avg_stake_per_leader_slot || 0);
            const epochsPerYear = parseFloat(aggregateData.epochs_per_year || 0);

            const stakeByVault = undirectedWhitelist / 1e9;

            const mevComponent = (avgMevPerBlock * valiMEV) + avgRewardsPerBlock;
            const stakeRatio = stakeByVault / avgStakePerLeaderSlot;
            const inflationComponent = stakeByVault * (chainInflationRate / epochsPerYear) * valiComm;

            const totalFees = (mevComponent * stakeRatio + inflationComponent) * 0.25;

            console.log(totalFees, "TOTAL FEES", typeof totalFees);

            return totalFees;

        } catch (error) {
            console.error(`[VAULT FEES] ❌ Error calculating vault fees for ${voteAddress} (epoch ${epoch}):`, {
                error: error.message,
                stack: error.stack,
                voteAddress,
                epoch,
                valiMEV,
                valiComm
            });
            return 0;
        }
    }



    // BAM revenue is the JIP-31 boost, distributed as its own merkle claim. It is not
    // part of svt.one's votingReward/commissionReward/jitoReward, so adding it to
    // totalEarnings does not double count. Null for validators not running BAM, and
    // also null for BAM nodes with no claim for the epoch.
    async getBamRewards(validatorVoteAddress, epoch) {
        try {
            const res = await fetch(`https://api.trillium.so/validator_rewards/${validatorVoteAddress}`);
            const data = await res.json();
            // Validators Trillium doesn't track get a 404 {"error": ...} instead of an array - no BAM rewards.
            if (!Array.isArray(data)) return 0;
            const epochData = data.find(item => item.epoch === epoch);
            return Number(epochData?.jito_bam_boost_reward || 0);
        } catch (error) {
            console.error(`[BAM] Error fetching BAM rewards for ${validatorVoteAddress} (epoch ${epoch}):`, error.message);
            return 0;
        }
    }

    // Marinade SAM bid, charged against the validator's bond.
    // effectiveBid is the auction clearing price in PMPE (SOL per 1000 SOL staked per
    // epoch) — that is what actually gets settled. revShare.bidPmpe is only what the
    // validator offered as its maximum and runs ~3x higher, so it must not be used.
    // One response covers every validator, so this is fetched once per epoch rather
    // than once per subscriber.
    async getMarinadeSamFees(epoch) {
        const fees = new Map();
        try {
            const res = await fetch(`https://scoring.marinade.finance/api/v1/scores/sam?epoch=${epoch}`);
            const data = await res.json();
            for (const row of data) {
                const stakeSol = row.values?.marinadeActivatedStakeSol || 0;
                if (stakeSol > 0) fees.set(row.voteAccount, row.effectiveBid * stakeSol / 1000);
            }
        } catch (error) {
            console.error(`[SAM] Error fetching Marinade SAM fees (epoch ${epoch}):`, error.message);
        }
        return fees;
    }

    // Marinade Select. The bond is charged distributor_fee + staker top-up + psr_fee.
    // validator_fee is income the validator keeps, so it is deliberately excluded —
    // including it overstates the cost by ~0.27 SOL. This sum reproduces the on-chain
    // Settlement max_total_claim to within ~100 lamports (merkle leaf rounding),
    // three orders of magnitude below the 4dp the embed prints.
    // Published ~3h after the epoch ends; returns an empty list before that, which is
    // why epochEnd is delayed rather than run at +15min.
    // Returns { published, fees }. `published` distinguishes "Marinade hasn't run the
    // payout yet" from "it ran and nobody owed anything" — an empty fees map means both,
    // and the refresh loop needs to tell them apart to know when to stop waiting.
    async getMarinadeSelectFees(epoch) {
        const fees = new Map();
        let published = false;
        try {
            const res = await fetch(`https://institutional-staking.marinade.finance/v1/validator-payouts/epoch?from_epoch=${epoch}&to_epoch=${epoch}`);
            const data = await res.json();
            published = Array.isArray(data) && data.length > 0;
            if (!published) console.log(`[SELECT] No payouts published yet for epoch ${epoch} — Select line omitted for now`);
            for (const row of data) {
                const chargeLamports = Number(row.distributor_fee_lamports)
                    + Number(row.distribute_to_stakers_lamports)
                    + Number(row.psr_fee_lamports);
                if (chargeLamports > 0) fees.set(row.vote_account, chargeLamports / 1e9);
            }
        } catch (error) {
            console.error(`[SELECT] Error fetching Marinade Select fees (epoch ${epoch}):`, error.message);
        }
        return { published, fees };
    }

    // Measures how long after a rollover each data source the epoch-end embed depends on
    // actually becomes usable, so the epochEnd delay can be set from production numbers
    // instead of guesswork. Fire-and-forget at rollover; appends to ./slotsData/epoch-timing.log.
    // Polls every 5min, drops each source once it reports ready, gives up at 12h.
    async logEpochDataAvailability(endedEpoch) {
        const startedAt = Date.now();
        const logPath = './slotsData/epoch-timing.log';

        const write = (text) => {
            const elapsed = Math.round((Date.now() - startedAt) / 60000);
            const entry = `[epoch ${endedEpoch}] +${String(elapsed).padStart(4)}m  ${text}`;
            try { fs.appendFileSync(logPath, entry + '\n'); } catch { /* logging must never break the bot */ }
            console.log(entry);
        };

        try {
            const subs = await validatorDMSubscriptionSchema.find();
            if (subs.length === 0) return;
            const probeVote = subs[0].validatorVoteAddress;

            write(`rollover detected at ${new Date(startedAt).toISOString()} — tracking ${subs.length} subscribed validator(s)`);

            // "A row exists" is not the same as "the number is final" — svt.one and Trillium
            // both serve partial rows for an epoch while it is still running. So each source
            // reports a scalar signature and we watch for it to stop moving.
            // Each returns { value, detail } once present, or null while absent.
            const sources = {
                'svt.one epoch data': async () => {
                    const res = await fetch(`https://api.validators.svt.one/validators-history/history?network=mainnet&vote_id=${probeVote}&epoch_count=1000&epoch_from=${endedEpoch + 1}`);
                    const row = (await res.json()).data.find(item => item.epoch === endedEpoch);
                    if (!row) return null;
                    // The exact figures the embed sums, so settling here means the total settles.
                    const value = Number(row.votingReward) - Number(row.vatDebit || 0) + Number(row.commissionReward)
                        + Number(row.jitoReward) + Number(row.votingCompensation);
                    return { value, detail: `total=${(value / 1e9).toFixed(4)} SOL leaderSlots=${row.leaderSlotsDone}/${row.leaderSlotsTotal}` };
                },
                'BAM revenue': async () => {
                    const rewards = await Promise.all(subs.map(s => this.getBamRewards(s.validatorVoteAddress, endedEpoch)));
                    const total = rewards.reduce((sum, r) => sum + r, 0);
                    if (total === 0) return null;
                    return { value: total, detail: `${rewards.filter(r => r > 0).length}/${subs.length} subscribers, total ${(total / 1e9).toFixed(4)} SOL` };
                },
                'Marinade SAM': async () => {
                    const res = await fetch(`https://scoring.marinade.finance/api/v1/scores/sam?epoch=${endedEpoch}`);
                    const data = await res.json();
                    if (!Array.isArray(data) || data.length === 0) return null;
                    const fees = await this.getMarinadeSamFees(endedEpoch);
                    const total = subs.reduce((sum, s) => sum + (fees.get(s.validatorVoteAddress) || 0), 0);
                    return { value: total, detail: `${data.length} rows scoringId=${data[0]?.metadata?.scoringId} subscriberFees=${total.toFixed(4)} SOL` };
                },
                'Marinade Select': async () => {
                    const res = await fetch(`https://institutional-staking.marinade.finance/v1/validator-payouts/epoch?from_epoch=${endedEpoch}&to_epoch=${endedEpoch}`);
                    const data = await res.json();
                    if (!Array.isArray(data) || data.length === 0) return null;
                    const { fees } = await this.getMarinadeSelectFees(endedEpoch);
                    const total = subs.reduce((sum, s) => sum + (fees.get(s.validatorVoteAddress) || 0), 0);
                    const hits = subs.filter(s => (fees.get(s.validatorVoteAddress) || 0) > 0).length;
                    return { value: total, detail: `${data.length} rows publishedAt=${data[0]?.created_at} ${hits}/${subs.length} charged total=${total.toFixed(4)} SOL` };
                },
            };

            // Three identical consecutive polls = 15min unchanged. Long enough that a slow
            // indexer isn't mistaken for a settled value, short enough to finish in one epoch.
            const STABLE_POLLS = 3;
            const state = Object.fromEntries(Object.keys(sources).map(name => [name, { last: null, stable: 0, settled: false }]));
            const deadline = startedAt + 12 * 60 * 60 * 1000;

            while (Date.now() < deadline) {
                for (const [name, check] of Object.entries(sources)) {
                    const entry = state[name];
                    if (entry.settled) continue;
                    try {
                        const result = await check();
                        if (result === null) continue;

                        if (entry.last === null) {
                            write(`FIRST    ${name.padEnd(20)} ${result.detail}`);
                        } else if (result.value !== entry.last.value) {
                            write(`CHANGED  ${name.padEnd(20)} ${result.detail}  (was ${entry.last.value})`);
                            entry.stable = 0;
                        } else if (++entry.stable >= STABLE_POLLS) {
                            write(`SETTLED  ${name.padEnd(20)} ${result.detail}  (unchanged ${STABLE_POLLS * 5}m)`);
                            entry.settled = true;
                        }
                        entry.last = result;
                    } catch (error) {
                        // Transient fetch failure — retry next pass, don't count toward stability.
                        console.error(`[TIMING] ${name} check failed:`, error.message);
                    }
                }

                if (Object.values(state).every(entry => entry.settled)) break;
                await new Promise(resolve => setTimeout(resolve, 5 * 60 * 1000));
            }

            const unsettled = Object.entries(state).filter(([, entry]) => !entry.settled).map(([name]) => name);
            if (unsettled.length > 0) {
                write(`TIMEOUT after 12h — never settled: ${unsettled.join(', ')}`);
            } else {
                write(`ALL SETTLED — earliest point the epochEnd embed is fully accurate`);
            }
        } catch (error) {
            console.error('[TIMING] logEpochDataAvailability failed:', error.message);
        }
    }

    // svt.one serves a partial row for an epoch for a while after it ends (ep1061 at +15min:
    // votingReward 0.40 vs final 1.90 SOL), so its figures are part of the refresh signature.
    svtSignature(row) {
        return [row.votingReward, row.vatDebit, row.commissionReward, row.jitoReward, row.votingCompensation].join(',');
    }

    // Renders one subscription's epoch-change embed. Split out of epochEnd so the refresh
    // pass can re-render the identical layout once late data lands, instead of keeping a
    // second copy of the template in sync.
    // `signature` is the late-arriving values only — the refresh loop compares it to decide
    // whether a re-render is worth the API calls.
    async buildEpochEndContainer(sub, currentEpochInfo, samFees, selectFees) {
        const validatorVoteAddress = sub.validatorVoteAddress;
        const endedEpoch = currentEpochInfo.epoch - 1;

        // ponytail: svt history sometimes hasn't published the ended epoch yet at +15min.
        // Poll for it — there is nothing to render without this row. Raise the attempt count
        // if the log shows it regularly missing after 10m.
        let data, epochData;
        for (let attempt = 0; attempt < 10; attempt++) {
            const response = await fetch(`https://api.validators.svt.one/validators-history/history?network=mainnet&vote_id=${validatorVoteAddress}&epoch_count=1000&epoch_from=${currentEpochInfo.epoch}`);
            data = await response.json();
            epochData = data.data?.find(item => item.epoch === endedEpoch);
            if (epochData) break;
            console.log(`[EPOCH-END] svt history missing epoch ${endedEpoch} for ${validatorVoteAddress}, retrying in 60s`);
            await new Promise(resolve => setTimeout(resolve, 60 * 1000));
        }
        if (!epochData) throw new Error(`svt history has no epoch ${endedEpoch} for ${validatorVoteAddress} after 10m`);

        let currentEpochData = await fetch(`https://api.validators.svt.one/validators/list?network=mainnet&select=voteId,validatorId,slotIndex,leaderSlotsTotal,leaderSlotsDone,leaderSlotsEpoch,fee,totalStake,nextEpochVoteAccount,nextEpochAdmissionFailure&vote_id=${validatorVoteAddress}`)
        currentEpochData = await currentEpochData.json();
        currentEpochData = currentEpochData.data[0]

        const stakeInfo = await this.getValidatorStakeInfo(data.data, currentEpochInfo.epoch);
        const mevCommission = epochData.mevCommission / 100;

        let vaultData = "";
        const vaultFees = await this.getVaultFees(endedEpoch, validatorVoteAddress, mevCommission / 100, epochData.fee / 100);
        if (vaultFees > 0) vaultData = `\n<:thevault:1420867315141968063> **Vault Fees:** <:sol:1397286031593705512> -${Number(vaultFees).toFixed(4)} (-$${this.solToUSD(vaultFees)})`;

        const bamLamports = await this.getBamRewards(validatorVoteAddress, endedEpoch);
        const samFee = samFees.get(validatorVoteAddress) || 0;
        const selectFee = selectFees.get(validatorVoteAddress) || 0;

        let bamData = "";
        if (bamLamports > 0) bamData = `\n**BAM Rewards:** <:sol:1397286031593705512> ${(bamLamports / 1e9).toFixed(4)} ($${this.solToUSD(bamLamports / 1e9)})`;

        let samData = "";
        if (samFee > 0) samData = `\n**Marinade SAM Bid:** <:sol:1397286031593705512> -${samFee.toFixed(4)} (-$${this.solToUSD(samFee)})`;

        let selectData = "";
        if (selectFee > 0) selectData = `\n<:MNDE:1543010636299239454> **Marinade Select Fees:** <:sol:1397286031593705512> -${selectFee.toFixed(4)} (-$${this.solToUSD(selectFee)})`;

        const validatorList = getMainnetList();
        const basicInfo = validatorList.find(item => item.voteId === validatorVoteAddress);

        // Alpenglow (epoch 1064+): no vote txs, the per-epoch VAT (vatDebit) is the only vote cost.
        const voteCostLamports = Number(epochData.vatDebit || 0);
        const votingFeeSol = voteCostLamports / 1e9;
        const votingRewardSol = (epochData.votingReward / 1e9);

        const totalEarnings = parseFloat(epochData.votingReward) - voteCostLamports + parseFloat(epochData.commissionReward) + parseFloat(epochData.jitoReward) + parseFloat(epochData.votingCompensation) - parseFloat(vaultFees * 1e9) + bamLamports - (samFee * 1e9) - (selectFee * 1e9);
        const commissionRewardSol = (epochData.commissionReward / 1e9);
        const votingCompensationSol = (epochData.votingCompensation / 1e9);
        const totalEarningsSol = (totalEarnings / 1e9);

        const votingFeeUsd = this.solToUSD(votingFeeSol);
        const votingRewardUsd = this.solToUSD(votingRewardSol);
        const commissionRewardUsd = this.solToUSD(commissionRewardSol);
        const votingCompensationUsd = this.solToUSD(votingCompensationSol);
        const totalEarningsUsd = this.solToUSD(totalEarningsSol);

        const epochInfo = await this.getEpochInfo();
        const nextEpoch = epochInfo.epoch + 1;
        const firstSlotNextEpoch = nextEpoch * 432000;

        const url = process.env.rpcUrl;
        const options = {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: `{"jsonrpc":"2.0","id":"1","method":"getLeaderSchedule","params":[${firstSlotNextEpoch},{"identity":"${sub.validatorAddress}","commitment":"processed"}]}`
        };
        let slotsNextEpoch = await fetch(url, options);
        slotsNextEpoch = await slotsNextEpoch.json();
        // ponytail: no slots next epoch (or schedule not published yet) => result or identity key is missing
        slotsNextEpoch = slotsNextEpoch.result?.[sub.validatorAddress]?.length ?? 0;

        const { totalTipsEarned } = await this.getEarnedLastEpoch(sub.validatorAddress, endedEpoch);
        const changeEmoji = stakeInfo.changePercentage > 0 ? '<:up:1401299682138783866>' : '<:down:1401299702661644378>'
        const changeSymbol = stakeInfo.changePercentage > 0 ? '+' : '';

        const skipped = epochData.leaderSlotsTotal - epochData.leaderSlotsDone > 0 ? epochData.leaderSlotsTotal - epochData.leaderSlotsDone : 0;

        const container = new ContainerBuilder();

        const text = new TextDisplayBuilder()
            .setContent(`### Epoch Change: ${currentEpochInfo.epoch - 1} → ${currentEpochInfo.epoch}`);

        container.addTextDisplayComponents(text);

        const text2 = new TextDisplayBuilder()
            .setContent(`
**Name:** [${basicInfo.name}](https://solscan.io/account/${validatorVoteAddress})
**Leader Slots:** ${epochData.leaderSlotsDone}/${epochData.leaderSlotsTotal} ${skipped > 0 ? `(${skipped} skipped)` : ''}
**Slots This Epoch:** ${currentEpochData.leaderSlotsEpoch}
**Slots Next Epoch:** ${slotsNextEpoch}
**Active Stake:** <:sol:1397286031593705512> ${(parseFloat(currentEpochData.totalStake) / 1e9).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ($${Number(this.solToUSD(this.lamportsToSol(currentEpochData.totalStake))).toLocaleString(undefined, { maximumFractionDigits: 0 })})
**Stake Change:** ${changeEmoji}${stakeInfo.changePercentage.toFixed(0)}% (<:sol:1397286031593705512> ${changeSymbol}${stakeInfo.changeAmount.toFixed(2).toLocaleString()})
**Credits Rank/Ratio:** #${epochData.tvcRank ?? "-"}/${ratioPct(epochData.creditsRatio)}${epochData.admissionFailure ? `\n**Epoch ${endedEpoch}:** ${notAdmitted(epochData.admissionFailure)}` : ""}${currentEpochData.nextEpochVoteAccount === false ? `\n**Epoch ${currentEpochInfo.epoch + 1}:** ${notAdmitted(currentEpochData.nextEpochAdmissionFailure)}` : ""}
`);

        const section2 = new SectionBuilder()
            .addTextDisplayComponents(text2)
            .setThumbnailAccessory(
                new ThumbnailBuilder()
                    .setURL(basicInfo.iconUrl || "https://media.discordapp.net/attachments/1366369127953989692/1399394706504290555/svgviewer-png-output.png?ex=6888d761&is=688785e1&hm=e84e858015909eff2a5c3d90be542059c3fa56d4bfd78b6530861e3720c06451&=&format=webp&quality=lossless")
            );

        container.addSectionComponents(section2);
        container.addSeparatorComponents(separator => separator.setSpacing(SeparatorSpacingSize.Small));
        const text3 = new TextDisplayBuilder()
            .setContent(`
**Leader Rewards:** <:sol:1397286031593705512> ${votingRewardSol.toFixed(2)} ($${votingRewardUsd})
**Commission (${epochData.fee}%):** <:sol:1397286031593705512> ${commissionRewardSol.toFixed(2)} ($${commissionRewardUsd})
**Total Tips (${mevCommission}%):** <:sol:1397286031593705512> ${(totalTipsEarned.toFixed(2) * (mevCommission / 100)).toFixed(2)} ($${Number(this.solToUSD(totalTipsEarned * (mevCommission / 100))).toFixed(2)})${bamData}
**VAT:** <:sol:1397286031593705512> -${votingFeeSol.toFixed(2)} (-$${votingFeeUsd})
**Compensation:** <:sol:1397286031593705512> ${votingCompensationSol.toFixed(2)} ($${votingCompensationUsd})${vaultData}${samData}${selectData}

\`🏆\` **Total Earnings:** <:sol:1397286031593705512> ${totalEarningsSol.toFixed(2)} ($${totalEarningsUsd.toLocaleString()})
`);

        container.addTextDisplayComponents(text3);

        return { container, signature: `${bamLamports}|${samFee}|${selectFee}|${this.svtSignature(epochData)}` };
    }

    // Watches for BAM and Select to land after the DM has already gone out, and edits the
    // sent messages in place when they do. Only re-renders a subscription whose numbers
    // actually moved — rebuilding calls getVaultFees, which is a getParsedProgramAccounts
    // scan, so doing it on every poll for every subscriber would be gratuitous.
    async refreshEpochEndEmbeds(currentEpochInfo, sent) {
        const endedEpoch = currentEpochInfo.epoch - 1;
        const startedAt = Date.now();
        // Select published at +158min on epoch 1013 and +184min on 1011. 6h leaves room for
        // a bad run without leaving a timer alive into the next epoch.
        const deadline = startedAt + 6 * 60 * 60 * 1000;

        try {
            while (Date.now() < deadline) {
                await new Promise(resolve => setTimeout(resolve, 5 * 60 * 1000));

                const [samFees, select] = await Promise.all([
                    this.getMarinadeSamFees(endedEpoch),
                    this.getMarinadeSelectFees(endedEpoch),
                ]);

                let svtSettled = true;
                for (const entry of sent) {
                    const vote = entry.sub.validatorVoteAddress;
                    // Per-subscription guard: a rebuild that throws (missing leader schedule,
                    // API blip) must not abandon the refresh for everyone else.
                    try {
                        const bamLamports = await this.getBamRewards(vote, endedEpoch);
                        const svtRes = await fetch(`https://api.validators.svt.one/validators-history/history?network=mainnet&vote_id=${vote}&epoch_count=1000&epoch_from=${endedEpoch + 1}`);
                        const svtRow = (await svtRes.json()).data?.find(item => item.epoch === endedEpoch);
                        // ponytail: missing row = keep last svt part, it can only be a fetch blip at this point
                        const svtSig = svtRow ? this.svtSignature(svtRow) : entry.signature.split('|')[3];
                        const signature = `${bamLamports}|${samFees.get(vote) || 0}|${select.fees.get(vote) || 0}|${svtSig}`;
                        // Same "3 unchanged polls = settled" rule as logEpochDataAvailability.
                        entry.svtStable = svtSig === entry.signature.split('|')[3] ? (entry.svtStable || 0) + 1 : 0;
                        if (entry.svtStable < 3) svtSettled = false;
                        if (signature === entry.signature) continue;

                        const rebuilt = await this.buildEpochEndContainer(entry.sub, currentEpochInfo, samFees, select.fees);
                        const elapsed = Math.round((Date.now() - startedAt) / 60000);
                        for (const message of entry.messages) {
                            await message.edit({ components: [rebuilt.container], flags: MessageFlags.IsComponentsV2 })
                                .catch(err => console.error(`[REFRESH] Failed to edit DM for ${vote}:`, err.message));
                        }
                        entry.signature = rebuilt.signature;
                        console.log(`[REFRESH] +${elapsed}m updated ${entry.messages.length} DM(s) for ${vote} (${signature})`);
                    } catch (error) {
                        console.error(`[REFRESH] Rebuild failed for ${vote}:`, error.message);
                        svtSettled = false;
                    }
                }

                // Done once Select is published and svt.one has stopped revising its row.
                if (select.published && svtSettled) {
                    console.log(`[REFRESH] Select published and svt settled for epoch ${endedEpoch} — refresh complete`);
                    return;
                }
            }
            console.log(`[REFRESH] Gave up after 6h for epoch ${endedEpoch}`);
        } catch (error) {
            console.error('[REFRESH] refreshEpochEndEmbeds failed:', error.message);
        }
    }

    async epochEnd(currentEpochInfo) {
        console.log(`Epoch ${currentEpochInfo.epoch - 1} ended.`);

        await loadValidatorLists();

        const scheduleFilePath = `./scheduleData/schedule-${currentEpochInfo.epoch}.json`;
        if (!fs.existsSync(scheduleFilePath)) {
            const currentSlot = await this.connection.getSlot('confirmed');
            const epochSchedule = await this.fetchLeaderScheduleRPC(currentSlot);

            if (epochSchedule) {
                fs.writeFileSync(scheduleFilePath, JSON.stringify(epochSchedule, null, 2));
                console.log(`📁 Saved schedule data for epoch ${currentEpochInfo.epoch}`);
            } else {
                console.error(`Failed to fetch leader schedule for epoch ${currentEpochInfo.epoch}`);
            }
        }


        if (fs.existsSync(`./scheduleData/schedule-${currentEpochInfo.epoch - 3}.json`)) {
            fs.unlinkSync(`./scheduleData/schedule-${currentEpochInfo.epoch - 3}.json`);
        }


        try {
            const allSubscriptions = await validatorDMSubscriptionSchema.find();

            // Both endpoints return every validator in one response, so fetch them
            // once here instead of per subscriber.
            const endedEpoch = currentEpochInfo.epoch - 1;
            const [samFees, select] = await Promise.all([
                this.getMarinadeSamFees(endedEpoch),
                this.getMarinadeSelectFees(endedEpoch),
            ]);
            const selectFees = select.fees;

            const sent = [];

            const sendForSub = async (sub) => {
                // One validator missing from an upstream API must not cancel everyone else's DM.
                const startedAt = Date.now();
                let built;
                try {
                    built = await this.buildEpochEndContainer(sub, currentEpochInfo, samFees, selectFees);
                } catch (error) {
                    console.error(`[EPOCH-END] skipping ${sub.validatorVoteAddress}:`, error.message);
                    return;
                }
                console.log(`[EPOCH-END] built ${sub.validatorVoteAddress} in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
                const { container, signature } = built;
                // Batch DM sending for better performance
                const dmPromises = [];
                const failedUsers = [];

                for (const user of sub.subscribers) {
                    dmPromises.push(
                        client.users.fetch(user.userId)
                            .then(dmUser => {
                                if (dmUser) {
                                    return dmUser.send({ components: [container], flags: MessageFlags.IsComponentsV2 });
                                } else {
                                    failedUsers.push({ subscriptionId: sub._id, userId: user.userId, reason: 'User not found' });
                                }
                            })
                            .catch(err => {
                                console.error(`Failed to DM user ${user.userId}:`, err.message);

                                if (err.code === 50007 || err.code === 10013) {
                                    failedUsers.push({ subscriptionId: sub._id, userId: user.userId, reason: err.message });
                                }
                            })
                    );
                }


                if (dmPromises.length > 0) {
                    // Keep the sent Messages so late-arriving data can edit them in place
                    // rather than sending a second DM.
                    const results = await Promise.allSettled(dmPromises);
                    const messages = results
                        .filter(r => r.status === 'fulfilled' && r.value)
                        .map(r => r.value);
                    if (messages.length > 0) sent.push({ sub, messages, signature });
                }


                if (failedUsers.length > 0) {
                    for (const { subscriptionId, userId, reason } of failedUsers) {
                        await this.cleanupSubscription(subscriptionId, userId, true);
                        console.log(`Reason: ${reason}`);
                    }
                }
            };

            // Was sequential, so the last subscription waited for every one before it (10-15min).
            // ponytail: 5 at a time keeps svt.one / Trillium / RPC from seeing a burst; raise if they cope.
            const queue = [...allSubscriptions];
            await Promise.all(Array.from({ length: 5 }, async () => {
                while (queue.length > 0) await sendForSub(queue.shift());
            }));

            // BAM lands ~+90min and Marinade Select ~+160min (measured on epoch 1013), both
            // well after this DM goes out at +15min. Rather than delaying everyone's message
            // for two lines that most validators don't even have, send now and edit later.
            if (sent.length > 0) this.refreshEpochEndEmbeds(currentEpochInfo, sent);



        } catch (error) {
            console.log(error)
            const dmUser = await client.users.fetch("746376407059398667");
            dmUser.send({ content: `Error: ${error}` });
        }

    }
}

const monitor = new SolanaContinuousValidatorMonitor();

async function main() {
    try {
        await monitor.connectWebSocket();
        let currentValidators = await validatorSubscriptionSchema.find({}).select('validatorAddress');
        let validatorAddresses = [...new Set(currentValidators.map(v => v.validatorAddress))];

        await monitor.initialize(validatorAddresses);
        const epochInfo = await monitor.getEpochInfo();
        //await monitor.epochEnd(epochInfo);

        setInterval(async () => {
            try {
                const updatedValidators = await validatorSubscriptionSchema.find({});
                const newAddresses = [...new Set(updatedValidators.map(v => v.validatorAddress))];

                if (JSON.stringify(newAddresses.sort()) !== JSON.stringify(validatorAddresses.sort())) {
                    console.log(`🔄 Validator list updated: ${validatorAddresses.length} → ${newAddresses.length}`);

                    validatorAddresses = newAddresses;
                    monitor.validatorAddresses = newAddresses;
                    await monitor.updateLeaderSchedule();
                }
            } catch (error) {
                console.error('Error checking for validator updates:', error);
            }
        }, 5000);
        await monitor.startMonitoring();
    } catch (error) {
        console.error('Application error:', error);
    }
}

monitor.on(
    "blocksUpdated",
    async (validatorAddress, validatorVoteAddress, subscription) => {
        try {
            const currentEpochInfo = await monitor.getEpochInfo("confirmed");
            const currentEpoch = currentEpochInfo?.epoch;
            if (!currentEpoch) {
                console.warn("Could not fetch current epoch, skipping update");
                return;
            }

            const [currentSOLPrice, currentTips, voteAccounts] = await Promise.all([
                monitor.fetchSOLPrice(),
                monitor.getCurrentEpochTips(validatorAddress, currentEpoch),
                monitor.getVoteAccounts(),
            ]);

            const guild = client.guilds.cache.get(subscription.serverId);
            if (!guild) {
                console.warn(`Guild ${subscription.serverId} not found`);
                return;
            }


            const validatorData = await monitor.getValidatorData(validatorVoteAddress, currentEpoch);
            if (!validatorData) {
                console.warn(`Could not fetch validator data for ${validatorVoteAddress}`);
                return;
            }

            const { valiData: valiDataObj, jpoolData, jpoolScores, valiStats, pendingStake } = validatorData;

            const valiStatus = voteAccounts.current.find(
                (acc) => acc.votePubkey === validatorVoteAddress
            );

            const apy = (jpoolData.apy || 0) * 100 + (jpoolData.jito_apy || 0) * 100;

            const container = new ContainerBuilder();

            const text = new TextDisplayBuilder().setContent(
                `### [${valiStats.name || validatorAddress}](https://solscan.io/account/${validatorAddress}) **┃** ${valiStatus ? "\`🟩 Voting\`" : "\`🟥 Delinquent\`"
                }`
            );
            container.addTextDisplayComponents(text);

            const emoji = pendingStake.total_activation > 0 ? "<:up:1401299682138783866>" : pendingStake.total_activation < 0 ? "<:down:1401299702661644378>" : "";

            const text2 = new TextDisplayBuilder().setContent(`
**Current Epoch:** ${currentEpoch}
**Active Stake:** <:sol:1397286031593705512> ${Number(((jpoolScores.activeStake || 0) / 1e9)).toLocaleString(undefined, { maximumFractionDigits: 2 })} ($${Number(((jpoolScores.activeStake || 0) / 1e9) * currentSOLPrice).toLocaleString(undefined, { maximumFractionDigits: 2 })})
**Pending Stake:** ${emoji} ${Number(((pendingStake.total_activation || 0) / 1e9)).toLocaleString(undefined, { maximumFractionDigits: 2 })} ($${Number(((pendingStake.total_activation || 0) / 1e9) * currentSOLPrice).toLocaleString(undefined, { maximumFractionDigits: 2 })})
**APY:** ${apy.toFixed(2)}% (${((jpoolData.apy || 0) * 100).toFixed(2)}% + ${((jpoolData.jito_apy || 0) * 100).toFixed(2)}%)
**Commission + Jito:** ${valiDataObj.fee || 0}% + ${(jpoolData.jito_commission_bps || 0) / 100}%
**Client:** ${valiStats.nodeVersion?.startsWith("0") ? "<:firedancer:1412723442855186532> FD v" : "<:agave:1412887410554966186> Agave v"}${valiStats.nodeVersion || "N/A"}`);

            const section2 = new SectionBuilder()
                .addTextDisplayComponents(text2)
                .setThumbnailAccessory(
                    new ThumbnailBuilder().setURL(
                        valiStats.iconUrl ||
                        "https://media.discordapp.net/attachments/1366369127953989692/1412738451303829565/image.jpg"
                    )
                );

            container.addSectionComponents(section2);

            const leaderSlotsRemaining =
                (valiStats.leaderSlotsTotal || 0) - (valiStats.leaderSlotsDone || 0);

            const text3 = new TextDisplayBuilder()
                .setContent(
                    `${leaderSlotsRemaining > 0
                        ? `**Leader Slots (Skipped/Done/Total):** ${leaderSlotsRemaining}/${valiStats.leaderSlotsDone || 0}/${valiStats.leaderSlotsEpoch || 0
                        }`
                        : `**Leader Slots (Done/Total):** ${valiStats.leaderSlotsDone || 0
                        }/${valiStats.leaderSlotsEpoch || 0}`
                    }
**Credits Rank/Ratio:** #${valiStats.tvcRank ?? "-"}/${ratioPct(valiStats.creditsRatio)}${valiStats.nextEpochVoteAccount === false ? `\n**Epoch ${currentEpoch + 1}:** ${notAdmitted(valiStats.nextEpochAdmissionFailure)}` : ""}
**JPool Rank/Score:** #${jpoolScores.jpoolRank || 0}/${jpoolScores.jpoolScore || 0}
**Fees Earned:** <:sol:1397286031593705512> ${(Number(valiDataObj.votingReward || 0) / 1e9).toFixed(2)} ($${((Number(valiDataObj.votingReward || 0) / 1e9) * currentSOLPrice).toLocaleString(undefined, { maximumFractionDigits: 2 })})
${jpoolData.jito_commission_bps > 0
                        ? `**Tips Earned:** <:sol:1397286031593705512> ${(currentTips.totalTipsSOL * jpoolData.jito_commission_bps / 10000).toFixed(2)} ($${(
                            (currentTips.totalTipsSOL * (jpoolData.jito_commission_bps / 10000)) * currentSOLPrice
                        ).toFixed(2)})`
                        : ""
                    }
-# Last Updated: <t:${Math.floor(Date.now() / 1000)}:R>`
                );
            container.addTextDisplayComponents(text3);

            try {
                const channel = guild.channels.cache.get(subscription.updatingStatus.channelId);

                if (!channel) {
                    console.log(`⚠️ Channel ${subscription.updatingStatus.channelId} not found, removing subscription`);

                    // Find the parent subscription document and remove this subscription
                    const parentDoc = await validatorSubscriptionSchema.findOne({
                        "subscriptions._id": subscription._id
                    });

                    if (parentDoc) {

                        const result = await validatorSubscriptionSchema.findOneAndUpdate(
                            { _id: parentDoc._id },
                            { $pull: { subscriptions: { _id: subscription._id } } },
                            { new: true }
                        );

                        if (result && (!result.subscriptions || result.subscriptions.length === 0)) {
                            await validatorSubscriptionSchema.deleteOne({ _id: parentDoc._id });
                            console.log(`🗑️ Deleted validator subscription ${parentDoc._id} - no channels remaining`);
                        } else {
                            console.log(`🧹 Removed invalid channel subscription from ${parentDoc._id}`);
                        }
                    }
                    return;
                }

                const message = await channel.messages.fetch(subscription.updatingStatus.messageId);

                await message.edit({
                    components: [container],
                    flags: MessageFlags.IsComponentsV2,
                });
            } catch (error) {
                console.log(`❌ Failed to update message for ${validatorAddress}:`, error.message);


                if (error.code === 10008 || error.code === 50001 || error.code === 50013) {
                    const parentDoc = await validatorSubscriptionSchema.findOne({
                        "subscriptions._id": subscription._id
                    });

                    if (parentDoc) {
                        const result = await validatorSubscriptionSchema.findOneAndUpdate(
                            { _id: parentDoc._id },
                            { $pull: { subscriptions: { _id: subscription._id } } },
                            { new: true }
                        );


                        if (result && (!result.subscriptions || result.subscriptions.length === 0)) {
                            await validatorSubscriptionSchema.deleteOne({ _id: parentDoc._id });
                            console.log(`🗑️ Deleted validator subscription ${parentDoc._id} - no channels remaining`);
                        } else {
                            console.log(`🧹 Removed invalid updating status subscription from ${parentDoc._id}`);
                        }
                    }
                } else {

                    await validatorSubscriptionSchema.updateOne(
                        { "subscriptions._id": subscription._id },
                        { $set: { "subscriptions.$.updatingStatus.status": false } }
                    );
                    console.log(`Disabled updating status for ${validatorAddress} due to error`);
                }
                return;
            }
        } catch (err) {
            console.error("Error updating validator message:", err);
        }
    }
);

export { main, SolanaContinuousValidatorMonitor };