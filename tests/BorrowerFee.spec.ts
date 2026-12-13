import { compile } from '@ton/blueprint'
import { burnerAddress } from '../wrappers/burner'
import { Blockchain, SandboxContract, TreasuryContract, createShardAccount } from '@ton/sandbox'
import { Address, Cell, Dictionary, toNano } from '@ton/core'
import {
    between,
    bodyOp,
    createNewStakeMsg,
    createVset,
    emptyNewStakeMsg,
    getElector,
    logTotalFees,
    accumulateFees,
    setConfig,
    updateFeeConfig,
} from './helper'
import { config, op } from '../wrappers/common'
import { Loan } from '../wrappers/Loan'
import {
    ParticipationState,
    Treasury,
    TreasuryFees,
    emptyDictionaryValue,
    participationDictionaryValue,
    treasuryConfigToCell,
} from '../wrappers/Treasury'
import { createElectionConfig, electorConfigToCell } from '../wrappers/elector-test/Elector'
import { Parent } from '../wrappers/Parent'
import { buildBlockchainLibraries, exportLibCode } from '../wrappers/Librarian'

describe('Borrower Fee', () => {
    let electorCode: Cell
    let treasuryCode: Cell
    let parentCode: Cell
    let walletCode: Cell
    let collectionCode: Cell
    let billCode: Cell
    let loanCode: Cell
    let blockchainLibs: Cell

    afterAll(() => {
        logTotalFees()
    })

    beforeAll(async () => {
        electorCode = await compile('elector-test/Elector')
        treasuryCode = await compile('Treasury')
        parentCode = await compile('Parent')
        const mainWalletCode = await compile('Wallet')
        const mainCollectionCode = await compile('Collection')
        const mainBillCode = await compile('Bill')
        const mainLoanCode = await compile('Loan')
        walletCode = exportLibCode(mainWalletCode)
        collectionCode = exportLibCode(mainCollectionCode)
        billCode = exportLibCode(mainBillCode)
        loanCode = exportLibCode(mainLoanCode)
        blockchainLibs = buildBlockchainLibraries([mainWalletCode, mainCollectionCode, mainBillCode, mainLoanCode])
    })

    let blockchain: Blockchain
    let halter: SandboxContract<TreasuryContract>
    let governor: SandboxContract<TreasuryContract>
    let treasury: SandboxContract<Treasury>
    let parent: SandboxContract<Parent>
    let fees: TreasuryFees
    let electorAddress: Address

    beforeEach(async () => {
        blockchain = await Blockchain.create()
        blockchain.libs = blockchainLibs
        updateFeeConfig(blockchain)
        halter = await blockchain.treasury('halter')
        governor = await blockchain.treasury('governor')
        treasury = blockchain.openContract(
            Treasury.createFromConfig(
                {
                    totalCoins: toNano('10'), // dead shares
                    totalTokens: toNano('10'), // dead shares
                    totalStaking: 0n,
                    totalUnstaking: 0n,
                    totalBorrowersStake: 0n,
                    totalRequestFees: 0n,
                    deficit: 0n,
                    parent: null,
                    participations: Dictionary.empty(Dictionary.Keys.BigUint(32), participationDictionaryValue),
                    roundsImbalance: 255n,
                    stopped: false,
                    loanCodes: Dictionary.empty(Dictionary.Keys.BigUint(32), Dictionary.Values.Cell()).set(
                        0n,
                        loanCode,
                    ),
                    previousRate: 1_000_000_000n,
                    currentRate: 1_000_000_000n,
                    windowDuration: 0n,
                    lastSettledRound: 0n,
                    halter: halter.address,
                    governor: governor.address,
                    proposedGovernor: null,
                    governanceFee: 4096n,
                    minRequestStake: 300000n,
                    borrowerFee: 0n,
                    rewardShare: 1799n,
                    collectionCodes: Dictionary.empty(Dictionary.Keys.BigUint(32), Dictionary.Values.Cell()).set(
                        0n,
                        collectionCode,
                    ),
                    billCodes: Dictionary.empty(Dictionary.Keys.BigUint(32), Dictionary.Values.Cell()).set(
                        0n,
                        billCode,
                    ),
                    oldParents: Dictionary.empty(Dictionary.Keys.BigUint(256), emptyDictionaryValue),
                    midRate: 1_000_000_000n,
                    midRound: 0n,
                },
                treasuryCode,
            ),
        )
        parent = blockchain.openContract(
            Parent.createFromConfig(
                {
                    totalTokens: 0n,
                    treasury: treasury.address,
                    walletCode,
                    content: Cell.EMPTY,
                },
                parentCode,
            ),
        )

        const deployer = await blockchain.treasury('deployer')
        const deployTreasuryResult = await treasury.sendDeploy(deployer.getSender(), { value: '1' })
        const deployParentResult = await parent.sendDeploy(deployer.getSender(), { value: '1' })
        const setParentResult = await treasury.sendSetParent(governor.getSender(), {
            value: '1',
            newParent: parent.address,
        })
        expect(deployTreasuryResult.transactions).toHaveTransaction({
            from: deployer.address,
            to: treasury.address,
            value: toNano('1'),
            body: bodyOp(op.topUp),
            deploy: true,
            success: true,
            outMessagesCount: 0,
        })
        expect(deployTreasuryResult.transactions).toHaveLength(2)
        expect(deployParentResult.transactions).toHaveTransaction({
            from: deployer.address,
            to: parent.address,
            value: toNano('1'),
            body: bodyOp(op.topUp),
            deploy: true,
            success: true,
            outMessagesCount: 0,
        })
        expect(deployParentResult.transactions).toHaveLength(2)
        expect(setParentResult.transactions).toHaveTransaction({
            from: governor.address,
            to: treasury.address,
            value: toNano('1'),
            body: bodyOp(op.setParent),
            success: true,
            outMessagesCount: 1,
        })
        expect(setParentResult.transactions).toHaveLength(3)

        fees = await treasury.getTreasuryFees(0n)

        await treasury.sendWithdrawSurplus(governor.getSender(), { value: '10', destination: governor.address })
        const treasuryBalance = await treasury.getBalance()
        expect(treasuryBalance).toBeGramValue('10')

        electorAddress = getElector(blockchain)
    })

    // These tests identify the fee purely by which address received it, so the address has to come
    // from the contract source rather than a copy. See wrappers/burner.ts.
    const burner = burnerAddress()
    const minBurn = toNano('1')

    // Everything below drives one round to recovery, so the split can be read off the messages the
    // treasury sends when the elector pays back. Structured as a helper because each test only differs
    // in the bid and the fee in force.
    async function runRound(opts: {
        borrowerFee: bigint
        minPayment: string
        /** The protocol's reward share for this round. Borrowers do not bid it; the governor sets it. */
        rewardShare: bigint
        /** Round reward, in GRAM, on top of whatever the loan actually staked. */
        reward: string
        /** Applied after the request is made, to prove the request-time snapshot holds. */
        changeFeeTo?: bigint
    }) {
        const times = await treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        const since1 = BigInt(Math.floor(Date.now() / 1000))
        const until1 = since1 + electedFor
        setConfig(blockchain, config.currentValidators, createVset(since1, until1))

        if (opts.borrowerFee !== 0n) {
            await treasury.sendSetBorrowerFee(governor.getSender(), {
                value: '0.1',
                newBorrowerFee: opts.borrowerFee,
            })
        }

        await treasury.sendSetRewardShare(governor.getSender(), {
            value: '0.1',
            newRewardShare: opts.rewardShare,
        })

        const staker = await blockchain.treasury('staker')
        await treasury.sendDepositCoins(staker.getSender(), { value: toNano('700000') + fees.depositCoinsFee })

        await blockchain.setShardAccount(
            electorAddress,
            createShardAccount({
                workchain: -1,
                address: electorAddress,
                code: electorCode,
                data: electorConfigToCell({ currentElection: createElectionConfig({ electAt: until1 }) }),
                balance: toNano('1'),
            }),
        )

        const borrower = await blockchain.treasury('borrower1')
        const loan = blockchain.openContract(
            Loan.createFromAddress(await treasury.getLoanAddress(borrower.address, until1)),
        )
        const newStakeMsg = await createNewStakeMsg(loan.address, until1)

        // 101 max punishment + min_payment + the burn floor once the fee is on
        const collateral = toNano('101') + toNano(opts.minPayment) + (opts.borrowerFee === 0n ? 0n : minBurn)
        await treasury.sendRequestLoanV2(borrower.getSender(), {
            value: collateral + fees.requestLoanFee,
            roundSince: until1,
            loanAmount: '300000',
            seatFee: opts.minPayment,
            maxStake: '0',
            newStakeMsg,
        })

        if (opts.changeFeeTo != null) {
            await treasury.sendSetBorrowerFee(governor.getSender(), {
                value: '0.1',
                newBorrowerFee: opts.changeFeeTo,
            })
        }

        const since2 = BigInt(Math.floor(Date.now() / 1000)) - times.participateSince + times.currentRoundSince
        setConfig(blockchain, config.currentValidators, createVset(since2, since2 + electedFor))
        setConfig(blockchain, config.nextValidators, null)
        await treasury.sendParticipateInElection({ roundSince: until1 })

        // The elector pays back whatever the loan staked, plus the round's reward. That has to be
        // derived rather than hardcoded: a single borrower takes the whole pool through accrue_amount,
        // so a fixed credit would read as a catastrophic loss and never reach the reward branch.
        const stakedNow = await treasury.getParticipation(until1)
        const staked = stakedNow.staked?.get(BigInt('0x' + borrower.address.hash.toString('hex')))
        if (staked == null) throw new Error('loan was not staked')
        const credit = staked.loanAmount + staked.accrueAmount + staked.stakeAmount + toNano(opts.reward)

        const credits = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.BigVarUint(4))
        credits.set(BigInt('0x' + loan.address.hash.toString('hex')), credit)
        await blockchain.setShardAccount(
            electorAddress,
            createShardAccount({
                workchain: -1,
                address: electorAddress,
                code: electorCode,
                data: electorConfigToCell({ currentElection: createElectionConfig({ electAt: until1 }), credits }),
                balance: credit + toNano('1'),
            }),
        )

        setConfig(blockchain, config.currentValidators, createVset(0n, 1n))
        await treasury.sendVsetChanged({ roundSince: until1 })
        setConfig(blockchain, config.currentValidators, createVset(1n, 2n))
        await treasury.sendVsetChanged({ roundSince: until1 })

        const state = await treasury.getTreasuryState()
        const participation = state.participations.get(until1) ?? {}
        const request = participation.staked?.get(BigInt('0x' + borrower.address.hash.toString('hex')))
        participation.stakeHeldUntil = 0n
        state.participations.set(until1, participation)
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: treasuryConfigToCell(state),
                balance: toNano('10'),
            }),
        )

        const result = await treasury.sendFinishParticipation({ roundSince: until1 })
        accumulateFees(result.transactions)

        const burn = result.transactions.find((t) => t.inMessage?.info.dest?.toString() === burner.toString())
        const burned = burn?.inMessage?.info.type === 'internal' ? burn.inMessage.info.value.coins : 0n

        return { result, burned, request, borrower, until1 }
    }

    it('should send nothing to the burner while the fee is zero', async () => {
        // The kill switch has to be total: not just no rate, but no floor either. Without the
        // borrower_fee > 0 guard the 1 GRAM minimum would be charged on every loan at a zero rate, and
        // shipping the upgrade disabled would silently change economics.
        const { result, burned } = await runRound({
            borrowerFee: 0n,
            rewardShare: 26214n,
            minPayment: '50',
            reward: '400',
        })

        expect(burned).toEqual(0n)
        expect(result.transactions).not.toHaveTransaction({ body: bodyOp(op.takeBorrowerFee) })
        expect(result.transactions).toHaveTransaction({ body: bodyOp(op.loanResult), success: true })
    })

    it('should send half the contractual reward to the burner at 32767', async () => {
        // The base is muldiv(reward, borrower_reward_share, 65535) -- what the borrower contracted to
        // earn, not what they realised -- so 32767 is half of it. With a 400 GRAM round reward and a
        // 40% share that is 160 * 0.5 = 80 GRAM. The band is not tighter because `reward` is what the
        // elector actually returned less the loan, accrual, collateral and recovery fee -- and the loan
        // contract sweeps its own leftover gas back with it, so the reward lands a little above 400.
        const { result, burned } = await runRound({
            borrowerFee: 32767n,
            minPayment: '50',
            rewardShare: 26214n, // 40%
            reward: '400',
        })

        expect(burned).toBeGreaterThan(toNano('79.5'))
        expect(burned).toBeLessThan(toNano('80.5'))
        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: burner,
            body: bodyOp(op.takeBorrowerFee),
        })

        // The pool's own share is untouched: the fee is charged on top of treasury_reward, out of the
        // borrower's funds, so the exchange rate moves exactly as it would with the fee off.
        expect(result.transactions).toHaveTransaction({ body: bodyOp(op.loanResult), success: true })
    })

    it('should still charge a borrower who bids min_payment above the whole reward', async () => {
        // The escape this base exists to close. treasury_reward = max(min_payment, ...) drives the
        // borrower's REALISED take to zero or below, so a fee on that would collect nothing from a
        // borrower who wants the validator slot for reasons outside the loan. The contractual share
        // does not move with min_payment, so the fee lands anyway -- out of collateral.
        //
        // The single loan takes the whole 700000 pool, so its 400 is scaled to ~933 for the 400000 it
        // accrues. The reward has to leave room for the burn after that: at 500 the pool collects
        // ~933 of the 1002 that reward and collateral hold, and the burner takes the rest. Below
        // ~432 the promise exceeds reward plus collateral and the pool collects everything, burner
        // included -- that bound is tested in AccrualPrice.spec.ts.
        const { burned } = await runRound({
            borrowerFee: 32767n,
            minPayment: '400',
            rewardShare: 26214n,
            reward: '500', // below the scaled min_payment, so the max() clamp binds
        })
        expect(burned).toBeGreaterThanOrEqual(minBurn)
    })

    // The floor the protocol-set share exists to create: with min_payment at zero the pool is still
    // paid its contractual share of the reward, because the borrower has no way to contract for more
    // than reward_share. Before this release the same bidder could have set share 65535 and handed
    // the pool nothing while keeping half the reward themselves.
    //
    // The split is pinned from the borrower's side, which is where it is observable: reward 400 at
    // share 1799 and fee 32767 leaves the borrower 400 * 1799/65535 * (1 - 32767/65535) = 5.489 and
    // burns the same again, so the pool takes the rest -- exactly reward * (65535 - 1799)/65535. The
    // reward lands a little over the 400 asked for, which is why the bands rather than exact figures;
    // what is pinned is that the burn and the borrower's keep are each 1.37% of it and the pool has
    // the other 97.26%. The borrower's collateral here is 101 max punishment + 0 min payment + 1 burn
    // floor.
    it('should pay the pool its contractual share even at min_payment zero', async () => {
        const { result, burned } = await runRound({
            borrowerFee: 32767n,
            rewardShare: 1799n,
            minPayment: '0',
            reward: '400',
        })

        expect(burned).toBeBetween('5.50', '5.51')
        expect(result.transactions).toHaveTransaction({
            body: bodyOp(op.loanResult),
            success: true,
            // 102 collateral + 5.489 kept, less the gas the message pays on the way out
            value: between('107', '108'),
        })
    })

    it('should charge exactly the floor when the borrower contracted for no reward', async () => {
        // share = 0 makes the contractual base zero, so only fee::min_burn applies. Such a borrower
        // hands the pool the entire reward, so paying only the floor is the intended outcome, not a
        // hole -- but it must still pay something.
        const { burned } = await runRound({
            borrowerFee: 32767n,
            minPayment: '50',
            rewardShare: 0n,
            reward: '400',
        })
        expect(burned).toEqual(minBurn)
    })

    it('should charge the rate in force when the request was made, not at recovery', async () => {
        // borrower_fee is snapshotted into the request. There is no window in which no participation is
        // mid-flight -- the round chains interleave -- so a governance change could otherwise reprice
        // loans already committed, and that had to be ruled out structurally rather than by timing.
        const { burned, request } = await runRound({
            borrowerFee: 655n, // ~1% at request time
            minPayment: '50',
            rewardShare: 26214n, // 40%
            reward: '400',
            changeFeeTo: 65535n, // raised to the maximum AFTER the request, before recovery
        })

        expect(request?.requestFee).toEqual(655n)

        // ~1% of a 160 GRAM contractual share. Had the rate been read at recovery it would have been
        // the whole 160, so this is two orders of magnitude apart and cannot pass by coincidence.
        expect(burned).toBeGreaterThan(toNano('1.5'))
        expect(burned).toBeLessThan(toNano('1.7'))
    })

    it('should rank by the seat fee rate alone, whatever reward share each request snapshotted', async () => {
        // The reason request_sort_key carries treasury_reward_share at its full 16 bits and the sorted
        // dict is keyed at 120 rather than 112.
        //
        // Packing the share into the 8 bits it used while borrower_reward_share was a uint8 would be
        // monotone, so a worse offer could never outrank a better one -- but it would collapse offers
        // within 1/256 of each other into a TIE, and the tie falls through to loan_amount_round_comp,
        // where the smaller loan wins. A borrower could bid up to 255/65535 worse for the pool, rank
        // equally, and take the round by asking for less. That band does not exist while the share is a
        // uint8, because the next expressible value is a whole step worse -- widening the payment
        // precision without widening the key is what would have created it.
        //
        // So: two bids with the SAME efficiency -- 302400 and 301300 round to loan units 275 and 274,
        // which both divide to 167 -- differing by one unit of share, the gap that collapses under >>8
        // (65535-26214 = 39321 and 65535-26215 = 39320 both truncate to 153). The worse bid also asks
        // for the smaller loan, so under truncation it would tie on share and then win the tiebreaker.
        // Both loans clear min_stake, or the smaller one would simply be rejected and prove nothing.
        const times = await treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        const since = BigInt(Math.floor(Date.now() / 1000)) - electedFor / 2n
        const until = since + electedFor
        setConfig(blockchain, config.currentValidators, createVset(since, until))

        const better = await blockchain.treasury('better')
        const worse = await blockchain.treasury('worse')

        // Two requests in one round can only carry different shares if the governor moves the
        // protocol's value between them, which is the one case where a round is not uniform. The
        // request-time snapshot is what makes each keep the value it was made under.
        await treasury.sendSetRewardShare(governor.getSender(), { value: '0.1', newRewardShare: 26214n })
        await treasury.sendRequestLoanV2(better.getSender(), {
            value: toNano('151') + fees.requestLoanFee,
            roundSince: until,
            loanAmount: '302400',
            seatFee: '50',
            maxStake: '0',
            newStakeMsg: emptyNewStakeMsg,
        })
        // One unit worse for the pool.
        await treasury.sendSetRewardShare(governor.getSender(), { value: '0.1', newRewardShare: 26214n + 1n })
        await treasury.sendRequestLoanV2(worse.getSender(), {
            value: toNano('151') + fees.requestLoanFee,
            roundSince: until,
            loanAmount: '301300', // the smaller loan, so the higher rate for the same 50
            seatFee: '50',
            maxStake: '0',
            newStakeMsg: emptyNewStakeMsg,
        })

        const participation = await treasury.getParticipation(until)
        const sorted = participation.sorted
        expect(sorted?.size).toEqual(2)

        // Since the seat fee auction (docs/specs/2026-12-09-seat-fee-auction.md) the key is the seat fee
        // per GRAM and the loan size only: the share each request snapshotted still settles it, but no
        // longer ranks it. The same 50 GRAM on the smaller loan is the higher rate, so it holds the top
        // key, the worse share notwithstanding.
        const sortKey = (seatFee: bigint, loan: bigint) => {
            const units = loan >> 40n > 1n ? loan >> 40n : 1n
            return (((seatFee << 48n) / loan) << 80n) + ((1n << 80n) - units)
        }
        const keys = sorted?.keys() ?? []
        expect(keys).toEqual([sortKey(toNano('50'), toNano('302400')), sortKey(toNano('50'), toNano('301300'))])
        const holder = (key: bigint) => {
            const bucket = sorted?.get(key)
            const addrs = bucket?.keys() ?? []
            return addrs[0]
        }
        expect(holder(keys[1])).toEqual(BigInt('0x' + worse.address.hash.toString('hex')))
        expect(holder(keys[0])).toEqual(BigInt('0x' + better.address.hash.toString('hex')))
        // and each request kept the share it was made under
        expect((await treasury.getLoanRequest(until, better.address)).borrowerRewardShare).toEqual(26214n)
        expect((await treasury.getLoanRequest(until, worse.address)).borrowerRewardShare).toEqual(26215n)
    })

    it('should tell an open request apart from no request at all', async () => {
        // ParticipationState.Open is 0, and so is "nothing here". Without a separate found flag these
        // two are the same eight zeroes, and they are exactly the pair a caller wants to distinguish
        // while a round is open: has this borrower bid yet, or not?
        const times = await treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        const since = BigInt(Math.floor(Date.now() / 1000)) - electedFor / 2n
        const until = since + electedFor
        setConfig(blockchain, config.currentValidators, createVset(since, until))

        const bidder = await blockchain.treasury('bidder')
        const absent = await blockchain.treasury('absent')

        // Nothing anywhere yet: the round itself does not exist.
        const unknownRound = await treasury.getLoanRequest(until, bidder.address)
        expect(unknownRound.found).toBe(false)

        await treasury.sendSetRewardShare(governor.getSender(), { value: '0.1', newRewardShare: 26214n })
        await treasury.sendRequestLoanV2(bidder.getSender(), {
            value: toNano('151') + fees.requestLoanFee,
            roundSince: until,
            loanAmount: '300000',
            seatFee: '50',
            maxStake: '0',
            newStakeMsg: emptyNewStakeMsg,
        })

        const bid = await treasury.getLoanRequest(until, bidder.address)
        expect(bid.found).toBe(true)
        expect(bid.stage).toEqual(ParticipationState.Open)
        expect(bid.minPayment).toEqual(0n) // no pool floor is set
        expect(bid.seatFee).toEqual(toNano('50'))
        expect(bid.borrowerRewardShare).toEqual(26214n)
        expect(bid.loanAmount).toEqual(toNano('300000'))
        expect(bid.requestFee).toEqual(0n)

        // Same round, a borrower who never bid. Identical to the bidder on every field except found.
        const missing = await treasury.getLoanRequest(until, absent.address)
        expect(missing.found).toBe(false)
        expect(missing.stage).toEqual(ParticipationState.Open)
        expect(missing.minPayment).toEqual(0n)
        expect(missing.seatFee).toEqual(0n)
    })

    it('should report the stage and the snapshotted fee as a round advances', async () => {
        const { borrower, until1, request } = await runRound({
            borrowerFee: 655n,
            minPayment: '50',
            rewardShare: 26214n,
            reward: '400',
        })

        // runRound drives the round to recovery, so by now the participation is gone and the getter
        // has to say so rather than returning a zeroed request that reads as a real one.
        const after = await treasury.getLoanRequest(until1, borrower.address)
        expect(after.found).toBe(false)

        // While it was staked the rate snapshotted into the request was readable, which is what the
        // getter exists for -- nothing else exposes it.
        expect(request?.requestFee).toEqual(655n)
    })
})
