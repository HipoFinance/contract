import { compile } from '@ton/blueprint'
import { Blockchain, BlockchainTransaction, SandboxContract, TreasuryContract, createShardAccount } from '@ton/sandbox'
import { Address, Cell, Dictionary, toNano } from '@ton/core'
import {
    bodyOp,
    createNewStakeMsg,
    createVset,
    getElector,
    measuredRatesForFloor,
    setConfig,
    updateFeeConfig,
} from './helper'
import { config, err, op } from '../wrappers/common'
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
import { burnerAddress } from '../wrappers/burner'

// Settling the seat fee: the F' a decided request carries is charged at recovery after the pool's take and
// the burn, clamped to what is left, and sent to the governor-set recipient. The fee was a flat governor-set
// amount (docs/specs/2026-12-01-seat-fee.md); since the seat fee auction (docs/specs/2026-12-09-seat-fee-auction.md)
// each bid offers its own F, scaled to the top-up at decide time. The settlement code did not change. The
// auction itself, the minimum seat rate and the pool floor rate are tested in SeatAuction.spec.ts.

describe('Seat Fee', () => {
    let electorCode: Cell
    let treasuryCode: Cell
    let parentCode: Cell
    let walletCode: Cell
    let collectionCode: Cell
    let billCode: Cell
    let loanCode: Cell
    let blockchainLibs: Cell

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

    interface Env {
        blockchain: Blockchain
        governor: SandboxContract<TreasuryContract>
        halter: SandboxContract<TreasuryContract>
        recipient: SandboxContract<TreasuryContract>
        treasury: SandboxContract<Treasury>
        fees: TreasuryFees
        electorAddress: Address
    }

    // A fresh chain with a deployed treasury whose loan_config has no seat fee fields, as on mainnet before
    // the seat fee release: no minimum seat rate and no recipient.
    // `poolFloorRate` 166,667 seeds the measured rates so that the pool floor of a 300,000 GRAM loan is about
    // 50.0001 GRAM, the old 50.
    async function makeEnv(governanceFee = 4096n, poolFloorRate = 166667n): Promise<Env> {
        const blockchain = await Blockchain.create()
        blockchain.libs = blockchainLibs
        updateFeeConfig(blockchain)
        const halter = await blockchain.treasury('halter')
        const governor = await blockchain.treasury('governor')
        const recipient = await blockchain.treasury('seat-fee-recipient')
        const treasury = blockchain.openContract(
            Treasury.createFromConfig(
                {
                    totalCoins: toNano('10'),
                    totalTokens: toNano('10'),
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
                    governanceFee,
                    minRequestStake: 300000n,
                    borrowerFee: 32767n,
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
                    minSeatRate: 0n,
                    ...measuredRatesForFloor(poolFloorRate),
                },
                treasuryCode,
            ),
        )
        const parent = blockchain.openContract(
            Parent.createFromConfig(
                { totalTokens: 0n, treasury: treasury.address, walletCode, content: Cell.EMPTY },
                parentCode,
            ),
        )
        const deployer = await blockchain.treasury('deployer')
        await treasury.sendDeploy(deployer.getSender(), { value: '1' })
        await parent.sendDeploy(deployer.getSender(), { value: '1' })
        await treasury.sendSetParent(governor.getSender(), { value: '1', newParent: parent.address })
        const fees = await treasury.getTreasuryFees(0n)
        await treasury.sendWithdrawSurplus(governor.getSender(), { value: '10', destination: governor.address })
        return { blockchain, governor, halter, recipient, treasury, fees, electorAddress: getElector(blockchain) }
    }

    let env: Env
    beforeEach(async () => {
        env = await makeEnv()
    })

    const id = (a: Address) => BigInt('0x' + a.hash.toString('hex'))
    const burner = burnerAddress()

    function valueTo(result: { transactions: BlockchainTransaction[] }, to: Address, opcode: number) {
        let total = 0n
        for (const t of result.transactions) {
            const m = t.inMessage
            if (m?.info.type !== 'internal' || !m.info.dest.equals(to)) continue
            const body = m.body.beginParse()
            if (body.remainingBits < 32 || body.loadUint(32) !== opcode) continue
            total += m.info.value.coins
        }
        return total
    }

    // A rate change is taken only in the fee-change window (docs/specs/2026-12-02-explicit-seat-fee.md).
    // The sandbox clock cannot go back, so the helper opens the window through the config instead: for
    // the call, the current validator set ends so that participate_since of the round it names is now,
    // with no participation for that round. The config is put back after. A recipient change alone needs
    // no window. Tests of the window itself call sendSetSeatRate directly.
    async function setSeatRate(e: Env, minSeatRate: bigint, recipient?: Address) {
        const saved = e.blockchain.config
        const times = await e.treasury.getTimes()
        const gap = times.nextRoundSince - times.participateSince
        const now = BigInt(e.blockchain.now ?? Math.floor(Date.now() / 1000))
        const electedFor = times.nextRoundSince - times.currentRoundSince
        setConfig(e.blockchain, config.currentValidators, createVset(now + gap - electedFor, now + gap))
        try {
            return await e.treasury.sendSetSeatRate(e.governor.getSender(), {
                value: '0.1',
                minSeatRate,
                recipient: recipient ?? e.recipient.address,
            })
        } finally {
            e.blockchain.setConfig(saved)
        }
    }

    // Drives one loan from request to recovery. `credit` adjusts what the elector pays back on top of the
    // stake: a positive reward, or a negative amount for a punished loan.
    async function runRound(
        e: Env,
        opts: {
            /** the F the bid offers */
            seatFee?: bigint
            reward?: string
            punishment?: string
            /** extra collateral on top of 101 + m + 1 + F, which buys the loan a top-up */
            extra?: string
            /** a minimum seat rate set in the window after the loan is staked */
            changeSeatRateTo?: bigint
            /** strip the seat fee field from the staked request, as if it had been stored by the old code */
            stripSeatFee?: boolean
            /** rewrite loan_config with recipient addr_none, a state set_seat_rate cannot reach */
            forceNoRecipient?: boolean
            /** use a stake message the elector rejects */
            rejectedStake?: boolean
        },
    ) {
        const { blockchain, treasury, fees, electorAddress } = e
        const seatFee = opts.seatFee ?? 0n
        if (seatFee > 0n) await setSeatRate(e, 0n)

        const times = await treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        const since1 = BigInt(Math.floor(Date.now() / 1000))
        const until1 = since1 + electedFor
        setConfig(blockchain, config.currentValidators, createVset(since1, until1))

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
        const newStakeMsg = await createNewStakeMsg(loan.address, opts.rejectedStake ? until1 + 1n : until1)
        const rates = await treasury.getTreasuryState()
        const rate =
            (rates.lastMeasuredRate ?? 0n) > (rates.previousMeasuredRate ?? 0n)
                ? (rates.lastMeasuredRate ?? 0n)
                : (rates.previousMeasuredRate ?? 0n)
        const share = 65535n - rates.rewardShare
        const floorRate = (rate * share + 65534n) / 65535n
        const minPayment = (floorRate * toNano('300000') + 999_999_999n) / 1_000_000_000n
        const collateral = toNano('101') + minPayment + toNano('1') + seatFee + toNano(opts.extra ?? '0')
        const requestResult = await treasury.sendRequestLoanV2(borrower.getSender(), {
            value: collateral + fees.requestLoanFee,
            roundSince: until1,
            loanAmount: '300000',
            seatFee,
            maxStake: '0',
            newStakeMsg,
        })
        expect(requestResult.transactions).toHaveTransaction({
            from: borrower.address,
            to: treasury.address,
            success: true,
        })

        const since2 = BigInt(Math.floor(Date.now() / 1000)) - times.participateSince + times.currentRoundSince
        setConfig(blockchain, config.currentValidators, createVset(since2, since2 + electedFor))
        setConfig(blockchain, config.nextValidators, null)

        // config 34 now names the round after the staked one, whose participate_since is now and which has
        // no bids: the fee-change window's third case
        if (opts.changeSeatRateTo != null) {
            const change = await treasury.sendSetSeatRate(e.governor.getSender(), {
                value: '0.1',
                minSeatRate: opts.changeSeatRateTo,
                recipient: e.recipient.address,
            })
            expect(change.transactions).toHaveTransaction({ to: treasury.address, success: true })
        }
        const participateResult = await treasury.sendParticipateInElection({ roundSince: until1 })

        if (opts.rejectedStake) {
            // the elector refuses the stake at once and the round settles inside this chain, so there is
            // no participation left to read
            const staked = undefined
            const result = participateResult
            return {
                requestResult,
                result,
                staked,
                borrower,
                until1,
                surplus: await treasury.getSurplus(),
                newCoins: 0n,
                seat: valueTo(result, e.recipient.address, op.takeSeatFee),
                burned: valueTo(result, burner, op.takeBorrowerFee),
                loanResult: valueTo(result, borrower.address, op.loanResult),
                profit: valueTo(result, e.governor.address, op.takeProfit),
            }
        }
        const staked = (await treasury.getParticipation(until1)).staked?.get(id(borrower.address))
        if (staked == null) throw new Error('loan was not staked')
        const back = staked.loanAmount + staked.accrueAmount + staked.stakeAmount
        const credit = back + toNano(opts.reward ?? '0') - toNano(opts.punishment ?? '0')

        const credits = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.BigVarUint(4))
        credits.set(id(loan.address), credit)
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
        participation.stakeHeldUntil = 0n
        if (opts.stripSeatFee) {
            const request = participation.staked?.get(id(borrower.address))
            if (request != null) {
                delete request.seatFee
                participation.staked?.set(id(borrower.address), request)
            }
        }
        state.participations.set(until1, participation)
        if (opts.forceNoRecipient) state.seatFeeRecipient = null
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

        const coinsBefore = (await treasury.getTreasuryState()).totalCoins
        const result = await treasury.sendFinishParticipation({ roundSince: until1 })
        const coinsAfter = (await treasury.getTreasuryState()).totalCoins
        return {
            requestResult,
            result,
            staked,
            borrower,
            until1,
            surplus: await treasury.getSurplus(),
            newCoins: coinsAfter - coinsBefore,
            seat: valueTo(result, e.recipient.address, op.takeSeatFee),
            burned: valueTo(result, burner, op.takeBorrowerFee),
            loanResult: valueTo(result, borrower.address, op.loanResult),
            profit: valueTo(result, e.governor.address, op.takeProfit),
        }
    }

    it('should send nothing to the recipient for a bid that offers no seat fee', async () => {
        const state = await env.treasury.getTreasuryState()
        expect(state.minSeatRate).toEqual(0n)
        expect(state.seatFeeRecipient).toBeNull()
        // a loan settles on a config that has never carried the seat fee fields
        const round = await runRound(env, { reward: '400' })
        expect(round.staked?.seatFee).toEqual(0n)
        expect(round.seat).toEqual(0n)
        expect(round.result.transactions).not.toHaveTransaction({ body: bodyOp(op.takeSeatFee) })
        expect(round.result.transactions).toHaveTransaction({ body: bodyOp(op.loanResult), success: true })
    })

    it('should keep the seat rate and the recipient through every other loan_config setter', async () => {
        const { treasury, governor, recipient } = env
        await setSeatRate(env, 7000n)
        await treasury.sendSetBorrowerFee(governor.getSender(), { value: '0.1', newBorrowerFee: 100n })
        await treasury.sendSetRewardShare(governor.getSender(), { value: '0.1', newRewardShare: 2000n })
        const before = await treasury.getTreasuryState()
        // the same limits, so no window is needed
        await treasury.sendSetLoanLimits(governor.getSender(), {
            value: '0.1',
            minLoan: 300000n,
            maxStakeLimit: 0n,
        })
        await treasury.sendSetGovernanceFee(governor.getSender(), { value: '0.1', newGovernanceFee: 10n })
        await treasury.sendSetRoundsImbalance(governor.getSender(), { value: '0.1', newRoundsImbalance: 128n })
        const state = await treasury.getTreasuryState()
        expect(state.borrowerFee).toEqual(100n)
        expect(state.rewardShare).toEqual(2000n)
        expect(state.governanceFee).toEqual(10n)
        expect(state.roundsImbalance).toEqual(128n)
        expect([state.lastMeasuredRate, state.previousMeasuredRate]).toEqual([
            before.lastMeasuredRate,
            before.previousMeasuredRate,
        ])
        expect(state.minSeatRate).toEqual(7000n)
        expect(state.seatFeeRecipient?.equals(recipient.address)).toBe(true)
    })

    it('should charge exactly the fee, after the pool and the burner, which are unchanged', async () => {
        // the top-up is share-only, so the seat fee stays F and the two runs lend the same
        const without = await runRound(await makeEnv(), { reward: '400' })
        const withFee = await runRound(env, { seatFee: toNano('16'), reward: '400' })
        const accrued = (withFee.staked?.accrueAmount ?? 0n) - (without.staked?.accrueAmount ?? 0n)
        expect(accrued > 0n ? accrued : -accrued).toBeLessThan(1000n)
        expect(withFee.staked?.seatFee).toEqual(toNano('16'))

        expect(withFee.seat).toEqual(toNano('16'))
        expect(withFee.result.transactions).toHaveTransaction({
            from: env.treasury.address,
            to: env.recipient.address,
            body: bodyOp(op.takeSeatFee),
            success: true,
        })
        // The pool's take and the burn do not move; the borrower gets back exactly the fee less. The two
        // runs are separate chains on wall-clock time, so the loan contract's storage fee -- which it
        // sweeps back inside the reward -- differs by a few nanoGRAM between them; nothing larger may.
        const near = (a: bigint, b: bigint) => {
            expect(a > b ? a - b : b - a).toBeLessThan(1000n)
        }
        near(withFee.newCoins, without.newCoins)
        near(withFee.burned, without.burned)
        // the borrower attached 16 GRAM more collateral to cover the fee and got back the same amount:
        // exactly the fee was kept from it
        near(withFee.loanResult, without.loanResult)
    })

    it('should charge F as bid when the loan accrues: the top-up is share-only', async () => {
        const round = await runRound(env, { seatFee: toNano('16'), reward: '400', extra: '100' })
        const staked = round.staked
        if (staked == null) throw new Error('not staked')
        expect(staked.accrueAmount).toBeGreaterThan(0n)
        expect(staked.seatFee).toEqual(toNano('16'))
        expect(round.seat).toEqual(staked.seatFee)
    })

    it('should stay within the declared gas for request_loan_v2 and recover_stake_result with the fee on', async () => {
        // MaxGas and MinGas measure with no seat fee, so that no extra transaction moves the counts they
        // assert. The take_seat_fee send is measured here, one loan at a time -- recover_stake_result settles
        // a single loan per transaction, so this is its real cost.
        const round = await runRound(env, { seatFee: toNano('16'), reward: '400', extra: '100' })
        const gasOf = (txs: BlockchainTransaction[], opcode: number) => {
            for (const t of txs) {
                const body = t.inMessage?.body.beginParse()
                if (body == null || body.remainingBits < 32 || body.loadUint(32) !== opcode) continue
                const d = t.description
                if (d.type === 'generic' && d.computePhase.type === 'vm') return d.computePhase.gasUsed
            }
            throw new Error('no transaction for op ' + opcode.toString(16))
        }
        expect(gasOf(round.result.transactions, op.recoverStakeResult)).toBeLessThanOrEqual(56000n)
        expect(gasOf(round.requestResult.transactions, op.requestLoanV2)).toBeLessThanOrEqual(50000n)
    })

    it('should still deliver the borrower result, the burn and the fee with a zero governance fee', async () => {
        const e = await makeEnv(0n)
        const round = await runRound(e, { seatFee: toNano('16'), reward: '400' })
        expect(round.seat).toEqual(toNano('16'))
        expect(round.burned).toBeGreaterThan(0n)
        expect(round.loanResult).toBeGreaterThan(0n)
        expect(round.result.transactions).toHaveTransaction({ body: bodyOp(op.takeSeatFee), success: true })
    })

    it('should charge the fee stored in the request, not the minimum seat rate in force at recovery', async () => {
        const round = await runRound(env, {
            seatFee: toNano('5'),
            reward: '400',
            changeSeatRateTo: 1000000n,
        })
        expect((await env.treasury.getTreasuryState()).minSeatRate).toEqual(1000000n)
        expect(round.staked?.seatFee).toEqual(toNano('5'))
        expect(round.seat).toEqual(toNano('5'))
    })

    it('should keep the fee-change window shut until participate_since while a round has no bids', async () => {
        const { blockchain, treasury, fees, governor } = env
        blockchain.now = Math.floor(Date.now() / 1000)
        const times = await treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        setConfig(
            blockchain,
            config.currentValidators,
            createVset(BigInt(blockchain.now), BigInt(blockchain.now) + electedFor),
        )
        const staker = await blockchain.treasury('staker')
        await treasury.sendDepositCoins(staker.getSender(), { value: toNano('700000') + fees.depositCoinsFee })
        const round = (await treasury.getTimes()).nextRoundSince
        const participateSince = Number((await treasury.getTimes()).participateSince)

        // past the base close but before participate_since, with no bids: a first bid can still land, so
        // the rate cannot change
        blockchain.now = participateSince - 100
        const early = await treasury.sendSetSeatRate(governor.getSender(), {
            value: '0.1',
            minSeatRate: 20000n,
            recipient: env.recipient.address,
        })
        expect(early.transactions).toHaveTransaction({ to: treasury.address, exitCode: err.seatFeeChangeWindow })
        expect((await treasury.getTreasuryState()).minSeatRate).toEqual(0n)
        const borrower = await blockchain.treasury('borrower')
        const first = await treasury.sendRequestLoanV2(borrower.getSender(), {
            value: toNano('1000') + fees.requestLoanFee,
            roundSince: round,
            loanAmount: '300000',
            seatFee: '6',
            maxStake: '0',
            newStakeMsg: await createNewStakeMsg(await treasury.getLoanAddress(borrower.address, round), round),
        })
        expect(first.transactions).toHaveTransaction({ from: borrower.address, to: treasury.address, success: true })
    })

    it('should open the fee-change window once the round is past open, whatever its close slot holds', async () => {
        const { blockchain, treasury, fees, governor } = env
        blockchain.now = Math.floor(Date.now() / 1000)
        const times = await treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        setConfig(
            blockchain,
            config.currentValidators,
            createVset(BigInt(blockchain.now), BigInt(blockchain.now) + electedFor),
        )
        const staker = await blockchain.treasury('staker')
        await treasury.sendDepositCoins(staker.getSender(), { value: toNano('700000') + fees.depositCoinsFee })
        const round = (await treasury.getTimes()).nextRoundSince
        const borrower = await blockchain.treasury('borrower')
        const firstBid = await treasury.sendRequestLoanV2(borrower.getSender(), {
            value: toNano('1000') + fees.requestLoanFee,
            roundSince: round,
            loanAmount: '300000',
            seatFee: '6',
            maxStake: '0',
            newStakeMsg: await createNewStakeMsg(await treasury.getLoanAddress(borrower.address, round), round),
        })
        expect(firstBid.transactions).toHaveTransaction({ from: borrower.address, to: treasury.address, success: true })
        const change = () =>
            treasury.sendSetSeatRate(governor.getSender(), {
                value: '0.1',
                minSeatRate: 20000n,
                recipient: env.recipient.address,
            })
        // open and before its close: refused
        const whileOpen = await change()
        expect(whileOpen.transactions).toHaveTransaction({ to: treasury.address, exitCode: err.seatFeeChangeWindow })

        // the same round past open, its close slot holding a stake_held_until far ahead, as distribute
        // leaves it: get_times still names this round, and no bid can land, so the window is open
        const state = await treasury.getTreasuryState()
        const participation = state.participations.get(round) ?? {}
        participation.state = ParticipationState.Staked
        participation.stakeHeldUntil = round + 2n * electedFor
        state.participations.set(round, participation)
        const balance = (await blockchain.getContract(treasury.address)).balance
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: treasuryCode,
                data: treasuryConfigToCell(state),
                balance,
            }),
        )
        const pastOpen = await change()
        expect(pastOpen.transactions).toHaveTransaction({ to: treasury.address, success: true })
        expect((await treasury.getTreasuryState()).minSeatRate).toEqual(20000n)
    })

    it('should settle a request stored before the seat fee existed with no fee', async () => {
        const round = await runRound(env, { seatFee: toNano('16'), reward: '400', stripSeatFee: true })
        expect(round.seat).toEqual(0n)
        expect(round.result.transactions).not.toHaveTransaction({ body: bodyOp(op.takeSeatFee) })
        expect(round.result.transactions).toHaveTransaction({ body: bodyOp(op.loanResult), success: true })
    })

    it('should charge a punished loan after the punishment, the pool and the burn floor, clamped to what is left', async () => {
        // Collateral 101 + 50.0001 + 1 + 16 + 100 = 268.0001. The loan takes a top-up, which leaves m at
        // 50.0001 and F at 16 (share-only). A punishment of 100 leaves about 168: the pool takes about 50,
        // the burn floor 1, and the whole F of 16 fits.
        const full = await runRound(env, { seatFee: toNano('16'), extra: '100', punishment: '100' })
        expect(full.staked?.accrueAmount).toBeGreaterThan(0n)
        expect(full.staked?.seatFee).toEqual(toNano('16'))
        expect(full.seat).toEqual(full.staked?.seatFee)
        expect(full.result.transactions).not.toHaveTransaction({ success: false, to: env.treasury.address })

        // a punishment of 206 leaves about 11.85 after the pool and the burn (the harness's elector returns
        // about 0.85 above the credit): the fee takes the rest
        const e = await makeEnv()
        const clamped = await runRound(e, { seatFee: toNano('16'), extra: '100', punishment: '206' })
        expect(clamped.seat).toBeGreaterThan(toNano('10'))
        expect(clamped.seat).toBeLessThan(toNano('12'))
        expect(clamped.loanResult).toEqual(0n)
        const state = await e.treasury.getTreasuryState()
        expect(state.participations.get(clamped.until1)).toBeUndefined()
    })

    it('should settle with no fee and no throw when a punishment leaves less than the pool floor', async () => {
        // a punishment of 230 leaves about 38.85, under the pool floor of about 50
        const round = await runRound(env, { seatFee: toNano('16'), extra: '100', punishment: '230' })
        expect(round.seat).toEqual(0n)
        expect(round.loanResult).toEqual(0n)
        expect(round.result.transactions).not.toHaveTransaction({ success: false, to: env.treasury.address })
    })

    it('should send the fee to the governor with the batch take_profit when there is no recipient', async () => {
        // unreachable through set_seat_rate, which always sets a recipient; forced here to pin the guard
        const withRecipient = await runRound(await makeEnv(), { seatFee: toNano('16'), reward: '400' })
        const noRecipient = await runRound(env, { seatFee: toNano('16'), reward: '400', forceNoRecipient: true })
        expect(noRecipient.seat).toEqual(0n)
        expect(noRecipient.result.transactions).not.toHaveTransaction({ body: bodyOp(op.takeSeatFee) })
        // the round recovers through the batch, whose one take_profit carries the governance fees and, with no
        // recipient, the seat fee too (a few nanoGRAM of storage noise between two wall-clock runs)
        expect(noRecipient.profit - withRecipient.profit).toBeGreaterThan(toNano('15.999'))
        expect(noRecipient.profit - withRecipient.profit).toBeLessThan(toNano('16.001'))
        expect(noRecipient.surplus - withRecipient.surplus).toBeGreaterThan(-toNano('0.001'))
        expect(noRecipient.surplus - withRecipient.surplus).toBeLessThan(toNano('0.01'))
        const diff = noRecipient.newCoins - withRecipient.newCoins
        expect(diff > 0n ? diff : -diff).toBeLessThan(1000n)
    })

    it('should charge the fee when the elector rejects the stake', async () => {
        const round = await runRound(env, { seatFee: toNano('16'), rejectedStake: true })
        expect(round.result.transactions).toHaveTransaction({
            from: env.treasury.address,
            to: env.recipient.address,
            body: bodyOp(op.takeSeatFee),
            value: toNano('16'),
        })
    })
})
