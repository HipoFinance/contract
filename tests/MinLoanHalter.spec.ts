import { compile } from '@ton/blueprint'
import { Blockchain, SandboxContract, SendMessageResult, TreasuryContract, createShardAccount } from '@ton/sandbox'
import { Address, Cell, Dictionary, Message, beginCell, toNano } from '@ton/core'
import { bodyOp, createNewStakeMsg, createVset, getElector, logTotalFees, setConfig, updateFeeConfig } from './helper'
import { config, op } from '../wrappers/common'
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

// set_min_loan: the halter may raise the minimum loan, and no raise lands from the close until the next round starts
// (docs/specs/2026-12-14-close-ends-revisions-and-halter-min-loan.md).
describe('Minimum loan setter', () => {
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
    let seatRecipient: SandboxContract<TreasuryContract>
    let treasury: SandboxContract<Treasury>
    let parent: SandboxContract<Parent>
    let fees: TreasuryFees
    let electorAddress: Address
    // the minimum loan the next deployment stores, in whole GRAM
    let storedMinLoan = 680000n

    async function deploy() {
        blockchain = await Blockchain.create()
        blockchain.libs = blockchainLibs
        updateFeeConfig(blockchain)
        setStakeConfig(300000n, 10000000n, 294912n)
        halter = await blockchain.treasury('halter')
        governor = await blockchain.treasury('governor')
        seatRecipient = await blockchain.treasury('seat-fee-recipient')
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
                    minRequestStake: storedMinLoan,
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
                    minSeatRate: 0n,
                    seatFeeRecipient: seatRecipient.address,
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
    }

    beforeEach(async () => {
        storedMinLoan = 680000n
        await deploy()
    })

    // config 17: min_stake, max_stake (whole GRAM) and max_stake_factor (1/65536)
    function setStakeConfig(minStake: bigint, maxStake: bigint, factor: bigint) {
        setConfig(
            blockchain,
            17n,
            beginCell()
                .storeCoins(toNano(minStake))
                .storeCoins(toNano(maxStake))
                .storeCoins(toNano('75000000'))
                .storeUint(factor, 32)
                .endCell(),
        )
    }

    const nowSec = () => BigInt(blockchain.now ?? Math.floor(Date.now() / 1000))
    const FOUR_HOURS = 4 * 3600

    async function openRound(deposit = '700000') {
        blockchain.now = Math.floor(Date.now() / 1000)
        const times = await treasury.getTimes()
        const electedFor = times.nextRoundSince - times.currentRoundSince
        const since1 = nowSec()
        const until1 = since1 + electedFor
        setConfig(blockchain, config.currentValidators, createVset(since1, until1))
        const staker = await blockchain.treasury('staker', { balance: toNano(deposit) + toNano('10') })
        await treasury.sendDepositCoins(staker.getSender(), { value: toNano(deposit) + fees.depositCoinsFee })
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
        const t = await treasury.getTimes()
        return { until1, electedFor, B: Number(t.participateSince) - FOUR_HOURS, D: Number(t.participateSince) }
    }

    // One bid straight to request_loan_v2 at chain time `at` (default: now). Whole GRAM amounts.
    async function bid(
        round: Awaited<ReturnType<typeof openRound>>,
        name: string,
        b: { loan: string; collateral: string; maxStake?: string; maxFactor?: bigint; at?: number },
    ) {
        if (b.at !== undefined) blockchain.now = b.at
        const borrower = await blockchain.treasury(name)
        const loan = await treasury.getLoanAddress(borrower.address, round.until1)
        const result = await treasury.sendRequestLoanV2(borrower.getSender(), {
            value: toNano(b.collateral) + fees.requestLoanFee,
            roundSince: round.until1,
            loanAmount: b.loan,
            seatFee: '0',
            maxStake: b.maxStake ?? '0',
            newStakeMsg: await createNewStakeMsg(loan, round.until1, b.maxFactor),
        })
        return { borrower, result }
    }

    function accepted(result: SendMessageResult, borrower: Address) {
        expect(result.transactions).toHaveTransaction({
            from: borrower,
            to: treasury.address,
            body: bodyOp(op.requestLoanV2),
            success: true,
        })
    }

    function refused(result: SendMessageResult, borrower: Address, exitCode: number) {
        expect(result.transactions).toHaveTransaction({
            from: borrower,
            to: treasury.address,
            body: bodyOp(op.requestLoanV2),
            success: false,
            exitCode,
        })
    }

    // set_auction_floors_v2 with the pool floor rate left as it is (it changes only in the fee-change window)
    async function setFloors(minLoan: bigint, retired = 0n, via: SandboxContract<TreasuryContract> = governor) {
        return treasury.sendSetAuctionFloorsV2(via.getSender(), {
            value: '1',
            poolFloorRate: 0n,
            minRequestStake: minLoan,
            stakeCapFloor: retired,
        })
    }

    const INSUFFICIENT = 102 // err::insufficient_funds
    const INVALID = 109 // err::invalid_parameters
    const ACCESS_DENIED = 103 // err::access_denied
    const WINDOW = 113 // err::seat_fee_change_window

    const G = (n: number | string) => toNano(String(n))
    const idOf = (a: Address) => BigInt('0x' + a.hash.toString('hex'))

    function must<V>(value: V | undefined): V {
        if (value === undefined) throw new Error('expected a value')
        return value
    }

    // Writes the pool floor rate into storage: set_auction_floors_v2 changes it only in the fee-change window.
    async function setPoolFloorRate(rate: bigint) {
        const state = await treasury.getTreasuryState()
        state.poolFloorRate = rate
        await rewrite(state)
    }

    // Writes `state` back as the treasury's data (or keeps the data), with its code or `code`, and its balance.
    async function rewrite(state: Awaited<ReturnType<Treasury['getTreasuryState']>> | null, code?: Cell) {
        const c = await blockchain.getContract(treasury.address)
        if (c.accountState?.type !== 'active') throw new Error('treasury not active')
        const data = state == null ? c.accountState.state.data : treasuryConfigToCell(state)
        await blockchain.setShardAccount(
            treasury.address,
            createShardAccount({
                workchain: 0,
                address: treasury.address,
                code: code ?? c.accountState.state.code ?? treasuryCode,
                data: data ?? Cell.EMPTY,
                balance: c.balance,
            }),
        )
    }

    type Round = Awaited<ReturnType<typeof openRound>>

    // One accepted bid with exact amounts in nanoGRAM; the collateral is exactly `collateral`.
    async function place(
        round: Round,
        name: string,
        b: { loan: bigint; collateral: bigint; seatFee?: bigint; maxStake?: bigint },
    ) {
        const borrower = await blockchain.treasury(name)
        const loan = await treasury.getLoanAddress(borrower.address, round.until1)
        const result = await treasury.sendRequestLoanV2(borrower.getSender(), {
            value: b.collateral + fees.requestLoanFee,
            roundSince: round.until1,
            loanAmount: b.loan,
            seatFee: b.seatFee ?? 0n,
            maxStake: b.maxStake ?? 0n,
            newStakeMsg: await createNewStakeMsg(loan, round.until1),
        })
        accepted(result, borrower.address)
        return { borrower, addr: idOf(borrower.address), result }
    }

    const isOp = (body: Cell | undefined, opcode: number) =>
        body != null && body.beginParse().remainingBits >= 32 && body.beginParse().loadUint(32) === opcode

    // participate_in_election, stepping through its chain, with distribute's available amount set to
    // `available` (never above what distribute made available). Returns the staked loans, the borrowers
    // refunded, and the decide messages it took.
    async function decide(round: Round, available: bigint) {
        const times = await treasury.getTimes()
        const since2 = nowSec() - times.participateSince + times.currentRoundSince
        setConfig(blockchain, config.currentValidators, createVset(since2, since2 + round.electedFor))
        setConfig(blockchain, config.nextValidators, null)
        const message: Message = {
            info: { type: 'external-in', dest: treasury.address, importFee: 0n },
            body: beginCell()
                .storeUint(op.participateInElection, 32)
                .storeUint(0, 64)
                .storeUint(round.until1, 32)
                .endCell(),
        }
        const iter = await blockchain.sendMessageIter(message)
        await iter.next()
        const state = await treasury.getTreasuryState()
        const p = must(state.participations.get(round.until1))
        expect(available).toBeLessThanOrEqual(p.totalStaked ?? 0n)
        p.totalStaked = available
        await rewrite(state)
        let decides = 0
        const refunded = new Set<bigint>()
        const sent = new Map<string, bigint>()
        for (;;) {
            const n = await iter.next()
            if (n.done === true) break
            const t = n.value
            expect(t.description.type === 'generic' && t.description.aborted).toBe(false)
            if (isOp(t.inMessage?.body, op.decideLoanRequests)) decides += 1
            const info = t.inMessage?.info
            if (info?.type === 'internal') {
                if (isOp(t.inMessage?.body, op.requestRejected)) refunded.add(idOf(info.dest))
                if (isOp(t.inMessage?.body, op.proxyNewStake)) sent.set(info.dest.toString(), info.value.coins)
            }
        }
        const staked = (await treasury.getParticipation(round.until1)).staked ?? Dictionary.empty()
        let lent = 0n
        for (const r of staked.values()) lent += r.loanAmount + r.accrueAmount
        return { staked, refunded, decides, lent, sent }
    }

    const rPool = 585938n

    async function setMinLoan(via: SandboxContract<TreasuryContract>, minLoan: bigint) {
        return treasury.sendSetMinLoan(via.getSender(), { value: '1', minLoan })
    }

    function failed(result: SendMessageResult, exitCode: number) {
        expect(result.transactions).toHaveTransaction({
            to: treasury.address,
            body: bodyOp(op.setMinLoan),
            success: false,
            exitCode,
        })
    }

    function stored(result: SendMessageResult) {
        expect(result.transactions).toHaveTransaction({
            to: treasury.address,
            success: true,
        })
    }

    async function floors() {
        const s = await treasury.getTreasuryState()
        return [s.poolFloorRate, s.minRequestStake, s.stakeCapFloor]
    }

    it('should let the halter raise the minimum loan, and keep the pool floor rate and the retired slot', async () => {
        await setPoolFloorRate(rPool)
        const round = await openRound()
        const result = await setMinLoan(halter, 700000n)
        stored(result)
        expect(await floors()).toEqual([rPool, 700000n, 0n])
        // the excess goes back to the halter
        expect(result.transactions).toHaveTransaction({
            from: treasury.address,
            to: halter.address,
            body: bodyOp(op.gasExcess),
        })
        // the new minimum binds a bid: 699,999 is refused, 700,000 accepted, T = 3,150,000
        const low = await bid(round, 'low', { loan: '699999', collateral: '1000', at: round.B - 1000 })
        refused(low.result, low.borrower.address, INSUFFICIENT)
        const ok = await bid(round, 'ok', { loan: '700000', collateral: '1000' })
        accepted(ok.result, ok.borrower.address)
        const over = await bid(round, 'over', { loan: '3147000', collateral: '3000.000000001' })
        refused(over.result, over.borrower.address, INVALID)
    })

    it('should refuse the halter an equal or lower value with 103 and anyone else any value, changing nothing', async () => {
        await setPoolFloorRate(rPool)
        const stranger = await blockchain.treasury('stranger')
        for (const [who, value] of [
            [halter, 680000n],
            [halter, 679999n],
            [halter, 1n],
            [stranger, 700000n],
            [stranger, 680000n],
            [stranger, 100000n],
        ] as const) {
            failed(await setMinLoan(who, value), ACCESS_DENIED)
            expect(await floors()).toEqual([rPool, 680000n, 0n])
        }
    })

    it('should let the governor set any value that passes, and refuse 0 and a ceiling under min_stake + 1 GRAM with 109', async () => {
        await setPoolFloorRate(rPool)
        await openRound() // bids are open, so a raise lands
        stored(await setMinLoan(governor, 500000n))
        expect(await floors()).toEqual([rPool, 500000n, 0n])
        stored(await setMinLoan(governor, 500000n))
        stored(await setMinLoan(governor, 720000n))
        expect(await floors()).toEqual([rPool, 720000n, 0n])
        for (const value of [0n, 750n, 66666n]) {
            failed(await setMinLoan(governor, value), INVALID)
            expect(await floors()).toEqual([rPool, 720000n, 0n])
        }
        // 66,889 * 4.5 = 301,000.5: just enough
        stored(await setMinLoan(governor, 66889n))
        expect(await floors()).toEqual([rPool, 66889n, 0n])
        // the ceiling uses config 17 of that message: with a factor of 3.0, 66,889 gives 200,667
        setStakeConfig(300000n, 10000000n, 196608n)
        failed(await setMinLoan(governor, 66889n), INVALID)
    })

    it('should refuse a raise with 113 from the close until the next round starts, by every sender and both messages', async () => {
        const round = await openRound()
        await place(round, 'standing', { loan: G(700000), collateral: G(1000) })
        const raises: [string, (value: bigint) => Promise<SendMessageResult>][] = [
            ['halter set_min_loan', (value) => setMinLoan(halter, value)],
            ['governor set_min_loan', (value) => setMinLoan(governor, value)],
            ['governor set_auction_floors_v2', (value) => setFloors(value)],
        ]
        const refuseAll = async (label: string) => {
            for (const [name, send] of raises) {
                const result = await send(700000n)
                expect(result.transactions).toHaveTransaction({
                    to: treasury.address,
                    success: false,
                    exitCode: WINDOW,
                })
                expect([label, name, await floors()]).toEqual([label, name, [0n, 680000n, 0n]])
            }
        }
        // the close, the time up to participate_since, and between participate_since and decide
        for (const [label, at] of [
            ['at the close', round.B],
            ['between the close and participate_since', round.D - 100],
            ['between participate_since and decide', round.D + 10],
        ] as const) {
            blockchain.now = at
            await refuseAll(label)
        }
        // during decide and after it, until the next round starts: the participation is past open
        const state = await treasury.getTreasuryState()
        must(state.participations.get(round.until1)).state = ParticipationState.Distributing
        await rewrite(state)
        await refuseAll('during decide')
        must(state.participations.get(round.until1)).state = ParticipationState.Staked
        await rewrite(state)
        await refuseAll('after decide')

        // once the next round has started, before its close, the same raise is accepted by each
        blockchain.now = Number(round.until1) + 100
        setConfig(blockchain, config.currentValidators, createVset(round.until1, round.until1 + round.electedFor))
        for (const [name, send] of raises) {
            stored(await send(700000n))
            expect([name, await floors()]).toEqual([name, [0n, 700000n, 0n]])
            stored(await setMinLoan(governor, 680000n))
        }
    })

    it('should accept a lowering from the governor inside the window and outside it', async () => {
        await setPoolFloorRate(rPool)
        const round = await openRound()
        await place(round, 'standing', { loan: G(700000), collateral: G(1000) })
        stored(await setMinLoan(governor, 670000n)) // outside the window
        expect(await floors()).toEqual([rPool, 670000n, 0n])
        blockchain.now = round.B + 60 // inside the window
        stored(await setMinLoan(governor, 660000n))
        expect(await floors()).toEqual([rPool, 660000n, 0n])
        const viaFloors = await setFloors(650000n)
        expect(viaFloors.transactions).toHaveTransaction({ to: treasury.address, success: true })
        expect(await floors()).toEqual([0n, 650000n, 0n]) // set_auction_floors_v2 here carries rate 0
        // an equal value is no raise
        stored(await setMinLoan(governor, 650000n))
    })

    it('should not lend the 51 per million request over the 60 per million one after a refused raise (audit case)', async () => {
        const round = await openRound('2000000')
        // 715,000 is left for the tail after the first request. B1 asks 1,000,000 at 60 per million, B2 asks
        // 700,000 at 51 per million: B1 is lent what is left (715,000), B2 is refused
        const b1 = await place(round, 'b1', { loan: G(1000000), collateral: G(1000), seatFee: G(60) })
        const b2 = await place(round, 'b2', { loan: G(700000), collateral: G(1000), seatFee: G('35.7') })
        const lead = await place(round, 'lead', { loan: G(1000000), collateral: G(1000), seatFee: G(70) })
        blockchain.now = round.B + 60 // after the close
        failed(await setMinLoan(governor, 720000n), WINDOW)
        failed(await setMinLoan(halter, 720000n), WINDOW)
        expect(await floors()).toEqual([0n, 680000n, 0n])
        const V = G(1715000)
        const { staked, refunded } = await decide(round, V)
        expect(must(staked.get(lead.addr)).loanAmount).toEqual(G(1000000))
        expect(must(staked.get(b1.addr)).loanAmount).toEqual(G(715000))
        expect(staked.has(b2.addr)).toBe(false)
        expect(refunded.has(b2.addr)).toBe(true)
    })

    it('should refuse a bid below a raised minimum and keep a standing request below it, lent whole at decide', async () => {
        const round = await openRound('3000000')
        const standing = await place(round, 'standing', { loan: G(700000), collateral: G(1000), seatFee: G(100) })
        const other = await place(round, 'other', { loan: G(900000), collateral: G(1000), seatFee: G(90) })
        stored(await setMinLoan(halter, 750000n)) // T = 3,375,000
        // a bid between the old and the new ceiling (3,060,000 and 3,375,000) is accepted
        const high = await bid(round, 'high', { loan: '3200000', collateral: '1000', at: round.B - 1000 })
        accepted(high.result, high.borrower.address)
        // a bid in flight below the new minimum is refused with 102 and bounced, and does not move the close
        const closeBefore = (await treasury.getAuctionClose(round.until1)).close
        const low = await bid(round, 'low', { loan: '749999', collateral: '1000', at: round.B - 100 })
        refused(low.result, low.borrower.address, INSUFFICIENT)
        expect(low.result.transactions).toHaveTransaction({
            from: treasury.address,
            to: low.borrower.address,
            inMessageBounced: true,
        })
        expect((await treasury.getAuctionClose(round.until1)).close).toEqual(closeBefore)
        // the standing request's revision below the new minimum is refused, the request is unchanged
        const before = await treasury.getLoanRequest(round.until1, standing.borrower.address)
        const loanAddress = await treasury.getLoanAddress(standing.borrower.address, round.until1)
        const revision = await treasury.sendRequestLoanV2(standing.borrower.getSender(), {
            value: fees.requestLoanFee,
            roundSince: round.until1,
            loanAmount: G(710000),
            seatFee: G(100),
            maxStake: 0n,
            newStakeMsg: await createNewStakeMsg(loanAddress, round.until1),
        })
        refused(revision, standing.borrower.address, INSUFFICIENT)
        expect(await treasury.getLoanRequest(round.until1, standing.borrower.address)).toEqual(before)
        // decide lends the standing request below the minimum whole when it fits
        blockchain.now = round.D + 10
        const { staked } = await decide(round, G(700000) + G(900000))
        expect(must(staked.get(standing.addr)).loanAmount).toEqual(G(700000))
        expect(must(staked.get(other.addr)).loanAmount).toEqual(G(900000))
    })

    it('should size the top-up room of an uncapped loan with the raised ceiling at decide', async () => {
        await setPoolFloorRate(rPool)
        const round = await openRound('4000000')
        const loan = await place(round, 'loan', { loan: G(2000000), collateral: G(100000), seatFee: G(50) })
        const run = async (minLoan: bigint) => {
            stored(await setMinLoan(minLoan > 680000n ? halter : governor, minLoan))
            return decide(round, G(3900000))
        }
        const snap = blockchain.snapshot()
        const base = await run(680000n)
        const baseLoan = must(base.staked.get(loan.addr))
        await blockchain.loadFrom(snap)
        const raised = await run(800000n) // T = 3,600,000 instead of 3,060,000
        const raisedLoan = must(raised.staked.get(loan.addr))
        expect(raisedLoan.accrueAmount).toBeGreaterThan(baseLoan.accrueAmount)
        expect(raisedLoan.loanAmount + raisedLoan.accrueAmount + raisedLoan.stakeAmount).toBeLessThanOrEqual(G(3600000))
    })

    function getConfigCell(index: bigint): Cell {
        const dict = Dictionary.loadDirect(Dictionary.Keys.BigInt(32), Dictionary.Values.Cell(), blockchain.config)
        const cell = dict.get(index)
        if (cell == null) throw new Error(`no config ${String(index)}`)
        return cell
    }

    // Config 15: moves participate_since earlier by `delta` seconds.
    function setElectionsEndBefore(delta: bigint) {
        const slice = getConfigCell(config.election).beginParse()
        const electedFor = slice.loadUint(32)
        const startBefore = slice.loadUint(32)
        const endBefore = BigInt(slice.loadUint(32))
        const heldFor = slice.loadUint(32)
        setConfig(
            blockchain,
            config.election,
            beginCell()
                .storeUint(electedFor, 32)
                .storeUint(startBefore, 32)
                .storeUint(endBefore + delta, 32)
                .storeUint(heldFor, 32)
                .endCell(),
        )
    }

    it('After a config 15 change moves participate_since below a stored close, between the two a request is refused with 201 and a raise of the minimum with 113', async () => {
        const round = await openRound('2000000')
        const b1 = await place(round, 'b1', { loan: G(1000000), collateral: G(1000), seatFee: G(60) })
        const b2 = await place(round, 'b2', { loan: G(700000), collateral: G(1000), seatFee: G('35.7') })
        // a lead in the extension zone moves the stored close to B + 300
        blockchain.now = round.B - 600
        const lead = await place(round, 'lead', { loan: G(1000000), collateral: G(1000), seatFee: G(70) })
        const storedClose = Number((await treasury.getParticipation(round.until1)).stakeHeldUntil)
        expect(storedClose).toEqual(round.B + 300)
        // config 15 moves participate_since to 50 s below the stored close
        const newParticipateSince = storedClose - 50
        setElectionsEndBefore(BigInt(round.D - newParticipateSince))
        expect(Number((await treasury.getTimes()).participateSince)).toEqual(newParticipateSince)
        blockchain.now = newParticipateSince + 10
        const floorsBefore = await floors()

        const late = await bid(round, 'late', { loan: '700000', collateral: '1000' })
        refused(late.result, late.borrower.address, 201)

        failed(await setMinLoan(halter, 720000n), WINDOW)
        expect(await floors()).toEqual(floorsBefore)
        const governed = await setFloors(720000n)
        expect(governed.transactions).toHaveTransaction({
            to: treasury.address,
            body: bodyOp(op.setAuctionFloorsV2),
            success: false,
            exitCode: WINDOW,
        })
        expect(await floors()).toEqual(floorsBefore)

        // the minimum is unchanged: the lead takes 1,000,000 and b1 (60 per million) the 715,000 left, ahead of b2
        const { staked, refunded } = await decide(round, G(1715000))
        expect(must(staked.get(lead.addr)).loanAmount).toEqual(G(1000000))
        expect(must(staked.get(b1.addr)).loanAmount).toEqual(G(715000))
        expect(refunded.has(b1.addr)).toBe(false)
        expect(staked.has(b2.addr)).toBe(false)
    })
})
