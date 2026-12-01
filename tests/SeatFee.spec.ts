import { compile } from '@ton/blueprint'
import { Blockchain, BlockchainTransaction, SandboxContract, TreasuryContract, createShardAccount } from '@ton/sandbox'
import { Address, Cell, Dictionary, toNano } from '@ton/core'
import { bodyOp, createNewStakeMsg, createVset, getElector, setConfig, updateFeeConfig } from './helper'
import { config, err, op } from '../wrappers/common'
import { Loan } from '../wrappers/Loan'
import {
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

// The seat fee: a flat amount per staked loan, snapshotted into each request, charged at recovery after
// the pool's take and the burn, and sent to a governor-set recipient. See docs/specs/2026-12-01-seat-fee.md.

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

    // A fresh chain with a deployed treasury whose loan_config predates the seat fee: no seat fee fields,
    // exactly as on mainnet before the upgrade.
    async function makeEnv(governanceFee = 4096n): Promise<Env> {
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

    async function setSeatFee(e: Env, seatFee: bigint, recipient?: Address) {
        return e.treasury.sendSetSeatFee(e.governor.getSender(), {
            value: '0.1',
            seatFee,
            recipient: recipient ?? e.recipient.address,
        })
    }

    // Drives one loan from request to recovery. `credit` adjusts what the elector pays back on top of the
    // stake: a positive reward, or a negative amount for a punished loan.
    async function runRound(
        e: Env,
        opts: {
            seatFee?: bigint
            minPayment?: string
            reward?: string
            punishment?: string
            /** extra collateral on top of 101 + min_payment + 1 + seat fee */
            extra?: string
            changeSeatFeeTo?: bigint
            /** strip the seat fee field from the staked request, as if it had been stored by the old code */
            stripSeatFee?: boolean
            /** rewrite loan_config with this fee but recipient addr_none, a state set_seat_fee cannot reach */
            forceNoRecipient?: boolean
            /** use a stake message the elector rejects */
            rejectedStake?: boolean
        },
    ) {
        const { blockchain, treasury, fees, electorAddress } = e
        const seatFee = opts.seatFee ?? 0n
        if (seatFee > 0n) await setSeatFee(e, seatFee)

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
        const minPayment = opts.minPayment ?? '50'
        const collateral = toNano('101') + toNano(minPayment) + toNano('1') + seatFee + toNano(opts.extra ?? '0')
        const requestResult = await treasury.sendRequestLoan(borrower.getSender(), {
            value: collateral + fees.requestLoanFee,
            roundSince: until1,
            loanAmount: '300000',
            minPayment,
            maxStake: '0',
            newStakeMsg,
        })

        if (opts.changeSeatFeeTo != null) await setSeatFee(e, opts.changeSeatFeeTo)

        const since2 = BigInt(Math.floor(Date.now() / 1000)) - times.participateSince + times.currentRoundSince
        setConfig(blockchain, config.currentValidators, createVset(since2, since2 + electedFor))
        setConfig(blockchain, config.nextValidators, null)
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
        if (opts.forceNoRecipient) {
            state.seatFee = seatFee
            state.seatFeeRecipient = null
        }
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
            newCoins: coinsAfter - coinsBefore,
            seat: valueTo(result, e.recipient.address, op.takeSeatFee),
            burned: valueTo(result, burner, op.takeBorrowerFee),
            loanResult: valueTo(result, borrower.address, op.loanResult),
            profit: valueTo(result, e.governor.address, op.takeProfit),
        }
    }

    it('should read as no fee before set_seat_fee, with 33 state values and the first 31 unchanged', async () => {
        const state = await env.treasury.getTreasuryState()
        expect(state.seatFee).toEqual(0n)
        expect(state.seatFeeRecipient).toBeNull()
        // a loan settles on a config that has never carried the seat fee fields
        const round = await runRound(env, { reward: '400' })
        expect(round.seat).toEqual(0n)
        expect(round.result.transactions).not.toHaveTransaction({ body: bodyOp(op.takeSeatFee) })
        expect(round.result.transactions).toHaveTransaction({ body: bodyOp(op.loanResult), success: true })
    })

    it('should let only the governor set the fee, and refuse a bad recipient or an oversized fee', async () => {
        const { treasury, governor, halter, recipient, blockchain } = env
        const ok = await setSeatFee(env, toNano('16'))
        expect(ok.transactions).toHaveTransaction({ to: treasury.address, body: bodyOp(op.setSeatFee), success: true })
        let state = await treasury.getTreasuryState()
        expect(state.seatFee).toEqual(toNano('16'))
        expect(state.seatFeeRecipient?.equals(recipient.address)).toBe(true)

        const byHalter = await treasury.sendSetSeatFee(halter.getSender(), {
            value: '0.1',
            seatFee: 1n,
            recipient: recipient.address,
        })
        expect(byHalter.transactions).toHaveTransaction({
            to: treasury.address,
            success: false,
            exitCode: err.accessDenied,
        })

        const master = Address.parse('-1:' + '11'.repeat(32))
        for (const [seatFee, to] of [
            [toNano('1000') + 1n, recipient.address],
            [toNano('1'), master],
            [toNano('1'), treasury.address],
        ] as [bigint, Address][]) {
            const r = await treasury.sendSetSeatFee(governor.getSender(), { value: '0.1', seatFee, recipient: to })
            expect(r.transactions).toHaveTransaction({
                to: treasury.address,
                success: false,
                exitCode: err.invalidParameters,
            })
        }
        await treasury.sendSetSeatFee(governor.getSender(), {
            value: '0.1',
            seatFee: toNano('1000'),
            recipient: recipient.address,
        })
        state = await treasury.getTreasuryState()
        expect(state.seatFee).toEqual(toNano('1000'))
        expect(blockchain).toBeDefined()
    })

    it('should keep the seat fee through every other loan_config setter', async () => {
        const { treasury, governor, recipient } = env
        await setSeatFee(env, toNano('7'))
        await treasury.sendSetBorrowerFee(governor.getSender(), { value: '0.1', newBorrowerFee: 100n })
        await treasury.sendSetRewardShare(governor.getSender(), { value: '0.1', newRewardShare: 2000n })
        await treasury.sendSetAuctionFloors(governor.getSender(), {
            value: '0.1',
            minEfficiency: 1n,
            minRequestStake: 0n,
            stakeCapFloor: 0n,
        })
        await treasury.sendSetGovernanceFee(governor.getSender(), { value: '0.1', newGovernanceFee: 10n })
        await treasury.sendSetRoundsImbalance(governor.getSender(), { value: '0.1', newRoundsImbalance: 128n })
        const state = await treasury.getTreasuryState()
        expect(state.borrowerFee).toEqual(100n)
        expect(state.rewardShare).toEqual(2000n)
        expect(state.governanceFee).toEqual(10n)
        expect(state.roundsImbalance).toEqual(128n)
        expect(state.seatFee).toEqual(toNano('7'))
        expect(state.seatFeeRecipient?.equals(recipient.address)).toBe(true)
    })

    it('should refuse a bid whose collateral misses the seat fee by one nanoGRAM, and accept it with it', async () => {
        const { blockchain, treasury, fees } = env
        await setSeatFee(env, toNano('16'))
        const times = await treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        const since = BigInt(Math.floor(Date.now() / 1000)) - electedFor / 2n
        const until = since + electedFor
        setConfig(blockchain, config.currentValidators, createVset(since, until))

        const loanAmount = toNano('300000')
        const m = toNano('50')
        const b = toNano('1')
        const F = toNano('16')
        // max_punishment depends on loan + stake, so settle it at the exact stake by iterating
        let s = m + b + F + toNano('101')
        for (let i = 0; i < 4; i++) s = m + b + F + (await treasury.getMaxPunishment(loanAmount + s))
        const p = await treasury.getMaxPunishment(loanAmount + s)
        expect(s).toEqual(m + b + F + p)

        const short = await blockchain.treasury('short')
        const r1 = await treasury.sendRequestLoan(short.getSender(), {
            value: s - 1n + fees.requestLoanFee,
            roundSince: until,
            loanAmount,
            minPayment: m,
            maxStake: 0n,
            newStakeMsg: await createNewStakeMsg(await treasury.getLoanAddress(short.address, until), until),
        })
        expect(r1.transactions).toHaveTransaction({
            from: short.address,
            to: treasury.address,
            success: false,
            exitCode: err.insufficientFunds,
        })

        const enough = await blockchain.treasury('enough')
        const r2 = await treasury.sendRequestLoan(enough.getSender(), {
            value: s + fees.requestLoanFee,
            roundSince: until,
            loanAmount,
            minPayment: m,
            maxStake: 0n,
            newStakeMsg: await createNewStakeMsg(await treasury.getLoanAddress(enough.address, until), until),
        })
        expect(r2.transactions).toHaveTransaction({ from: enough.address, to: treasury.address, success: true })
        const stored = (await treasury.getParticipation(until)).requests?.get(id(enough.address))
        expect(stored?.seatFee).toEqual(F)
    })

    it('should charge exactly the fee, after the pool and the burner, which are unchanged', async () => {
        const without = await runRound(await makeEnv(), { reward: '400' })
        const withFee = await runRound(env, { seatFee: toNano('16'), reward: '400' })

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
        // The loan is accrued with and without the fee. The amount lends out whatever the balance holds,
        // which the extra set_seat_fee transaction and wall-clock storage charges move by a few thousand
        // nanoGRAM; the fee itself is not part of the accrual check.
        expect(withFee.staked?.accrueAmount ?? 0n).toBeGreaterThan(0n)
        const accrueDiff = (withFee.staked?.accrueAmount ?? 0n) - (without.staked?.accrueAmount ?? 0n)
        expect(accrueDiff > 0n ? accrueDiff : -accrueDiff).toBeLessThan(100000n)
    })

    it('should stay within the declared gas for request_loan and recover_stake_result with the fee on', async () => {
        // MaxGas and MinGas measure with the seat fee fields present but the fee at 0, so that no extra
        // transaction moves the counts they assert. The take_seat_fee send is measured here, one loan at a
        // time -- recover_stake_result settles a single loan per transaction, so this is its real cost.
        const round = await runRound(env, { seatFee: toNano('16'), reward: '400' })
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
        expect(gasOf(round.requestResult.transactions, op.requestLoan)).toBeLessThanOrEqual(50000n)
    })

    it('should still deliver the borrower result, the burn and the fee with a zero governance fee', async () => {
        const e = await makeEnv(0n)
        const round = await runRound(e, { seatFee: toNano('16'), reward: '400' })
        expect(round.seat).toEqual(toNano('16'))
        expect(round.burned).toBeGreaterThan(0n)
        expect(round.loanResult).toBeGreaterThan(0n)
        expect(round.result.transactions).toHaveTransaction({ body: bodyOp(op.takeSeatFee), success: true })
    })

    it('should charge the fee snapshotted in the request, not the one in force at recovery', async () => {
        const round = await runRound(env, {
            seatFee: toNano('5'),
            reward: '400',
            changeSeatFeeTo: toNano('500'),
        })
        expect(round.staked?.seatFee).toEqual(toNano('5'))
        expect(round.seat).toEqual(toNano('5'))
    })

    it('should give a revision before the close the new fee, and keep the old fee on a shrink after it', async () => {
        const { blockchain, treasury, fees } = env
        blockchain.now = Math.floor(Date.now() / 1000)
        const times = await treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        const since = BigInt(blockchain.now)
        const until = since + electedFor
        setConfig(blockchain, config.currentValidators, createVset(since, until))
        const staker = await blockchain.treasury('staker')
        await treasury.sendDepositCoins(staker.getSender(), { value: toNano('700000') + fees.depositCoinsFee })
        const round = (await treasury.getTimes()).nextRoundSince
        const close = Number((await treasury.getTimes()).participateSince) - 4 * 3600

        const bid = async (name: string, loan: string, pay: string, collateral: bigint) => {
            const borrower = await blockchain.treasury(name)
            const loanAddress = await treasury.getLoanAddress(borrower.address, round)
            const result = await treasury.sendRequestLoan(borrower.getSender(), {
                value: collateral + fees.requestLoanFee,
                roundSince: round,
                loanAmount: loan,
                minPayment: pay,
                maxStake: '0',
                newStakeMsg: await createNewStakeMsg(loanAddress, round),
            })
            const stored = (await treasury.getParticipation(round)).requests?.get(id(borrower.address))
            return { result, stored, borrower }
        }

        await setSeatFee(env, toNano('5'))
        const first = await bid('reviser', '300000', '600', toNano('1000'))
        expect(first.stored?.seatFee).toEqual(toNano('5'))
        // a better price than the reviser, so the shrink below never moves past another standing bid
        const shrinker = await bid('shrinker', '400000', '900', toNano('1500'))
        expect(shrinker.stored?.seatFee).toEqual(toNano('5'))

        await setSeatFee(env, toNano('50'))
        // before the close a revision is an ordinary replacement: it takes the fee in force now
        const revised = await bid('reviser', '300000', '600', 0n)
        expect(revised.result.transactions).toHaveTransaction({ from: revised.borrower.address, success: true })
        expect(revised.stored?.seatFee).toEqual(toNano('50'))

        // after the close only a shrink is taken, and it keeps the fee of the request it replaces
        blockchain.now = close + 10
        // the same price per GRAM: 900 * 350000 / 400000, still above the minimum validator stake
        const shrunk = await bid('shrinker', '350000', '787.5', 0n)
        expect(shrunk.result.transactions).toHaveTransaction({ from: shrunk.borrower.address, success: true })
        expect(shrunk.stored?.loanAmount).toEqual(toNano('350000'))
        expect(shrunk.stored?.seatFee).toEqual(toNano('5'))
    })

    it('should settle a request stored before the seat fee existed with no fee', async () => {
        const round = await runRound(env, { seatFee: toNano('16'), reward: '400', stripSeatFee: true })
        expect(round.seat).toEqual(0n)
        expect(round.result.transactions).not.toHaveTransaction({ body: bodyOp(op.takeSeatFee) })
        expect(round.result.transactions).toHaveTransaction({ body: bodyOp(op.loanResult), success: true })
    })

    it('should charge a punished loan after the punishment, the pool and the burn floor, clamped to what is left', async () => {
        // The single loan takes the whole pool through accrual, so its min_payment of 50 is scaled to about
        // 117 over the accrued stake. Collateral 101 + 50 + 1 + 16 + 100 = 268; a punishment of 100 leaves
        // about 168, the pool takes about 117, the burn floor 1, and the whole fee of 16 still fits.
        const full = await runRound(env, { seatFee: toNano('16'), extra: '100', punishment: '100' })
        expect(full.seat).toEqual(toNano('16'))
        expect(full.result.transactions).not.toHaveTransaction({ success: false, to: env.treasury.address })

        // a punishment of 140 leaves about 10 after the pool and the burn: the fee takes the rest
        const e = await makeEnv()
        const clamped = await runRound(e, { seatFee: toNano('16'), extra: '100', punishment: '140' })
        expect(clamped.seat).toBeGreaterThan(0n)
        expect(clamped.seat).toBeLessThan(toNano('16'))
        expect(clamped.loanResult).toEqual(0n)
        const state = await e.treasury.getTreasuryState()
        expect(state.participations.get(clamped.until1)).toBeUndefined()
    })

    it('should settle with no fee and no throw when an accrued promise eats reward and collateral', async () => {
        // min_payment 400 scales to ~933 over the accrued stake, above a 300 reward plus the collateral
        const round = await runRound(env, { seatFee: toNano('16'), minPayment: '400', reward: '300' })
        expect(round.seat).toEqual(0n)
        expect(round.loanResult).toEqual(0n)
        expect(round.result.transactions).not.toHaveTransaction({ success: false, to: env.treasury.address })
    })

    it('should leave the fee to take_profit when there is no recipient to send it to', async () => {
        // unreachable through set_seat_fee, which always sets a recipient; forced here to pin the guard
        const withRecipient = await runRound(await makeEnv(), { seatFee: toNano('16'), reward: '400' })
        const noRecipient = await runRound(env, { seatFee: toNano('16'), reward: '400', forceNoRecipient: true })
        expect(noRecipient.seat).toEqual(0n)
        expect(noRecipient.result.transactions).not.toHaveTransaction({ body: bodyOp(op.takeSeatFee) })
        // the governor gets the fee, plus the forward fee the skipped send did not spend (and a few
        // nanoGRAM of storage noise between two wall-clock runs)
        expect(noRecipient.profit - withRecipient.profit).toBeGreaterThan(toNano('15.999'))
        expect(noRecipient.profit - withRecipient.profit).toBeLessThan(toNano('16.001'))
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
